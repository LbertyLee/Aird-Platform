import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { request as httpRequest, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { ConfigService } from '@nestjs/config';
import { SiteDataDiscoveryService } from './site-data-discovery.service';
import { DocumentParserService } from './document-parser.service';

jest.mock('node:http', () => ({ request: jest.fn() }));
jest.mock('node:https', () => ({ request: jest.fn() }));
jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
// Node 20 has no zstd decoder, even when Jest runs on a newer runtime.
jest.mock('node:zlib', () => ({
  ...jest.requireActual<typeof import('node:zlib')>('node:zlib'),
  createZstdDecompress: undefined,
}));

type ResponseBytes = { status: number; headers: Headers; buffer: Buffer };
type Transport = {
  requestPinned(
    url: URL,
    address:
      | { address: string; family: number }
      | { address: string; family: number }[],
    headers: Record<string, string>,
    timeout: number,
  ): Promise<ResponseBytes>;
  fetchBytes(
    url: string,
    accept: string,
    deadline: number,
  ): Promise<{ buffer: Buffer; headers: Headers } | undefined>;
};
type MockCalls = { mock: { calls: unknown[][] } };

function requestCalls(request: unknown) {
  return (request as MockCalls).mock.calls;
}

function setup(status = 200, rawHeaders: string[] = []) {
  const service = new SiteDataDiscoveryService(
    {} as DocumentParserService,
    new ConfigService({ SITE_DISCOVERY_MAX_BYTES: 256_000 }),
  ) as unknown as Transport;
  const response = Object.assign(new PassThrough(), {
    statusCode: status,
    rawHeaders,
    complete: false,
  });
  const request = Object.assign(new EventEmitter(), {
    end: jest.fn(),
    destroy: jest.fn((error?: Error) => {
      response.destroy();
      if (error) queueMicrotask(() => request.emit('error', error));
    }),
  });
  const respond = () => {
    const callback =
      (requestCalls(httpsRequest)[0]?.[2] as
        ((value: typeof response) => void) | undefined) ??
      (requestCalls(httpRequest)[0]?.[2] as (value: typeof response) => void);
    callback(response);
  };
  for (const transport of [httpRequest, httpsRequest])
    (transport as jest.Mock).mockImplementation(
      (_url, options: RequestOptions) => {
        options.signal?.addEventListener(
          'abort',
          () => request.emit('error', new Error('request aborted')),
          { once: true },
        );
        return request;
      },
    );
  return { service, request, response, respond };
}

afterEach(() => {
  jest.useRealTimers();
  jest.resetAllMocks();
});

it.each([
  ['https:', '8.8.8.8', 4],
  ['https:', '2606:4700:4700::1111', 6],
  ['http:', '8.8.4.4', 4],
] as const)(
  'pins %s connections to validated address %s and preserves the hostname',
  async (protocol, address, family) => {
    const { service, response, respond } = setup();
    const url = new URL(`${protocol}//stats.example.org/data.csv`);
    const result = service.requestPinned(
      url,
      { address, family },
      { Accept: 'text/csv' },
      1000,
    );
    const transport = protocol === 'https:' ? httpsRequest : httpRequest;
    const [actualUrl, options] = (transport as jest.Mock).mock.calls[0] as [
      URL,
      RequestOptions & {
        servername?: string;
        rejectUnauthorized?: boolean;
        autoSelectFamily?: boolean;
      },
    ];
    expect(actualUrl).toEqual(url);
    expect(options.agent).toBe(false);
    expect(options.autoSelectFamily).toBe(false);
    expect(options.signal).toBeDefined();
    if (protocol === 'https:') {
      expect(options.servername).toBe(url.hostname);
      expect(options.rejectUnauthorized).toBe(true);
    }
    const callback = jest.fn();
    options.lookup!(url.hostname, { all: false }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, address, family);
    options.lookup!(url.hostname, { all: true }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, [{ address, family }]);
    expect(lookup).not.toHaveBeenCalled();
    respond();
    response.complete = true;
    response.end('year,value\n2020,1');
    expect((await result).buffer.toString()).toContain('2020,1');
    expect(options.headers).toMatchObject({
      'Accept-Encoding': 'gzip, deflate, br',
      'User-Agent': 'ResearchDataFetcher/1.0',
    });
  },
);

it.each(['zstd', 'zstd, gzip', 'unknown'])(
  'rejects unsupported %s through the promise without throwing in the response callback',
  async (encoding) => {
    jest.useFakeTimers();
    const { service, request, respond } = setup(200, [
      'Content-Encoding',
      encoding,
    ]);
    const result = service.requestPinned(
      new URL('https://stats.example.org/data'),
      { address: '8.8.8.8', family: 4 },
      {},
      1000,
    );
    expect(respond).not.toThrow();
    await expect(result).rejects.toThrow('unsupported response encoding');
    expect(request.destroy).toHaveBeenCalledTimes(1);
  },
);

it('keeps every validated address available for connection fallback', async () => {
  const { service, response, respond } = setup();
  const addresses = [
    { address: '2606:4700:4700::1111', family: 6 },
    { address: '1.1.1.1', family: 4 },
  ];
  const result = service.requestPinned(
    new URL('https://stats.example.org/data'),
    addresses,
    {},
    1000,
  );
  const options = requestCalls(httpsRequest)[0][1] as RequestOptions & {
    autoSelectFamily?: boolean;
  };
  const callback = jest.fn();
  options.lookup!('stats.example.org', { all: true }, callback);
  expect(callback).toHaveBeenCalledWith(null, addresses);
  expect(options.autoSelectFamily).toBe(true);
  respond();
  response.complete = true;
  response.end('source');
  await expect(result).resolves.toMatchObject({ status: 200 });
});

it.each(['declared', 'streamed', 'decompressed'])(
  'rejects %s responses exceeding the byte limit',
  async (mode) => {
    const headers =
      mode === 'declared'
        ? ['Content-Length', '256001']
        : mode === 'decompressed'
          ? ['Content-Encoding', 'gzip']
          : [];
    const { service, request, response, respond } = setup(200, headers);
    const result = service.requestPinned(
      new URL('https://stats.example.org/data'),
      { address: '8.8.8.8', family: 4 },
      {},
      1000,
    );
    const assertion = expect(result).rejects.toThrow('byte limit exceeded');
    respond();
    if (mode !== 'declared') {
      response.complete = true;
      const bytes = Buffer.alloc(256_001);
      response.end(mode === 'decompressed' ? gzipSync(bytes) : bytes);
    }
    await assertion;
    expect(request.destroy).toHaveBeenCalled();
  },
);

it('decodes stacked content encodings in reverse order', async () => {
  const { service, response, respond } = setup(200, [
    'Content-Encoding',
    'x-gzip, br',
  ]);
  const result = service.requestPinned(
    new URL('https://stats.example.org/data'),
    { address: '8.8.8.8', family: 4 },
    {},
    1000,
  );
  respond();
  response.complete = true;
  response.end(brotliCompressSync(gzipSync('original source')));
  expect((await result).buffer.toString()).toBe('original source');
});

it('decodes compressed source bytes before parsing', async () => {
  const { service, response, respond } = setup(200, [
    'Content-Encoding',
    'gzip',
  ]);
  const result = service.requestPinned(
    new URL('https://stats.example.org/data'),
    { address: '8.8.8.8', family: 4 },
    {},
    1000,
  );
  respond();
  response.complete = true;
  response.end(gzipSync('year,value\n2020,1'));
  expect((await result).buffer.toString()).toBe('year,value\n2020,1');
});

it.each(['aborted', 'close'])(
  'rejects an incomplete response on %s',
  async (event) => {
    const { service, response, respond } = setup();
    const result = service.requestPinned(
      new URL('https://stats.example.org/data'),
      { address: '8.8.8.8', family: 4 },
      {},
      1000,
    );
    const assertion = expect(result).rejects.toThrow(/response/);
    respond();
    response.emit(event);
    await assertion;
  },
);

it('aborts a stalled connection at the request deadline', async () => {
  const { service, request } = setup();
  const result = service.requestPinned(
    new URL('https://stats.example.org/data'),
    { address: '8.8.8.8', family: 4 },
    {},
    10,
  );
  const assertion = expect(result).rejects.toThrow('aborted');
  await assertion;
  expect(request.destroy).toHaveBeenCalled();
});

it('bounds DNS resolution by the caller deadline without opening a connection', async () => {
  jest.useFakeTimers();
  const { service } = setup();
  (lookup as jest.Mock).mockReturnValue(new Promise(() => {}));
  const result = service.fetchBytes(
    'https://stats.example.org/data',
    '*/*',
    Date.now() + 50,
  );
  await jest.advanceTimersByTimeAsync(51);
  expect(await result).toBeUndefined();
  expect(httpsRequest).not.toHaveBeenCalled();
});

it('pins only the validated resolution even if the next resolution changes', async () => {
  const { service, response, respond } = setup();
  (lookup as jest.Mock)
    .mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }])
    .mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
  const result = service.fetchBytes(
    'https://stats.example.org/data',
    '*/*',
    Date.now() + 1000,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  const options = requestCalls(httpsRequest)[0][1] as RequestOptions;
  const callback = jest.fn();
  options.lookup!('stats.example.org', {}, callback);
  expect(callback).toHaveBeenCalledWith(null, '8.8.8.8', 4);
  expect(lookup).toHaveBeenCalledTimes(1);
  respond();
  response.complete = true;
  response.end('source');
  expect((await result)?.buffer.toString()).toBe('source');
});

it.each([
  [{ address: '127.0.0.1', family: 4 }],
  [
    { address: '8.8.8.8', family: 4 },
    { address: '10.0.0.1', family: 4 },
  ],
])(
  'revalidates redirected DNS and blocks private addresses: %j',
  async (...addresses) => {
    const { service, respond } = setup(302, ['Location', '/next']);
    (lookup as jest.Mock)
      .mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }])
      .mockResolvedValue(addresses);
    const result = service.fetchBytes(
      'https://stats.example.org/data',
      '*/*',
      Date.now() + 1000,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    respond();
    expect(await result).toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(httpsRequest).toHaveBeenCalledTimes(1);
  },
);

it('does not read redirect bodies', async () => {
  const { service, response, respond } = setup(302, ['Location', '/next']);
  const result = service.requestPinned(
    new URL('https://stats.example.org/data'),
    { address: '8.8.8.8', family: 4 },
    {},
    1000,
  );
  respond();
  expect(await result).toMatchObject({ status: 302, buffer: Buffer.alloc(0) });
  expect(response.destroyed).toBe(true);
});
