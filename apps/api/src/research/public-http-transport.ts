import { lookup } from 'node:dns/promises';
import {
  request as httpRequest,
  type ClientRequest,
  type RequestOptions,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { pipeline, type Transform } from 'node:stream';
import * as zlib from 'node:zlib';

const responseDecoders = new Map<string, () => Transform>([
  ['gzip', zlib.createGunzip],
  ['deflate', zlib.createInflate],
  ['br', zlib.createBrotliDecompress],
]);
// Node 20 lacks zstd. Negotiate only encodings this runtime can decode.
if (typeof zlib.createZstdDecompress === 'function')
  responseDecoders.set('zstd', zlib.createZstdDecompress);
const acceptEncoding = [...responseDecoders.keys()].join(', ');

export type PublicAddress = { address: string; family: number };
export type PublicHttpResponse = {
  status: number;
  headers: Headers;
  buffer: Buffer;
};

/** The entire answer set must be public before any address can be connected. */
export async function resolvePublicAddresses(
  hostname: string,
  deadline: number,
): Promise<PublicAddress[]> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw new Error('DNS resolution timed out');
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await Promise.race([
        lookup(hostname, { all: true, verbatim: true }),
        new Promise<never>((_resolve, reject) => {
          dnsTimer = setTimeout(
            () => reject(new Error('DNS resolution timed out')),
            remainingMs,
          );
        }),
      ]).finally(() => clearTimeout(dnsTimer));
  return addresses.length &&
    !addresses.some(({ address }) => isPrivateAddress(address))
    ? addresses
    : [];
}

export function isPrivateAddress(address: string): boolean {
  let value = address.toLowerCase();
  if (isIP(value) === 6) {
    const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
    // URL canonicalization also covers dotted and expanded IPv4-mapped forms.
    const mapped = canonical.match(/^::ffff:([a-f\d]+):([a-f\d]+)$/);
    if (mapped) {
      const high = parseInt(mapped[1], 16);
      const low = parseInt(mapped[2], 16);
      value = [high >>> 8, high & 255, low >>> 8, low & 255].join('.');
    } else {
      const prefix = parseInt(canonical.split(':')[0] || '0', 16);
      return prefix < 0x2000 || prefix > 0x3fff;
    }
  }
  if (isIP(value) !== 4) return true;
  const [a, b] = value.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** Connect only to a previously validated DNS answer, preserving Host and TLS. */
export function requestPinned(
  url: URL,
  addresses: PublicAddress | PublicAddress[],
  headers: Record<string, string>,
  options: { timeoutMs: number; maxBytes: number; contentType?: RegExp },
): Promise<PublicHttpResponse> {
  const candidates = Array.isArray(addresses) ? addresses : [addresses];
  const pinnedLookup: NonNullable<RequestOptions['lookup']> = (
    _hostname,
    lookupOptions,
    callback,
  ) => {
    if (lookupOptions.all)
      callback(
        null,
        candidates.map(({ address, family }) => ({ address, family })),
      );
    else callback(null, candidates[0].address, candidates[0].family);
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    let request: ClientRequest | undefined;
    const decoders: Transform[] = [];
    const controller = new AbortController();
    const failRequest = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const decoder of decoders) decoder.destroy();
      request?.destroy(error);
      reject(error);
    };
    const timer = setTimeout(
      () => {
        controller.abort();
        failRequest(new Error('request aborted'));
      },
      Math.max(1, options.timeoutMs),
    );
    try {
      request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        url,
        {
          headers: {
            'Accept-Encoding': acceptEncoding,
            'User-Agent': 'ResearchDataFetcher/1.0',
            ...headers,
          },
          // A fresh socket must use these validated addresses, never a pooled one.
          agent: false,
          autoSelectFamily: candidates.length > 1,
          lookup: pinnedLookup,
          ...(url.protocol === 'https:'
            ? { servername: url.hostname, rejectUnauthorized: true }
            : {}),
          signal: controller.signal,
        } as RequestOptions & { autoSelectFamily?: boolean },
        (response) => {
          response.on('error', failRequest);
          response.on('aborted', () =>
            failRequest(new Error('response aborted')),
          );
          response.on('close', () => {
            if (!response.complete)
              failRequest(new Error('response closed before completion'));
          });
          const responseHeaders = new Headers();
          for (let index = 0; index < response.rawHeaders.length; index += 2)
            responseHeaders.append(
              response.rawHeaders[index],
              response.rawHeaders[index + 1],
            );
          const status = response.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            settled = true;
            clearTimeout(timer);
            resolve({
              status,
              headers: responseHeaders,
              buffer: Buffer.alloc(0),
            });
            response.destroy();
            return;
          }
          const contentType = responseHeaders.get('content-type') ?? '';
          if (
            options.contentType &&
            contentType &&
            !options.contentType.test(contentType)
          ) {
            failRequest(new Error('unexpected response content type'));
            return;
          }
          const declaredBytes = Number(
            responseHeaders.get('content-length') ?? 0,
          );
          if (declaredBytes > options.maxBytes) {
            failRequest(new Error('response byte limit exceeded'));
            return;
          }
          const encodings = (responseHeaders.get('content-encoding') ?? '')
            .split(',')
            .map((value) => value.trim().toLowerCase())
            .filter(Boolean);
          for (const encoding of encodings.reverse()) {
            if (encoding === 'identity') continue;
            const createDecoder = responseDecoders.get(
              encoding === 'x-gzip' ? 'gzip' : encoding,
            );
            if (!createDecoder) {
              failRequest(new Error('unsupported response encoding'));
              return;
            }
            try {
              decoders.push(createDecoder());
            } catch {
              failRequest(new Error('response decoder initialization failed'));
              return;
            }
          }
          const body = decoders.at(-1) ?? response;
          const chunks: Buffer[] = [];
          // Bound the wire body and every decompression stage, including stacks.
          for (const stream of [response, ...decoders]) {
            let bytes = 0;
            stream.on('data', (chunk: Buffer) => {
              bytes += chunk.length;
              if (bytes > options.maxBytes)
                failRequest(new Error('response byte limit exceeded'));
            });
          }
          body.on('data', (chunk: Buffer) => {
            if (!settled) chunks.push(chunk);
          });
          body.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({
              status,
              headers: responseHeaders,
              buffer: Buffer.concat(chunks),
            });
          });
          if (decoders.length)
            pipeline(
              response,
              ...(decoders as [Transform, ...Transform[]]),
              (error) => {
                if (error) failRequest(error);
              },
            );
        },
      );
      request.on('error', failRequest);
      request.end();
    } catch (error) {
      failRequest(error instanceof Error ? error : new Error('request failed'));
    }
  });
}
