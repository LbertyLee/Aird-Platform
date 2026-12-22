import { Logger } from '@nestjs/common';
import { lookup } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { request as httpRequest, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { PassThrough } from 'node:stream';
import * as zlib from 'node:zlib';
import { ExaContentHydrationService } from './exa-content-hydration.service';
import type { ExaSearchService } from './exa-search.service';
import type { ResearchRepository } from './research.repository';
import type { SourceEntity } from './research.types';

jest.mock('node:http', () => ({ request: jest.fn() }));
jest.mock('node:https', () => ({ request: jest.fn() }));
jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));

type PageTransport = {
  fetchPageText(url: string): Promise<string | null>;
};
type Reply = {
  status?: number;
  headers?: Record<string, string>;
  body?: Buffer | string;
  delayMs?: number;
  stall?: 'connection' | 'body';
};

const url = 'https://stats.example.org/article';
const article =
  '2025 年公开发布的数据表明，全年地区生产总值为 1234 亿元，同比增长 5%。';
const html = `<main><p>${article}</p></main>`;
const publicAddress = { address: '8.8.8.8', family: 4 };

function setup(replies: Reply[] = [{}], configured = false) {
  const exa = {
    configured,
    isConfigured: jest.fn().mockReturnValue(configured),
    getContents: jest.fn().mockResolvedValue(new Map()),
  };
  const repository = {
    updateSourceFullText: jest
      .fn()
      .mockImplementation(
        (
          id: string,
          textContent: string,
          metadata: Record<string, unknown>,
        ) => ({ id, textContent, metadata }),
      ),
    updateSourceMetadata: jest.fn(),
  };
  const service = new ExaContentHydrationService(
    exa as unknown as ExaSearchService,
    repository as unknown as ResearchRepository,
  );
  const requests: Array<{
    url: URL;
    options: RequestOptions;
    request: EventEmitter & { destroy: jest.Mock };
    response: PassThrough & { complete: boolean };
  }> = [];
  const mockedRequest = (
    target: URL,
    options: RequestOptions,
    respond: (response: unknown) => void,
  ) => {
    const reply = replies[requests.length];
    if (!reply) throw new Error('unexpected mocked HTTP request');
    const response = Object.assign(new PassThrough(), {
      statusCode: reply.status ?? 200,
      rawHeaders: Object.entries({
        'Content-Type': 'text/html',
        ...reply.headers,
      }).flat(),
      complete: false,
    });
    const request = new EventEmitter() as EventEmitter & {
      end: jest.Mock;
      destroy: jest.Mock;
    };
    request.end = jest.fn(() => {
      if (reply.stall === 'connection') return;
      const send = () => {
        if (response.destroyed) return;
        respond(response);
        if (response.destroyed || reply.stall === 'body') return;
        response.complete = true;
        response.end(reply.body ?? html);
      };
      if (reply.delayMs) setTimeout(send, reply.delayMs);
      else void Promise.resolve().then(send);
    });
    request.destroy = jest.fn((error?: Error) => {
      response.destroy();
      if (error)
        void Promise.resolve().then(() => request.emit('error', error));
      return request;
    });
    options.signal?.addEventListener(
      'abort',
      () => request.emit('error', new Error('request aborted')),
      { once: true },
    );
    requests.push({ url: target, options, request, response });
    return request;
  };
  (httpRequest as jest.Mock).mockImplementation(mockedRequest);
  (httpsRequest as jest.Mock).mockImplementation(mockedRequest);
  (lookup as jest.Mock).mockResolvedValue([publicAddress]);
  return {
    service,
    transport: service as unknown as PageTransport,
    requests,
    exa,
    repository,
  };
}

beforeEach(() => {
  // A regression must fail locally even if direct fetching accidentally returns.
  jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('global fetch is forbidden in this test'));
  jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  jest.spyOn(Logger.prototype, 'log').mockImplementation();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  jest.resetAllMocks();
});

it('binds the actual connection lookup to the validated DNS result when DNS changes', async () => {
  const { transport, requests } = setup();
  (lookup as jest.Mock)
    .mockResolvedValueOnce([publicAddress])
    .mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
  expect(await transport.fetchPageText(url)).toBe(article);
  expect(requests).toHaveLength(1);
  const options = requests[0].options as RequestOptions & {
    servername: string;
    rejectUnauthorized: boolean;
  };
  expect(options.agent).toBe(false);
  expect(options.servername).toBe('stats.example.org');
  expect(options.rejectUnauthorized).toBe(true);
  expect((options.headers as Record<string, string>).Accept).toContain(
    'text/html',
  );
  expect((options.headers as Record<string, string>)['User-Agent']).toContain(
    'Chrome/122.0.0.0',
  );
  const callback = jest.fn();
  options.lookup!('stats.example.org', {}, callback);
  expect(callback).toHaveBeenLastCalledWith(
    null,
    publicAddress.address,
    publicAddress.family,
  );
  options.lookup!('stats.example.org', { all: true }, callback);
  expect(callback).toHaveBeenLastCalledWith(null, [publicAddress]);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it.each([
  [{ address: '127.0.0.1', family: 4 }],
  [publicAddress, { address: '10.0.0.1', family: 4 }],
  [publicAddress, { address: '::ffff:7f00:1', family: 6 }],
  [publicAddress, { address: 'fd00::1', family: 6 }],
  [],
])(
  'rejects every DNS answer set containing a private address or no address %#',
  async (...addresses) => {
    const { transport, requests } = setup();
    (lookup as jest.Mock).mockResolvedValue(addresses);
    expect(await transport.fetchPageText(url)).toBeNull();
    expect(requests).toHaveLength(0);
  },
);

it.each([
  'http://127.0.0.1/article',
  'http://10.0.0.1/article',
  'http://[::1]/article',
  'http://localhost/article',
  'http://intranet.internal/article',
  'https://stats.example.org:8443/article',
  'https://user:password@stats.example.org/article',
  'file:///article',
])(
  'rejects unsafe page URLs before opening a connection %s',
  async (target) => {
    const { transport, requests } = setup();
    expect(await transport.fetchPageText(target)).toBeNull();
    expect(requests).toHaveLength(0);
  },
);

it('revalidates redirected DNS and blocks a private destination', async () => {
  const { transport, requests } = setup([
    { status: 302, headers: { Location: 'https://other.example.org/article' } },
  ]);
  (lookup as jest.Mock)
    .mockResolvedValueOnce([publicAddress])
    .mockResolvedValue([{ address: '192.168.1.1', family: 4 }]);
  expect(await transport.fetchPageText(url)).toBeNull();
  expect(requests).toHaveLength(1);
  expect(requests[0].response.destroyed).toBe(true);
  expect(lookup).toHaveBeenCalledTimes(2);
});

it('does not read redirects and permits five public redirect hops', async () => {
  const { transport, requests } = setup([
    ...Array.from({ length: 5 }, (_, index) => ({
      status: 302,
      headers: { Location: `/article-${index}` },
    })),
    {},
  ]);
  expect(await transport.fetchPageText(url)).toBe(article);
  expect(requests).toHaveLength(6);
  expect(requests.slice(0, 5).every(({ response }) => response.destroyed)).toBe(
    true,
  );
  expect(lookup).toHaveBeenCalledTimes(6);
});

it('rejects a sixth redirect', async () => {
  const { transport, requests } = setup(
    Array.from({ length: 6 }, () => ({
      status: 302,
      headers: { Location: '/again' },
    })),
  );
  expect(await transport.fetchPageText(url)).toBeNull();
  expect(requests).toHaveLength(6);
});

it('rejects HTTPS downgrade redirects without trying an HTTP candidate', async () => {
  const { transport, requests } = setup([
    { status: 302, headers: { Location: 'http://stats.example.org/article' } },
  ]);
  expect(await transport.fetchPageText(url)).toBeNull();
  expect(requests).toHaveLength(1);
  expect(httpRequest).not.toHaveBeenCalled();
});

it('keeps municipal HTTPS source URLs on HTTPS despite the legacy HTTP preference', async () => {
  const { transport, requests } = setup();
  expect(
    await transport.fetchPageText('https://data.city.gov.cn/article'),
  ).toBe(article);
  expect(requests[0].url.protocol).toBe('https:');
  expect(httpRequest).not.toHaveBeenCalled();
});

it('retains explicit public HTTP sources', async () => {
  const { transport } = setup();
  expect(
    await transport.fetchPageText('http://stats.example.org/article'),
  ).toBe(article);
  expect(httpRequest).toHaveBeenCalledTimes(1);
});

it('clears the request deadline when request creation throws synchronously', async () => {
  jest.useFakeTimers();
  const { transport, requests } = setup();
  (httpsRequest as jest.Mock).mockImplementationOnce(() => {
    throw new Error('request creation failed');
  });
  expect(await transport.fetchPageText(url)).toBeNull();
  expect(requests).toHaveLength(0);
  expect(jest.getTimerCount()).toBe(0);
});

it('bounds DNS resolution by the 12-second request deadline without connecting', async () => {
  jest.useFakeTimers();
  const { transport, requests } = setup();
  (lookup as jest.Mock).mockReturnValue(new Promise(() => {}));
  const result = transport.fetchPageText(url);
  await jest.advanceTimersByTimeAsync(12_001);
  expect(await result).toBeNull();
  expect(requests).toHaveLength(0);
  expect(jest.getTimerCount()).toBe(0);
});

it.each(['connection', 'body'] as const)(
  'aborts a stalled %s within the request deadline',
  async (stall) => {
    jest.useFakeTimers();
    const { transport, requests } = setup([{ stall }]);
    const result = transport.fetchPageText(url);
    await jest.advanceTimersByTimeAsync(12_001);
    expect(await result).toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0].request.destroy).toHaveBeenCalled();
    expect(requests[0].response.destroyed).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  },
);

it('counts DNS and response time against the same request deadline', async () => {
  jest.useFakeTimers();
  const { transport, requests } = setup([{ stall: 'connection' }]);
  (lookup as jest.Mock).mockImplementation(
    () =>
      new Promise((resolve) =>
        setTimeout(() => resolve([publicAddress]), 5_000),
      ),
  );
  const result = transport.fetchPageText(url);
  await jest.advanceTimersByTimeAsync(12_001);
  expect(await result).toBeNull();
  expect(requests).toHaveLength(1);
  expect(requests[0].request.destroy).toHaveBeenCalled();
});

it('applies the 30-second total deadline across redirect hops', async () => {
  jest.useFakeTimers();
  const { transport, requests } = setup([
    { status: 302, headers: { Location: '/next' }, delayMs: 11_000 },
    { status: 302, headers: { Location: '/last' }, delayMs: 11_000 },
    { stall: 'body' },
  ]);
  const result = transport.fetchPageText(url);
  await jest.advanceTimersByTimeAsync(30_001);
  expect(await result).toBeNull();
  expect(requests).toHaveLength(3);
  expect(requests[2].request.destroy).toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});

it.each(['declared', 'streamed', 'decompressed'])(
  'rejects a %s body over two megabytes',
  async (mode) => {
    const bytes = Buffer.alloc(2_000_001, 'a');
    const { transport, requests } = setup([
      {
        headers:
          mode === 'declared'
            ? { 'Content-Length': String(bytes.length) }
            : mode === 'decompressed'
              ? { 'Content-Encoding': 'gzip' }
              : {},
        body: mode === 'decompressed' ? zlib.gzipSync(bytes) : bytes,
      },
    ]);
    expect(await transport.fetchPageText(url)).toBeNull();
    expect(requests[0].request.destroy).toHaveBeenCalled();
  },
);

it.each([
  ['gzip', zlib.gzipSync],
  ['deflate', zlib.deflateSync],
  ['br', zlib.brotliCompressSync],
  ...(typeof zlib.zstdCompressSync === 'function'
    ? [['zstd', zlib.zstdCompressSync] as const]
    : []),
] as const)('hydrates a compressed %s page', async (encoding, compress) => {
  const { transport, requests } = setup([
    { headers: { 'Content-Encoding': encoding }, body: compress(html) },
  ]);
  expect(await transport.fetchPageText(url)).toBe(article);
  const headers = requests[0].options.headers as Record<string, string>;
  expect(headers['Accept-Encoding'].split(', ')).toContain(encoding);
});

it.each([
  'application/pdf',
  'application/json',
  'image/png',
  'text/html-invalid',
])('rejects non-page MIME %s', async (mime) => {
  const { transport, requests } = setup([
    { headers: { 'Content-Type': mime } },
  ]);
  expect(await transport.fetchPageText(url)).toBeNull();
  expect(requests[0].response.destroyed).toBe(true);
});

it.each(['text/html; charset=utf-8', 'application/xhtml+xml', 'text/plain'])(
  'accepts page MIME %s',
  async (mime) => {
    const { transport } = setup([{ headers: { 'Content-Type': mime } }]);
    expect(await transport.fetchPageText(url)).toBe(article);
  },
);

it.each([false, true])(
  'uses direct HTTP when the provider is unavailable or returns no content, configured=%s',
  async (configured) => {
    const { service, requests, exa, repository } = setup([{}], configured);
    const source = {
      id: 'source-1',
      title: '年度公开数据',
      sourceUrl: url,
      origin: 'exa',
      storageType: 'knowledge',
      textContent: '年度公开数据',
      metadata: {},
    } as SourceEntity;
    const [updated] = await service.ensureFullText([source]);
    expect(updated.textContent).toBe(article);
    expect(updated.metadata).toMatchObject({
      contentMode: 'full',
      contentProvider: 'direct-http',
      extractionUnavailable: false,
    });
    expect(repository.updateSourceFullText).toHaveBeenCalledTimes(1);
    expect(repository.updateSourceMetadata).not.toHaveBeenCalled();
    expect(exa.getContents).toHaveBeenCalledTimes(configured ? 1 : 0);
    expect(requests).toHaveLength(1);
  },
);

it('preserves the DeepSeek provider routing before direct HTTP fallback', async () => {
  const { service, exa, repository } = setup([{}], true);
  const source = {
    id: 'source-1',
    title: '年度公开数据',
    sourceUrl: url,
    origin: 'exa',
    storageType: 'knowledge',
    textContent: '年度公开数据',
    metadata: { provider: 'deepseek-search' },
  } as unknown as SourceEntity;
  const [updated] = await service.ensureFullText([source]);
  expect(updated.metadata?.contentProvider).toBe('direct-http');
  expect(exa.getContents).toHaveBeenCalledWith([url], 50_000, 'deepseek');
  expect(repository.updateSourceFullText).toHaveBeenCalledTimes(1);
});

it('does not downgrade an original HTTPS source after URL normalization during hydration', async () => {
  const { service, requests } = setup();
  const source = {
    id: 'source-1',
    title: '年度公开数据',
    sourceUrl: 'https://data.city.gov.cn/article',
    origin: 'exa',
    storageType: 'knowledge',
    textContent: '年度公开数据',
    metadata: {},
  } as SourceEntity;
  await service.ensureFullText([source]);
  expect(requests).toHaveLength(1);
  expect(requests[0].url.protocol).toBe('https:');
  expect(httpRequest).not.toHaveBeenCalled();
});
