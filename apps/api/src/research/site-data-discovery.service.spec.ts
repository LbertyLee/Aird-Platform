import { ConfigService } from '@nestjs/config';
import { DocumentParserService } from './document-parser.service';
import {
  SiteDataDiscoveryService,
  needsStructuredDiscovery,
} from './site-data-discovery.service';
import { lookup } from 'node:dns/promises';
import {
  checkStructuredCoverage,
  selectScopedRows,
} from './structured-coverage';
import type { ResearchQueryPlan } from '../modules/search/research-query-plan';

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));

const host = 'https://stats.gov.cn';

it('follows a page loader to its catalogue and discovers the ZIP download', async () => {
  const { service, fetchBytes } = setup();
  fetchBytes.mockImplementation(async (url) => {
    if (url === `${host}/regional/downloadzip.htm`)
      return page(
        `<title>Regional annual data</title><select id="kind"><option value="1">GDP</option></select><script src="js/app.js"></script>`,
        'text/html',
      );
    if (url === `${host}/regional/js/app.js`)
      return page(
        `var p=window.location.pathname; app.REQUIRED.push(["modules/"+app.TEMPLATE]);`,
        'application/javascript',
      );
    if (url === `${host}/regional/js/modules/downloadzip.js`)
      return page(
        `$.ajax({url: '/catalogue?kind='+kind}); var html='<a href="/zip/'+e.Zip+'.zip">data</a>';`,
        'application/javascript',
      );
    if (url === `${host}/catalogue?kind=1`)
      return page(
        '//CATALOGUE\n{"CSV":[{"Zip":"Annual","TableDesc":"State annual GDP"}]}',
        'application/json',
      );
    if (url === `${host}/zip/Annual.zip`)
      return page('archive payload', 'application/zip');
    return undefined;
  });
  await service.discover(
    [{ sourceUrl: `${host}/regional/downloadzip.htm` }],
    'State annual GDP',
  );
  expect(fetchBytes.mock.calls.map(([url]) => url)).toContain(
    `${host}/zip/Annual.zip`,
  );
});

function setup(
  maxPages = 8,
  adaptive?: {
    configured: boolean;
    planApiRequest: jest.Mock;
    fromBuffer: jest.Mock;
  },
) {
  const parser = {
    parseBuffer: jest.fn().mockResolvedValue({
      storageType: 'structured',
      structuredData: [{ year: 2020, births: 1200 }],
      textContent: '2020,1200',
      recordCount: 1,
    }),
  };
  const config = new ConfigService({ SITE_DISCOVERY_MAX_PAGES: maxPages });
  const service = new SiteDataDiscoveryService(
    parser as unknown as DocumentParserService,
    config,
    adaptive as never,
  );
  const fetchBytes = jest.spyOn(
    service as unknown as {
      fetchBytes(
        url: string,
      ): Promise<{ buffer: Buffer; headers: Headers } | undefined>;
    },
    'fetchBytes',
  );
  return { service, parser, fetchBytes };
}

it('executes an evidence-planned API GET and parses only its observed response', async () => {
  const adaptive = {
    configured: true,
    fromBuffer: jest.fn().mockResolvedValue(undefined),
    planApiRequest: jest.fn().mockResolvedValue({
      url: `${host}/api/v1/observations?country=USA&year=2020`,
      responseFormat: 'json',
      pagination: null,
    }),
  };
  const { service, parser, fetchBytes } = setup(1, adaptive);
  parser.parseBuffer.mockResolvedValue({
    storageType: 'structured',
    structuredData: [{ country: 'USA', year: 2020, value: 100 }],
    textContent: '[{"country":"USA","year":2020,"value":100}]',
    recordCount: 1,
  });
  fetchBytes.mockImplementation((url) => {
    if (url === `${host}/developers`)
      return Promise.resolve(
        page(
          '<title>API documentation</title><p>country and year parameters</p><a href="/api/v1/observations">Observations API</a>',
          'text/html',
        ),
      );
    if (url === `${host}/api/v1/observations?country=USA&year=2020`)
      return Promise.resolve(
        page('[{"country":"USA","year":2020,"value":100}]', 'application/json'),
      );
    return Promise.reject(new Error('Unexpected request URL'));
  });
  const results = await service.discover(
    [{ sourceUrl: `${host}/developers` }],
    'USA exports 2020',
    {
      structuredIntent: true,
      adaptiveBudget: { calls: 2 },
      context: {
        periods: ['2020'],
        entityCodes: [{ code: 'USA', name: 'United States' }],
      },
    },
  );
  expect(results).toHaveLength(1);
  expect(results[0].sourceUrl).toBe(
    `${host}/api/v1/observations?country=USA&year=2020`,
  );
  expect(parser.parseBuffer).toHaveBeenCalledTimes(1);
  expect(fetchBytes.mock.calls.map(([url]) => url)).toEqual([
    `${host}/developers`,
    `${host}/api/v1/observations?country=USA&year=2020`,
  ]);
});

it.each([true, false])(
  'retries an empty filtered response only when the bare API was observed=%s',
  async (observed) => {
    const bare = `${host}/api/observations`;
    const filtered = `${bare}?country=USA`;
    const adaptive = {
      configured: true,
      fromBuffer: jest.fn().mockResolvedValue(undefined),
      planApiRequest: jest.fn().mockResolvedValue({
        url: filtered,
        responseFormat: 'json',
        pagination: null,
      }),
    };
    const { service, fetchBytes } = setup(1, adaptive);
    fetchBytes.mockImplementation((url) => {
      if (url === `${host}/developers`)
        return Promise.resolve(
          page(
            `<title>API documentation</title>${observed ? '<a href="/api/observations">Data</a>' : ''}`,
            'text/html',
          ),
        );
      if (url === filtered) return Promise.resolve(page({ records: [] }));
      if (url === bare)
        return Promise.resolve(
          page([{ country: 'USA', year: 2020, value: 0 }]),
        );
      return Promise.reject(new Error('Unexpected request'));
    });
    const files = await service.discover(
      [{ sourceUrl: `${host}/developers` }],
      'USA exports 2020',
      { structuredIntent: true, adaptiveBudget: { calls: 2 } },
    );
    expect(files.map((file) => file.sourceUrl)).toEqual(observed ? [bare] : []);
    expect(fetchBytes).toHaveBeenCalledTimes(observed ? 3 : 2);
  },
);

it('follows observed same-path pagination within the ordinary page budget without a model', async () => {
  const { service, fetchBytes } = setup(2);
  fetchBytes.mockImplementation((url) => {
    if (url === `${host}/solar`)
      return Promise.resolve(page('<a href="?page=2">Next</a>', 'text/html'));
    if (url === `${host}/solar?page=2`)
      return Promise.resolve(
        page('<a href="/values.csv">Solar generation</a>', 'text/html'),
      );
    if (url === `${host}/values.csv`)
      return Promise.resolve(page('year,value\n2020,0', 'text/csv'));
    return Promise.reject(new Error('Unexpected navigation'));
  });
  const files = await service.discover(
    [{ sourceUrl: `${host}/solar` }],
    'annual solar generation 2020',
    { structuredIntent: true },
  );
  expect(files.map((file) => file.sourceUrl)).toEqual([`${host}/values.csv`]);
  expect(fetchBytes).toHaveBeenCalledTimes(3);
});

it('never fetches a model-planned API endpoint outside the source host', async () => {
  const adaptive = {
    configured: true,
    fromBuffer: jest.fn().mockResolvedValue(undefined),
    planApiRequest: jest.fn().mockResolvedValue({
      url: 'https://other.example.org/api/observations',
      responseFormat: 'json',
      pagination: null,
    }),
  };
  const { service, fetchBytes } = setup(1, adaptive);
  fetchBytes.mockResolvedValue(
    page('<title>API documentation</title>', 'text/html'),
  );
  expect(
    await service.discover(
      [{ sourceUrl: `${host}/developers` }],
      'USA exports 2020',
      { structuredIntent: true, adaptiveBudget: { calls: 2 } },
    ),
  ).toEqual([]);
  expect(fetchBytes.mock.calls.map(([url]) => url)).toEqual([
    `${host}/developers`,
  ]);
});

it.each(['text/html', 'application/problem+json'])(
  'rejects documented API error responses with content type %s',
  async (mime) => {
    const adaptive = {
      configured: true,
      fromBuffer: jest.fn().mockResolvedValue(undefined),
      planApiRequest: jest.fn().mockResolvedValue({
        url: `${host}/api/observations`,
        responseFormat: 'json',
        pagination: null,
      }),
    };
    const { service, parser, fetchBytes } = setup(1, adaptive);
    fetchBytes.mockImplementation((url) =>
      Promise.resolve(
        url === `${host}/developers`
          ? page('<title>API documentation</title>', 'text/html')
          : page('{"error":"Invalid Geo Code"}', mime),
      ),
    );
    const results = await service.discover(
      [{ sourceUrl: `${host}/developers` }],
      'USA exports 2020',
      { structuredIntent: true, adaptiveBudget: { calls: 2 } },
    );
    expect(results).toEqual([]);
    expect(parser.parseBuffer).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'bounds documented pagination and preserves completeness when empty termination=%s',
  async (emptyTermination) => {
    const adaptive = {
      configured: true,
      fromBuffer: jest.fn().mockResolvedValue(undefined),
      planApiRequest: jest.fn().mockResolvedValue({
        url: `${host}/api/observations?page=1`,
        responseFormat: 'json',
        pagination: { parameter: 'page', start: 1, step: 1, maxPages: 3 },
      }),
    };
    const { service, parser, fetchBytes } = setup(1, adaptive);
    fetchBytes.mockImplementation((url) => {
      if (url === `${host}/developers`)
        return Promise.resolve(
          page('<title>API documentation</title>', 'text/html'),
        );
      const number = Number(new URL(url).searchParams.get('page'));
      return Promise.resolve(
        page(
          JSON.stringify(
            emptyTermination && number === 3
              ? []
              : [{ year: 2020, value: number }],
          ),
          'application/json',
        ),
      );
    });
    const results = await service.discover(
      [{ sourceUrl: `${host}/developers` }],
      'USA exports 2020',
      { structuredIntent: true, adaptiveBudget: { calls: 2 } },
    );
    expect(results).toHaveLength(1);
    expect(results[0].metadata?.paginationComplete).toBe(emptyTermination);
    expect(fetchBytes).toHaveBeenCalledTimes(4);
    const parsedBytes = parser.parseBuffer.mock.calls[0] as unknown as [
      string,
      string,
      Buffer,
    ];
    expect(JSON.parse(parsedBytes[2].toString())).toHaveLength(
      emptyTermination ? 2 : 3,
    );
  },
);

it.each([
  { terminal: { error: 'rate limit exceeded' }, complete: false },
  { terminal: {}, complete: false },
  { terminal: { data: [], error: 'rate limit exceeded' }, complete: false },
  { terminal: { data: [] }, complete: true },
  { terminal: { data: [], totalRecords: 10 }, complete: false },
])(
  'distinguishes empty API pages from errors: %j',
  async ({ terminal, complete }) => {
    const adaptive = {
      configured: true,
      fromBuffer: jest.fn().mockResolvedValue(undefined),
      planApiRequest: jest.fn().mockResolvedValue({
        url: `${host}/api/observations?page=1`,
        responseFormat: 'json',
        pagination: { parameter: 'page', start: 1, step: 1, maxPages: 3 },
      }),
    };
    const { service, parser, fetchBytes } = setup(1, adaptive);
    fetchBytes.mockImplementation((url) =>
      Promise.resolve(
        url === `${host}/developers`
          ? page('<title>API documentation</title>', 'text/html')
          : page(
              new URL(url).searchParams.get('page') === '1'
                ? [{ year: 2020, value: 100 }]
                : terminal,
            ),
      ),
    );
    const results = await service.discover(
      [{ sourceUrl: `${host}/developers` }],
      'USA exports 2020',
      { structuredIntent: true, adaptiveBudget: { calls: 2 } },
    );
    expect(results).toHaveLength(1);
    expect(results[0].metadata?.paginationComplete).toBe(complete);
    expect(fetchBytes).toHaveBeenCalledTimes(3);
    const parsedBytes = parser.parseBuffer.mock.calls[0] as unknown as [
      string,
      string,
      Buffer,
    ];
    expect(JSON.parse(parsedBytes[2].toString())).toEqual([
      { year: 2020, value: 100 },
    ]);
  },
);

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it.each(['https://statistics.example.org', 'https://research.example.net'])(
  'follows observed API documentation and HTML export pages on %s',
  async (origin) => {
    const { service, parser, fetchBytes } = setup(4);
    fetchBytes.mockImplementation((url) => {
      if (url === `${origin}/`)
        return Promise.resolve(
          page(
            '<a href="/reports">Reports</a><a href="/developers">API documentation</a>',
            'text/html',
          ),
        );
      if (url === `${origin}/reports`)
        return Promise.resolve(page('<p>Report index</p>', 'text/html'));
      if (url === `${origin}/developers`)
        return Promise.resolve(
          page('<a href="/export">Export observations</a>', 'text/html'),
        );
      if (url === `${origin}/export`)
        return Promise.resolve(
          page('<a href="/observations.csv">Births 2020 CSV</a>', 'text/html'),
        );
      if (url === `${origin}/observations.csv`)
        return Promise.resolve(page('year,births\n2020,1200', 'text/csv'));
      return Promise.reject(new Error('Unexpected navigation'));
    });
    const results = await service.discover(
      [{ sourceUrl: `${origin}/` }],
      'births 2020 data',
    );
    expect(results.map((result) => result.sourceUrl)).toEqual([
      `${origin}/observations.csv`,
    ]);
    expect(parser.parseBuffer).toHaveBeenCalledTimes(1);
    expect(fetchBytes.mock.calls.map(([url]) => url)).toEqual([
      `${origin}/`,
      `${origin}/developers`,
      `${origin}/reports`,
      `${origin}/export`,
      `${origin}/observations.csv`,
    ]);
  },
);

it('fetches recognized extensionless endpoints with the download timeout stage and root deadline', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const config = new ConfigService({
    SITE_DISCOVERY_TIMEOUT_MS: 1_000,
    SITE_DISCOVERY_DOWNLOAD_TIMEOUT_MS: 30_000,
  });
  const parser = {
    parseBuffer: jest.fn().mockResolvedValue({
      storageType: 'structured',
      structuredData: [{ year: 2020, births: 1200 }],
      textContent: '2020,1200',
      recordCount: 1,
    }),
  };
  const service = new SiteDataDiscoveryService(
    parser as unknown as DocumentParserService,
    config,
  );
  const fetchBytes = jest
    .spyOn(service as any, 'fetchBytes')
    .mockResolvedValue(
      page('{"data":[{"year":2020,"births":1200}]}', 'application/json'),
    );

  await service.discover(
    [{ sourceUrl: `${host}/api/observations` }],
    'births data 2020',
    { structuredIntent: true, deadline: 60_000 },
  );

  const call = fetchBytes.mock.calls.find(
    ([url]: [string]) => url === `${host}/api/observations`,
  );
  expect(call?.[2]).toBe(60_000);
  expect(call?.[4]).toBe('download');
});

it('inspects a portal endpoint at the depth boundary without crawling HTML beyond it', async () => {
  const { service, fetchBytes } = setup(3);
  fetchBytes.mockImplementation(async (url) => {
    if (url === `${host}/`)
      return page('<a href="/datasets">Datasets</a>', 'text/html');
    if (url === `${host}/datasets`)
      return page('<a href="/developers">API documentation</a>', 'text/html');
    if (url === `${host}/developers`)
      return page(
        '<a href="/api/data">Observations API</a><a href="/api/blocked">Blocked API</a>',
        'text/html',
      );
    if (url === `${host}/api/data`)
      return page('<a href="/deeper">More HTML navigation</a>', 'text/html');
    throw new Error(`Unexpected navigation: ${url}`);
  });

  await service.discover([{ sourceUrl: `${host}/` }], 'births data 2020', {
    structuredIntent: true,
    allowUrl: (url) => !url.endsWith('/api/blocked'),
  });

  expect(fetchBytes.mock.calls.map(([url]) => url)).toEqual([
    `${host}/`,
    `${host}/datasets`,
    `${host}/developers`,
    `${host}/api/data`,
  ]);
  const call = (
    fetchBytes.mock.calls as unknown as Array<
      [string, string, number, unknown, string]
    >
  ).find(([url]) => url === `${host}/api/data`);
  expect(call?.[4]).toBe('download');
});

it('uses the download budget for a real endpoint when only the root page fits', async () => {
  const { service, fetchBytes } = setup(1);
  const endpoint = `${host}/api/observations/births?format=csv`;
  fetchBytes.mockImplementation((url) => {
    if (url === `${host}/`)
      return Promise.resolve(
        page(
          `<a href="/catalog">Catalog</a><a href="${endpoint}">Births</a><a href="${endpoint}">CSV</a>`,
          'text/html',
        ),
      );
    if (url === endpoint)
      return Promise.resolve(page('year,births\n2020,1200', 'text/csv'));
    throw new Error('Unexpected navigation');
  });
  const results = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'births data 2020',
  );
  expect(results.map(({ sourceUrl }) => sourceUrl)).toEqual([endpoint]);
  expect(fetchBytes.mock.calls.map(([url]) => url)).toEqual([
    `${host}/`,
    endpoint,
  ]);
});

it('downloads a matching endpoint observed on the last permitted directory page', async () => {
  const { service, fetchBytes } = setup(3);
  const endpoint = `${host}/api/observations/births`;
  fetchBytes.mockImplementation((url) => {
    if (url === `${host}/`)
      return Promise.resolve(
        page('<a href="/catalog">Catalog</a>', 'text/html'),
      );
    if (url === `${host}/catalog`)
      return Promise.resolve(page('<a href="/topics">Births</a>', 'text/html'));
    if (url === `${host}/topics`)
      return Promise.resolve(
        page(
          `<a href="${endpoint}">Births</a><a href="/api/data/blocked">Births</a>`,
          'text/html',
        ),
      );
    if (url === endpoint)
      return Promise.resolve(page('year,births\n2020,1200', 'text/csv'));
    throw new Error('Unexpected navigation');
  });
  const results = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'births data 2020',
    { allowUrl: (url) => !url.endsWith('/blocked') },
  );
  expect(results.map(({ sourceUrl }) => sourceUrl)).toEqual([endpoint]);
  expect(fetchBytes.mock.calls.map(([url]) => url)).toEqual([
    `${host}/`,
    `${host}/catalog`,
    `${host}/topics`,
    endpoint,
  ]);
});

it.each([
  ['application/json', '{"data":[{"year":2020,"births":1200}]}'],
  ['text/csv', 'year,births\n2020,1200'],
])(
  'reuses an observed extensionless %s response without downloading twice',
  async (mime, body) => {
    const { service, fetchBytes } = setup();
    fetchBytes.mockImplementation(async (url) =>
      url === `${host}/`
        ? page('<a href="/api/observations">Observations API</a>', 'text/html')
        : page(body, mime),
    );
    const results = await service.discover(
      [{ sourceUrl: `${host}/` }],
      'births 2020 data',
    );
    expect(results.map((result) => result.sourceUrl)).toEqual([
      `${host}/api/observations`,
    ]);
    expect(
      fetchBytes.mock.calls.filter(
        ([url]) => url === `${host}/api/observations`,
      ),
    ).toHaveLength(1);
  },
);

it('overlaps independent directory requests and preserves ranked files and limits', async () => {
  jest.useFakeTimers();
  const { service, fetchBytes } = setup();
  let active = 0;
  let peak = 0;
  fetchBytes.mockImplementation(async (url) => {
    if (url.endsWith('.csv'))
      return {
        buffer: Buffer.from('year,births\n2020,1200'),
        headers: new Headers({ 'content-type': 'text/csv' }),
      };
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 100));
    active--;
    const html =
      url === `${host}/`
        ? [1, 2, 3, 4].map((n) => `<a href="/data/${n}">数据</a>`).join('')
        : `<a href="${url}.csv">下载数据</a>`;
    return {
      buffer: Buffer.from(html),
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
    };
  });
  const startedAt = Date.now();
  const task = service.discover(
    [{ sourceUrl: `${host}/` }],
    '中国近10年人口出生数量',
    { structuredIntent: true },
  );
  await jest.runAllTimersAsync();
  const results = await task;
  expect(Date.now() - startedAt).toBe(300); // Serial traversal required 500 ms.
  expect(peak).toBe(3);
  expect(results.map((item) => item.sourceUrl)).toEqual(
    [1, 2, 3, 4].map((n) => `${host}/data/${n}.csv`),
  );
});

it('reserves the page budget and rejects duplicate, off-site and disallowed links', async () => {
  const { service, fetchBytes } = setup(2);
  fetchBytes.mockImplementation(async (url) => ({
    buffer: Buffer.from(
      url === `${host}/`
        ? '<a href="/data/1">数据</a><a href="/data/1">数据</a><a href="/data/2">数据</a><a href="https://example.com/data">数据</a><a href="/blocked.csv">数据</a>'
        : '<a href="/births.csv">下载</a>',
    ),
    headers: new Headers({ 'content-type': 'text/html' }),
  }));
  await service.discover([{ sourceUrl: `${host}/` }], '出生数量', {
    structuredIntent: true,
    allowUrl: (url) => !url.endsWith('blocked.csv'),
  });
  expect(fetchBytes.mock.calls.map(([url]) => url)).toEqual([
    `${host}/`,
    `${host}/data/1`,
    `${host}/births.csv`,
  ]);
});

it('opens an observed download catalogue before reports without needing model navigation', async () => {
  const parser = {
    parseBuffer: jest.fn().mockResolvedValue({
      storageType: 'structured',
      structuredData: [{ year: 2020, value: 12 }],
      textContent: '2020,12',
      recordCount: 1,
    }),
  };
  const adaptive = {
    configured: true,
    fromBuffer: jest.fn().mockResolvedValue(undefined),
  };
  const service = new SiteDataDiscoveryService(
    parser as never,
    new ConfigService({ SITE_DISCOVERY_MAX_PAGES: 2 }),
    adaptive as never,
  );
  const fetchBytes = jest
    .spyOn(service as any, 'fetchBytes')
    .mockImplementation(async (url: any) => {
      if (url === `${host}/topic/`)
        return page(
          '<a href="/topic/reports">Urban annual reports</a><a href="/topic/downloads">Downloads</a>',
          'text/html',
        );
      if (url === `${host}/topic/downloads`)
        return page(
          '<a href="/files/urban-share.xlsx">Urban population shares 1950–2050</a>',
          'text/html',
        );
      if (url.endsWith('.xlsx'))
        return page(
          'workbook',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
      return page('<p>No observations</p>', 'text/html');
    });

  const results = await service.discover(
    [{ sourceUrl: `${host}/topic/` }],
    'urban population data 1950-2020',
  );

  expect(results.map((item) => item.sourceUrl)).toContain(
    `${host}/files/urban-share.xlsx`,
  );
  expect(fetchBytes.mock.calls.map(([url]) => url)).not.toContain(
    `${host}/topic/reports`,
  );
  expect(
    adaptive.fromBuffer.mock.calls.every(
      (args: unknown[]) => args[1] !== 'page.html',
    ),
  ).toBe(true);
  expect(parser.parseBuffer).toHaveBeenCalled();
});

it('does not fetch after the caller deadline', async () => {
  const { service, fetchBytes } = setup();
  expect(
    await service.discover([{ sourceUrl: `${host}/` }], '出生数量', {
      structuredIntent: true,
      deadline: Date.now() - 1,
    }),
  ).toEqual([]);
  expect(fetchBytes).not.toHaveBeenCalled();
});

it.each([
  '查找 美国、澳大利亚external debt2015-2025',
  'US external-debt 2020',
  'mortality rate 1980–2020',
  'annual unemployment rate',
  'population last 10 years',
  'download economic data',
  '2021年地区生产总值排名前20',
  '2018-2024 renewable electricity generation',
  '查询2023年光伏装机容量',
  '全球专利申请量2010-2024',
  'annual hospital beds',
  'quarterly semiconductor revenue',
  '2022年各省铁路营业里程排名',
  'compare water consumption 2015-2023',
])('starts structured discovery for %s', (query) => {
  expect(needsStructuredDiscovery(query)).toBe(true);
});

it.each([
  'what is external debt?',
  'explain migration policy',
  'capital city of Australia',
  'explain the 2020 energy policy',
  '为什么2021年房价上涨',
])('keeps general questions out of data discovery: %s', (query) => {
  expect(needsStructuredDiscovery(query)).toBe(false);
});

it('uses planner intent for an unknown metric without requiring a year or a hardcoded keyword', () => {
  expect(
    needsStructuredDiscovery('获取最新的技术指标', {
      metrics: ['晶圆良率'],
      intent: 'metric_query',
    }),
  ).toBe(true);
  expect(
    needsStructuredDiscovery('wafer yield', {
      metrics: ['wafer yield'],
      intent: 'metric_query',
    }),
  ).toBe(true);
});

function page(
  body: unknown,
  type = 'application/json',
  extra: Record<string, string> = {},
) {
  return {
    buffer: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    headers: new Headers({ 'content-type': type, ...extra }),
  };
}

type PinnedResponse = {
  status: number;
  headers: Headers;
  buffer: Buffer;
};

function mockPinnedRequest(
  service: SiteDataDiscoveryService,
  respond: (
    url: URL,
    headers: Record<string, string>,
    timeoutMs: number,
  ) => PinnedResponse | Promise<PinnedResponse>,
) {
  return jest
    .spyOn(
      service as unknown as {
        requestPinned: (
          url: URL,
          address: { address: string; family: number },
          headers: Record<string, string>,
          timeoutMs: number,
        ) => Promise<PinnedResponse>;
      },
      'requestPinned',
    )
    .mockImplementation((url, _address, headers, timeoutMs) =>
      Promise.resolve(respond(url, headers, timeoutMs)),
    );
}

it('logs page, script, candidate, download and parse stages without query strings', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const parser = {
    parseBuffer: jest.fn().mockResolvedValue({
      storageType: 'structured',
      structuredData: [{ year: 2020, value: 12 }],
      textContent: '2020,12',
      recordCount: 1,
    }),
  };
  const service = new SiteDataDiscoveryService(
    parser as never,
    new ConfigService({ SITE_DISCOVERY_MAX_PAGES: 2 }),
  );
  const log = jest.spyOn((service as any).logger, 'log').mockImplementation();
  const debug = jest
    .spyOn((service as any).logger, 'debug')
    .mockImplementation();
  mockPinnedRequest(service, (url) => {
    if (url.pathname.endsWith('/data.csv'))
      return { status: 200, ...page('year,value\\n2020,12', 'text/csv') };
    if (url.pathname.endsWith('/main.js'))
      return {
        status: 200,
        ...page('const noop = true;', 'application/javascript'),
      };
    return {
      status: 200,
      ...page(
        '<script src="/main.js"></script><a href="/data.csv">Download</a>',
        'text/html',
      ),
    };
  });
  const results = await service.discover(
    [{ sourceUrl: `${host}/?access_token=do-not-log` }],
    'unknown metric 2020',
    { structuredIntent: true },
  );
  const diagnostics = [...log.mock.calls, ...debug.mock.calls].flat().join(' ');
  expect(results).toHaveLength(1);
  expect(diagnostics).toContain('stage=page');
  expect(diagnostics).toContain('stage=download');
  expect(diagnostics).toContain('stage=success');
  expect(diagnostics).toContain('parsedSources=1');
  expect(diagnostics).not.toContain('do-not-log');
});

it.each([
  '<base href="../"><a href="files/urban-share.xlsx">Urban population shares</a>',
  '<base href=../><a href=files/urban-share.xlsx>Urban population shares</a>',
  '<base href="../"><button data-download-url="files/urban-share.xlsx">Download</button>',
])(
  'resolves document download controls using the HTML base: %s',
  async (html) => {
    const { service, fetchBytes } = setup();
    const root = `${host}/portal/downloads/`;
    const file = `${host}/portal/files/urban-share.xlsx`;
    fetchBytes.mockImplementation(async (url) => {
      if (url === root) return page(html, 'text/html');
      if (url === file)
        return page(
          'workbook',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
      return undefined;
    });
    const result = await service.discover(
      [{ sourceUrl: root }],
      'Urban population shares',
      { structuredIntent: true },
    );
    const fetched = fetchBytes.mock.calls.map(([url]) => url);
    expect(fetched).toContain(file);
    expect(fetched).not.toContain(`${root}files/urban-share.xlsx`);
    expect(fetched).not.toContain(`${host}/files/urban-share.xlsx`);
    expect(result).toHaveLength(1);
  },
);

it('discovers a relative workbook URL with spaces in a script catalogue', async () => {
  const { service, parser, fetchBytes } = setup();
  parser.parseBuffer.mockResolvedValue({
    storageType: 'structured',
    structuredData: [
      {
        __sheet: 'Cities',
        ISO3_Code: 'CHN',
        Location: 'China',
        2020: 65.4,
      },
      {
        __sheet: 'Towns',
        ISO3_Code: 'CHN',
        Location: 'China',
        2020: 22.1,
      },
      { __sheet: 'info', ISO3_Code: 'CHN', Location: 'China', 2020: 1 },
    ],
    textContent: 'workbook records',
    recordCount: 3,
    metadata: { format: 'xlsx' },
  });
  fetchBytes.mockImplementation(async (url) => {
    if (url === `${host}/wup/downloads`)
      return page(
        '<base href="/wup/"><script src="main.js"></script>',
        'text/html',
      );
    if (url === `${host}/wup/main.js`)
      return page(
        '{"name":"WUP2025-F02","url":"assets/Download/Countries and Aggregates/WUP2025-F02-Degree-of-Urbanization_percPop_by_category.xlsx"}',
        'application/javascript',
      );
    if (url.endsWith('.xlsx'))
      return page(
        'workbook',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
    return undefined;
  });
  const result = await service.discover(
    [{ sourceUrl: `${host}/wup/downloads` }],
    'Degree of Urbanization 1950-2020',
    { structuredIntent: true },
  );
  expect(fetchBytes.mock.calls.map(([url]) => url)).toContain(
    `${host}/wup/assets/Download/Countries%20and%20Aggregates/WUP2025-F02-Degree-of-Urbanization_percPop_by_category.xlsx`,
  );
  expect(result).toHaveLength(2);
  const workbook = result.find((source) =>
    source.sourceUrl?.includes('WUP2025-F02-Degree-of-Urbanization'),
  );
  expect(result.map((source) => source.sourceUrl)).toContain(
    'https://population.un.org/wup/assets/Download/Countries%20and%20Aggregates/WUP2025-F02-Degree-of-Urbanization_percPop_by_category.xlsx',
  );
  expect(workbook?.structuredData).toMatchObject([
    {
      ISO3_Code: 'CHN',
      indicator: 'Urban population share by degree of urbanization',
      unit: '%',
      category: 'Cities',
    },
    {
      ISO3_Code: 'CHN',
      indicator: 'Urban population share by degree of urbanization',
      unit: '%',
      category: 'Towns',
    },
  ]);
  expect(workbook?.recordCount).toBe(2);
  expect(parser.parseBuffer).toHaveBeenCalledWith(
    expect.stringMatching(/^WUP2025-F02-Degree-of-Urbanization/),
    expect.any(String),
    expect.any(Buffer),
    {},
  );
});

it('discovers an extensionless API in a script and flattens paginated rows before parsing', async () => {
  const { service, parser, fetchBytes } = setup();
  fetchBytes.mockImplementation(async (url) => {
    if (url === `${host}/`)
      return page('<script src="/assets/main.js"></script>', 'text/html');
    if (url.endsWith('.js'))
      return page(
        'const dataUrl="/api/data?year=2020&page=1";',
        'application/javascript',
      );
    if (url.endsWith('page=1'))
      return page({
        data: [{ year: 2020, value: 12 }],
        nextPage: '?year=2020&page=2',
      });
    return page({ data: [{ year: 2021, value: 13 }], nextPage: null });
  });
  const result = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'external debt2015-2025',
  );
  expect(result).toHaveLength(1);
  expect(JSON.parse(parser.parseBuffer.mock.calls[0][2].toString())).toEqual([
    { year: 2020, value: 12 },
    { year: 2021, value: 13 },
  ]);
  expect(result[0].metadata).toMatchObject({
    paginationComplete: true,
    discoveredFrom: `${host}/`,
    discoveryPageUrls: [
      `${host}/api/data?year=2020&page=1`,
      `${host}/api/data?year=2020&page=2`,
    ],
  });
});

it('discovers a button download without a file extension using its response MIME', async () => {
  const { service, parser, fetchBytes } = setup();
  fetchBytes.mockImplementation(async (url) =>
    url === `${host}/`
      ? page(
          '<button data-download-url="/export?format=csv&amp;year=2020">Export</button>',
          'text/html',
        )
      : page('year,value\n2020,123', 'text/csv'),
  );
  const result = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'external debt2020',
  );
  expect(result[0].sourceUrl).toBe(`${host}/export?format=csv&year=2020`);
  expect(parser.parseBuffer.mock.calls[0][1]).toBe('text/csv');
});

it('parses binary downloads using their content-disposition filename', async () => {
  const { service, parser, fetchBytes } = setup();
  fetchBytes.mockResolvedValue(
    page('year,value\n2020,123', 'application/octet-stream', {
      'content-disposition': "attachment; filename*=UTF-8''external%20debt.csv",
    }),
  );
  const result = await service.discover(
    [{ sourceUrl: `${host}/export` }],
    'external debt2020',
  );
  expect(result[0].title).toBe('external debt.csv');
  expect(parser.parseBuffer.mock.calls[0][1]).toBe('text/csv');
});

it('prioritizes relevant downloads using accessible labels rather than the first six files', async () => {
  const { service, fetchBytes } = setup(1);
  fetchBytes.mockImplementation(async (url) =>
    url === `${host}/`
      ? page(
          [
            ...Array.from(
              { length: 8 },
              (_, i) => `<a href="/${i}.csv">Download</a>`,
            ),
            '<a href="/debt.csv" aria-label="Table 17 Gross external debt liabilities">Download</a>',
          ].join(''),
          'text/html',
        )
      : page('year,value\n2020,123', 'text/csv'),
  );
  const result = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'external debt2020',
  );
  expect(result).toHaveLength(6);
  expect(result[0].sourceUrl).toBe(`${host}/debt.csv`);
});

it.each([
  ['查询2023年光伏装机容量数据', '光伏装机容量', undefined],
  ['annual hospital beds 2015-2023', 'Hospital beds', undefined],
  ['patent applications 2010-2024', 'Patent applications', undefined],
  [
    '查找晶圆良率2020-2024',
    'Wafer yield',
    { metrics: ['晶圆良率'], terms: ['wafer yield'] },
  ],
] as const)(
  'ranks arbitrary subjects and planner translations: %s',
  async (query, subject, context) => {
    const { service, fetchBytes } = setup(1);
    fetchBytes.mockImplementation(async (url) =>
      url === `${host}/`
        ? page(
            `<ul>${Array.from({ length: 8 }, (_, i) => `<li><h4>Other series</h4><a href="/${i}.csv">Download</a></li>`).join('')}
      <li><h4>${subject}</h4><a href="/target.csv">Download</a></li></ul>`,
            'text/html',
          )
        : page('year,value\n2023,123', 'text/csv'),
    );
    const result = await service.discover([{ sourceUrl: `${host}/` }], query, {
      context: context
        ? { metrics: [...context.metrics], terms: [...context.terms] }
        : undefined,
    });
    expect(result[0].sourceUrl).toBe(`${host}/target.csv`);
  },
);

it('follows a relevant subject directory even when its label and path do not say data', async () => {
  const { service, fetchBytes } = setup(2);
  fetchBytes.mockImplementation(async (url) => {
    if (url === `${host}/`)
      return page(
        '<a href="/data/other">Other statistics</a><a href="/topics/patents">Patent applications</a>',
        'text/html',
      );
    if (url.endsWith('/patents'))
      return page('<a href="/patents.csv">Download</a>', 'text/html');
    return page('year,value\n2023,123', 'text/csv');
  });
  const result = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'patent applications 2020-2024',
  );
  expect(result[0].sourceUrl).toBe(`${host}/patents.csv`);
  expect(fetchBytes.mock.calls.map(([url]) => url)).not.toContain(
    `${host}/data/other`,
  );
});

it.each(['/browse?topic=patents', '/topics/patents/index'])(
  'follows an observed subject in the route %s with a generic label',
  async (route) => {
    const { service, fetchBytes } = setup(2);
    fetchBytes.mockImplementation((url) => {
      if (url === `${host}/`)
        return Promise.resolve(
          page(`<a href="${route}">Browse</a>`, 'text/html'),
        );
      if (url === `${host}${route}`)
        return Promise.resolve(
          page('<a href="/records.csv">Download</a>', 'text/html'),
        );
      return Promise.resolve(page('year,value\n2023,123', 'text/csv'));
    });
    const result = await service.discover(
      [{ sourceUrl: `${host}/` }],
      'patents 2023 data',
    );
    expect(result.map(({ sourceUrl }) => sourceUrl)).toEqual([
      `${host}/records.csv`,
    ]);
    expect(fetchBytes.mock.calls.map(([url]) => url)).toEqual([
      `${host}/`,
      `${host}${route}`,
      `${host}/records.csv`,
    ]);
  },
);

it('keeps a shallow subject reachable when catalogues have many descendants', async () => {
  const { service, fetchBytes } = setup();
  fetchBytes.mockImplementation((url) => {
    const path = new URL(url).pathname;
    if (path === '/')
      return Promise.resolve(
        page(
          [1, 2, 3]
            .map((i) => `<a href="/catalog/${i}">Catalogue</a>`)
            .join('') + '<a href="/topics/patents">Patents</a>',
          'text/html',
        ),
      );
    if (/^\/catalog\/\d$/.test(path))
      return Promise.resolve(
        page(
          `<a href="${path}/a">Browse</a><a href="${path}/b">Catalogue</a>`,
          'text/html',
        ),
      );
    if (path === '/topics/patents')
      return Promise.resolve(
        page('<a href="/records.csv">Download</a>', 'text/html'),
      );
    return Promise.resolve(
      path === '/records.csv'
        ? page('year,value\n2023,123', 'text/csv')
        : page('', 'text/html'),
    );
  });
  const result = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'patents 2023 data',
  );
  expect(result.map(({ sourceUrl }) => sourceUrl)).toEqual([
    `${host}/records.csv`,
  ]);
  const opened = fetchBytes.mock.calls.map(([url]) => url);
  expect(opened.indexOf(`${host}/topics/patents`)).toBeLessThan(4);
  expect(opened.length).toBeLessThanOrEqual(9);
});

it('reaches a matching third-level subject within eight pages despite a crowded first level', async () => {
  const { service, fetchBytes } = setup();
  const pages = new Map([
    [
      '/data',
      [
        '<a href="/developers">For developers</a>',
        '<a href="/data/overview">By topic</a>',
        ...Array.from(
          { length: 10 },
          (_, i) => `<a href="/data/${i}">Data by place</a>`,
        ),
        '<a href="/data/overview">Browse data by topic: prices, solar, employment</a>',
      ].join(''),
    ],
    ['/data/overview', '<a href="/data/solar">Solar and wind</a>'],
    [
      '/data/solar',
      [
        '<a href="/data/solar/other">Other series</a>',
        '<a href="/data/solar/2023">2023</a>',
        '<a href="/data/solar/blocked">Solar generation</a>',
        '<a href="https://other.example.org/solar">Solar generation</a>',
        '<a href="/data/solar/production">Solar generation</a>',
      ].join(''),
    ],
    [
      '/data/solar/production',
      '<a href="/downloaded.csv">Solar generation</a><a href="/data/solar/fourth">Solar generation</a>',
    ],
  ]);
  fetchBytes.mockImplementation((url) =>
    Promise.resolve(
      url.endsWith('.csv')
        ? page('year,value\n2023,123', 'text/csv')
        : page(pages.get(new URL(url).pathname) ?? '', 'text/html'),
    ),
  );
  const result = await service.discover(
    [{ sourceUrl: `${host}/data` }],
    '发电量年度数据 1980-2023',
    {
      context: { terms: ['solar generation'] },
      allowUrl: (url) => !url.endsWith('/blocked'),
    },
  );
  const opened = fetchBytes.mock.calls.map(([url]) => url);
  expect(result.map(({ sourceUrl }) => sourceUrl)).toEqual([
    `${host}/downloaded.csv`,
  ]);
  expect(opened.length).toBeLessThanOrEqual(9);
  expect(opened.filter((url) => url.endsWith('/overview'))).toHaveLength(1);
  expect(
    opened.some((url) =>
      /other\.example|\/(other|2023|blocked|fourth)$/.test(url),
    ),
  ).toBe(false);
});

it.each([0, 1, 2])(
  'respects an explicit navigation depth of %i even for exact subject matches',
  async (limit) => {
    const service = new SiteDataDiscoveryService(
      {} as DocumentParserService,
      new ConfigService({ SITE_DISCOVERY_MAX_DEPTH: limit }),
    );
    const fetchBytes = jest
      .spyOn(
        service as unknown as {
          fetchBytes(url: string): Promise<ReturnType<typeof page>>;
        },
        'fetchBytes',
      )
      .mockImplementation((url) =>
        Promise.resolve(
          page(
            `<a href="/data/${Number(url.split('/').pop()) + 1}">Solar generation</a>`,
            'text/html',
          ),
        ),
      );
    await service.discover(
      [{ sourceUrl: `${host}/data/0` }],
      'solar generation annual data 2023',
    );
    expect(fetchBytes).toHaveBeenCalledTimes(limit + 1);
  },
);

it.each([
  {
    subject: 'renewable capacity',
    columns: ['country', 'year', 'renewable capacity'],
    data: [['China', 2023, 100]],
  },
  {
    subject: 'hospital beds',
    fields: ['country', 'year', 'hospital beds'],
    rows: [['China', 2023, 200]],
  },
])(
  'parses column-oriented tables for $subject through the real parser',
  async (body) => {
    const service = new SiteDataDiscoveryService(
      new DocumentParserService(undefined!),
      new ConfigService(),
    );
    jest
      .spyOn(service as any, 'fetchBytes')
      .mockResolvedValue(page({ payload: body }));
    const result = await service.discover(
      [{ sourceUrl: `${host}/api/data` }],
      `annual ${body.subject} 2023`,
    );
    expect(result[0].recordCount).toBe(1);
    expect(result[0].structuredData).toEqual([
      expect.objectContaining({ country: 'China', year: 2023 }),
    ]);
  },
);

it('extracts unrelated kinds of inline HTML tables and preserves units, headers and missing values', async () => {
  const { service, fetchBytes } = setup(1);
  fetchBytes.mockResolvedValue(
    page(
      `<title>Energy statistics</title>
    <table><caption>Capacity (MW)</caption><tr><th>Country</th><th>Year</th><th>Solar capacity (MW)</th><th>Wind capacity (MW)</th></tr>
    <tr><td>China</td><td>2023</td><td>100</td><td>200</td></tr><tr><td>Australia</td><td>2023</td><td></td><td>50</td></tr></table>`,
      'text/html',
    ),
  );
  const result = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'renewable capacity 2023',
  );
  expect(result[0].metadata?.provider).toBe('site-html-table');
  expect(result[0].structuredData).toEqual([
    {
      Country: 'China',
      Year: '2023',
      'Solar capacity (MW)': '100',
      'Wind capacity (MW)': '200',
      __table: 'Capacity (MW)',
    },
    {
      Country: 'Australia',
      Year: '2023',
      'Solar capacity (MW)': '',
      'Wind capacity (MW)': '50',
      __table: 'Capacity (MW)',
    },
  ]);
});

it('preserves grouped HTML headers and row spans without inventing blank cells', async () => {
  const { service, fetchBytes } = setup(1);
  fetchBytes.mockResolvedValue(
    page(
      `<table>
    <tr><th rowspan="2">Country</th><th colspan="2">Capacity (MW)</th></tr><tr><th>Solar</th><th>Wind</th></tr>
    <tr><td rowspan="2">China</td><td>100</td><td>200</td></tr><tr><td>150</td><td>250</td></tr></table>`,
      'text/html',
    ),
  );
  const result = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'capacity data',
  );
  expect(result[0].structuredData).toEqual([
    {
      Country: 'China',
      'Capacity (MW) | Solar': '100',
      'Capacity (MW) | Wind': '200',
      __table: '1',
    },
    {
      Country: 'China',
      'Capacity (MW) | Solar': '150',
      'Capacity (MW) | Wind': '250',
      __table: '1',
    },
  ]);
});

it('recognizes a year-column HTML matrix without requiring th tags', async () => {
  const { service, fetchBytes } = setup(1);
  fetchBytes.mockResolvedValue(
    page(
      '<table><tr><td>Patent applications</td><td>2022</td><td>2023</td></tr><tr><td>China</td><td>120</td><td>150</td></tr></table>',
      'text/html',
    ),
  );
  const result = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'patent applications 2022-2023',
  );
  expect(result[0].structuredData).toEqual([
    {
      'Patent applications': 'China',
      '2022': '120',
      '2023': '150',
      __table: '1',
    },
  ]);
});

it('does not reuse results ranked for a different semantic metric context', async () => {
  const { service, fetchBytes } = setup(1);
  fetchBytes.mockImplementation(async (url) =>
    url === `${host}/`
      ? page(
          '<a href="/solar.csv">Solar capacity</a><a href="/hospital.csv">Hospital beds</a>',
          'text/html',
        )
      : page('year,value\n2023,100', 'text/csv'),
  );
  const solar = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'annual values 2023',
    { context: { metrics: ['solar capacity'] } },
  );
  const hospital = await service.discover(
    [{ sourceUrl: `${host}/` }],
    'annual values 2023',
    { context: { metrics: ['hospital beds'] } },
  );
  expect(solar[0].sourceUrl).toBe(`${host}/solar.csv`);
  expect(hospital[0].sourceUrl).toBe(`${host}/hospital.csv`);
});

it.each([
  { columns: ['value', 'value'], data: [[1, 2]] },
  { columns: ['year', 'capacity'], data: [[2023]] },
  { columns: ['', 'capacity'], data: [[2023, 100]] },
])('rejects ambiguous column-oriented JSON: %j', async (body) => {
  const { service, fetchBytes } = setup();
  fetchBytes.mockResolvedValue(page(body));
  expect(
    await service.discover(
      [{ sourceUrl: `${host}/api/data` }],
      'annual capacity',
    ),
  ).toEqual([]);
});

it('rejects navigation tables and ambiguous duplicate column headers', async () => {
  const { service, fetchBytes } = setup(1);
  fetchBytes.mockResolvedValue(
    page(
      '<table><tr><th>Menu</th><th>Link</th></tr><tr><td>Home</td><td>Statistics</td></tr></table><table><tr><th>Value</th><th>Value</th></tr><tr><td>100</td><td>200</td></tr></table>',
      'text/html',
    ),
  );
  expect(
    await service.discover([{ sourceUrl: `${host}/` }], 'solar capacity data'),
  ).toEqual([]);
});

it('follows HTTP Link pagination without requiring a JSON next field', async () => {
  const { service, parser, fetchBytes } = setup();
  fetchBytes
    .mockResolvedValueOnce(
      page([{ year: 2020, value: 1 }], 'application/json', {
        link: '<?page=2>; rel="next"',
      }),
    )
    .mockResolvedValueOnce(page([{ year: 2021, value: 2 }]));
  const result = await service.discover(
    [{ sourceUrl: `${host}/api/data?page=1` }],
    'external debt2020-2021',
  );
  expect(result[0].metadata?.paginationComplete).toBe(true);
  expect(
    JSON.parse(parser.parseBuffer.mock.calls[0][2].toString()),
  ).toHaveLength(2);
});

it('resolves relative script fetches against the document and ignores incomplete JS expressions', async () => {
  const { service, fetchBytes } = setup();
  fetchBytes.mockImplementation(async (url) => {
    if (url.endsWith('/portal/'))
      return page('<script src="/assets/main.js"></script>', 'text/html');
    if (url.endsWith('.js'))
      return page(
        'fetch("data?year=2020"); fetch("/api/data?country=" + selected);',
        'application/javascript',
      );
    return page([{ year: 2020, value: 123 }]);
  });
  const result = await service.discover(
    [{ sourceUrl: `${host}/portal/` }],
    'external debt2020',
  );
  expect(result[0].sourceUrl).toBe(`${host}/portal/data?year=2020`);
  expect(fetchBytes.mock.calls.map(([url]) => url)).not.toContain(
    `${host}/api/data?country=`,
  );
});

it('handles a JSON API as the initial search result', async () => {
  const { service, parser, fetchBytes } = setup();
  fetchBytes.mockResolvedValue(page({ results: [{ year: 2020, value: 123 }] }));
  await service.discover(
    [{ sourceUrl: `${host}/series` }],
    'external debt2020',
  );
  expect(JSON.parse(parser.parseBuffer.mock.calls[0][2].toString())).toEqual([
    { year: 2020, value: 123 },
  ]);
});

it('uses the exact population portal scope for the official endpoint', async () => {
  const { service, fetchBytes } = setup();
  const root =
    'https://population.un.org/dataportal/data/indicators/65/locations/156,840/start/1980/end/2020/table/pivotbylocation';
  const endpoint =
    'https://population.un.org/dataportalapi/api/v1/data/indicators/65/locations/156,840/start/1980/end/2020?pagingInHeader=false';
  fetchBytes.mockImplementation(async (url) =>
    url === endpoint
      ? page({ data: [{ locationId: 156, timeLabel: '1980', value: 7.2 }] })
      : page('', 'text/html'),
  );
  const result = await service.discover(
    [{ sourceUrl: root }],
    'mortality rate 1980-2020',
  );
  expect(result[0].sourceUrl).toBe(endpoint);
  expect(result[0].metadata?.discoveredFrom).toBe(root);
});

it.each([
  'https://evil.org/api/data',
  'http://127.0.0.1/api/data',
  '?page=1',
  'http://[invalid',
])(
  'preserves partial data and flags blocked or cyclic pagination: %s',
  async (next) => {
    const { service, fetchBytes } = setup();
    fetchBytes.mockResolvedValue(
      page({ data: [{ year: 2020, value: 123 }], next }),
    );
    const result = await service.discover(
      [{ sourceUrl: `${host}/api/data?page=1` }],
      'external debt2020',
    );
    expect(fetchBytes).toHaveBeenCalledTimes(1);
    expect(result[0].metadata?.paginationComplete).toBe(false);
  },
);

it('bounds API pagination and flags truncation', async () => {
  const { service, fetchBytes } = setup();
  fetchBytes.mockImplementation(async (url) => {
    const index = Number(new URL(url).searchParams.get('page'));
    return page({
      data: [{ year: 2000 + index, value: index }],
      next: `?page=${index + 1}`,
    });
  });
  const result = await service.discover(
    [{ sourceUrl: `${host}/api/data?page=1` }],
    'external debt2000-2020',
  );
  expect(fetchBytes).toHaveBeenCalledTimes(5);
  expect(result[0].metadata?.paginationComplete).toBe(false);
});

it('keeps earlier data when pagination fails and reports an incomplete download', async () => {
  const { service, fetchBytes } = setup();
  fetchBytes
    .mockResolvedValue(undefined)
    .mockResolvedValueOnce(
      page({ data: [{ year: 2020, value: 123 }], next: '?page=2' }),
    )
    .mockResolvedValueOnce(undefined);
  const result = await service.discover(
    [{ sourceUrl: `${host}/api/data?page=1` }],
    'external debt2020',
  );
  expect(result[0].metadata).toMatchObject({
    paginationComplete: false,
    discoveryPageUrls: [`${host}/api/data?page=1`],
  });
  await service.discover(
    [{ sourceUrl: `${host}/api/data?page=1` }],
    'external debt2020',
  );
  expect(fetchBytes).toHaveBeenCalledTimes(3); // Partial results must not suppress a retry via cache.
});

it('marks missing pagination links incomplete when the API advertises additional rows', async () => {
  const { service, fetchBytes } = setup();
  fetchBytes.mockResolvedValue(
    page({ data: [{ year: 2020, value: 123 }], totalRecords: 200 }),
  );
  const result = await service.discover(
    [{ sourceUrl: `${host}/api/data` }],
    'external debt2020',
  );
  expect(result[0].metadata?.paginationComplete).toBe(false);
});

it('passes official portal observations through the real parser and downstream scope checks', async () => {
  const parser = new DocumentParserService(undefined!);
  const service = new SiteDataDiscoveryService(parser, new ConfigService());
  jest.spyOn(service as any, 'fetchBytes').mockResolvedValue(
    page({
      data: [
        {
          location: 'China',
          iso3: 'CHN',
          timeLabel: '2020',
          indicator: 'Crude death rate',
          unitLabel: 'deaths per 1,000 population',
          value: 7.2,
        },
        {
          location: 'Australia',
          iso3: 'AUS',
          timeLabel: '2020',
          indicator: 'Crude death rate',
          unitLabel: 'deaths per 1,000 population',
          value: 6.5,
        },
      ],
    }),
  );
  const result = await service.discover(
    [{ sourceUrl: `${host}/api/data` }],
    'mortality2020',
  );
  expect(result[0].recordCount).toBe(2);
  const rows = selectScopedRows(result[0].structuredData, {
    entities: ['中国'],
    periods: ['2020'],
    metrics: ['Crude death rate'],
    preferredIndicatorCodes: [],
  } as unknown as ResearchQueryPlan);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    countryCode: 'CHN',
    year: '2020',
    value: 7.2,
    unit: 'deaths per 1,000 population',
  });
});

it('counts only the requested metric actually mapped from the source', () => {
  const plan = {
    entities: ['中国'],
    periods: ['2020'],
    metrics: ['光纤铺设密度', '海床覆盖率'],
    preferredIndicatorCodes: [],
  } as unknown as ResearchQueryPlan;
  const row = {
    entity: '中国',
    indicator: plan.metrics[0],
    year: 2020,
    value: 12.5,
    extractionMethod: 'model_layout',
    category: 'Observed category',
    citation: { metric: 'Fibre deployment density' },
    unit: 'km/km²',
  };
  const structuredData = [
    row,
    { ...row, year: 2021 },
    { ...row, entity: '巴西' },
    { ...row, indicator: 'Unrelated metric' },
    { entity: '中国', '2020': 15 },
  ];
  expect(selectScopedRows(structuredData, plan)).toEqual([row]);
  const source = {
    storageType: 'structured',
    metadata: { format: 'model-layout' },
    structuredData,
  };
  expect(
    checkStructuredCoverage(
      [source] as unknown as Parameters<typeof checkStructuredCoverage>[0],
      plan,
    ),
  ).toEqual({ complete: false, gaps: ['中国 海床覆盖率 2020 年'] });
});

it('does not publish API schemas, empty responses or off-site script endpoints as data', async () => {
  const { service, parser, fetchBytes } = setup();
  fetchBytes.mockImplementation(async (url) =>
    url === `${host}/`
      ? page(
          '<script>fetch("https://evil.org/api/data");const apiUrl="/api/data";</script>',
          'text/html',
        )
      : page({ data: [{ id: 65, year: 2020, name: 'Indicator metadata' }] }),
  );
  expect(
    await service.discover([{ sourceUrl: `${host}/` }], 'mortality1980-2020'),
  ).toEqual([]);
  expect(parser.parseBuffer).not.toHaveBeenCalled();
  expect(fetchBytes.mock.calls.every(([url]) => url.startsWith(host))).toBe(
    true,
  );
});

it('sends the population token only to its official API and rejects redirects to other hosts', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const parser = { parseBuffer: jest.fn() };
  const service = new SiteDataDiscoveryService(
    parser as unknown as DocumentParserService,
    new ConfigService({ UN_POPULATION_API_TOKEN: 'test-token' }),
  );
  const requestMock = mockPinnedRequest(service, () => ({
    status: 302,
    ...page('', 'text/plain', {
      location: 'https://evil.org/api/data',
    }),
  }));
  const result = await service.discover(
    [
      {
        sourceUrl:
          'https://population.un.org/dataportalapi/api/v1/data/indicators/65',
      },
    ],
    'mortality1980-2020',
  );
  expect(result).toEqual([]);
  expect(requestMock).toHaveBeenCalledTimes(1);
  expect(requestMock.mock.calls[0][2]).toMatchObject({
    Authorization: 'Bearer test-token',
  });
  requestMock
    .mockClear()
    .mockImplementation(() =>
      Promise.resolve({ status: 200, ...page([], 'application/json') }),
    );
  await service.discover(
    [{ sourceUrl: `${host}/api/data` }],
    'external debt2020',
  );
  expect(requestMock.mock.calls[0][2]).not.toHaveProperty('Authorization');
});

it('rejects private DNS resolutions before making a request', async () => {
  (lookup as jest.Mock).mockResolvedValue([
    { address: '127.0.0.1', family: 4 },
  ]);
  const service = new SiteDataDiscoveryService(
    {} as DocumentParserService,
    new ConfigService(),
  );
  const requestMock = mockPinnedRequest(service, () => ({
    status: 200,
    ...page([], 'application/json'),
  }));
  expect(
    await service.discover(
      [{ sourceUrl: `${host}/api/data` }],
      'external debt2020',
    ),
  ).toEqual([]);
  expect(requestMock).not.toHaveBeenCalled();
});

it('does not parse authentication errors as data', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const parser = { parseBuffer: jest.fn() };
  const service = new SiteDataDiscoveryService(
    parser as unknown as DocumentParserService,
    new ConfigService(),
  );
  mockPinnedRequest(service, () => ({
    status: 401,
    ...page('', 'text/plain'),
  }));
  expect(
    await service.discover(
      [{ sourceUrl: `${host}/api/data` }],
      'external debt2020',
    ),
  ).toEqual([]);
  expect(parser.parseBuffer).not.toHaveBeenCalled();
});

it('does not treat an HTML error page as a downloadable workbook', async () => {
  const { service, parser, fetchBytes } = setup(1);
  fetchBytes.mockResolvedValue(
    page('<html><body>Access denied</body></html>', 'text/html'),
  );
  const result = await service.discover(
    [{ sourceUrl: `${host}/files/trade.xlsx` }],
    'annual exports 2020',
    { structuredIntent: true },
  );
  expect(result).toEqual([]);
  expect(parser.parseBuffer).not.toHaveBeenCalled();
});

it('marks a complex workbook unresolved when AI returns no validated annual series', async () => {
  const { service, parser, fetchBytes } = setup(1);
  parser.parseBuffer.mockResolvedValue({
    storageType: 'structured',
    structuredData: Array.from({ length: 700 }, (_, year) => ({
      year: 1980 + year,
      value: year,
    })),
    textContent: 'raw workbook rows',
    recordCount: 700,
    metadata: {
      format: 'xlsx',
      sheets: [{ name: 'Readme' }, { name: 'Table 1' }],
    },
  });
  fetchBytes.mockResolvedValue(
    page(
      'workbook',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ),
  );
  const result = await service.discover(
    [{ sourceUrl: `${host}/files/trade.xlsx` }],
    'annual exports 1980-2025',
    { structuredIntent: true, context: { periods: ['1980', '2025'] } },
  );
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    storageType: 'knowledge',
    recordCount: 0,
    metadata: { extractionStatus: 'extraction_unresolved' },
  });
  expect(result[0].structuredData).toBeUndefined();
});

it('limits streaming response bytes even without a content-length header', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const parser = { parseBuffer: jest.fn() };
  const service = new SiteDataDiscoveryService(
    parser as unknown as DocumentParserService,
    new ConfigService({ SITE_DISCOVERY_MAX_BYTES: 256_000 }),
  );
  mockPinnedRequest(service, () => ({
    status: 200,
    ...page(Buffer.alloc(256_001), 'application/json'),
  }));
  expect(
    await service.discover(
      [{ sourceUrl: `${host}/api/data` }],
      'external debt2020',
    ),
  ).toEqual([]);
  expect(parser.parseBuffer).not.toHaveBeenCalled();
});

it('shares file downloads across directories and preserves the caller time limit', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const { service, parser } = setup();
  const requestMock = mockPinnedRequest(service, (url) =>
    url.pathname.endsWith('.csv')
      ? { status: 200, ...page('year,value\n2020,1', 'text/csv') }
      : {
          status: 200,
          ...page('<a href="/annual.csv">Annual data</a>', 'text/html'),
        },
  );
  await service.discover(
    ['a', 'b'].map((dir) => ({ sourceUrl: `${host}/${dir}` })),
    'annual data 2020',
    { structuredIntent: true },
  );
  expect(
    requestMock.mock.calls.filter(([url]) => url.pathname.endsWith('.csv')),
  ).toHaveLength(1);
  expect(parser.parseBuffer).toHaveBeenCalledTimes(1);
  const downloadCall = requestMock.mock.calls.find(([url]) =>
    url.pathname.endsWith('.csv'),
  );
  expect(downloadCall?.[3]).toBeGreaterThan(119_000);
  expect(downloadCall?.[3]).toBeLessThanOrEqual(120_000);
  requestMock.mockClear();
  await service.discover(
    [{ sourceUrl: `${host}/other.csv` }],
    'annual data 2020',
    { structuredIntent: true, deadline: Date.now() + 3000 },
  );
  expect(requestMock.mock.calls[0][3]).toBeLessThanOrEqual(3000);
});

it('finishes a response body slower than seven seconds using default download settings', async () => {
  jest.useFakeTimers();
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const { service, parser } = setup();
  mockPinnedRequest(service, (_url, _headers, timeoutMs) => {
    return new Promise((resolve) => {
      setTimeout(
        () =>
          resolve({ status: 200, ...page('year,value\n2020,1', 'text/csv') }),
        Math.min(timeoutMs, 8000),
      );
    });
  });
  const pending = service.discover(
    [{ sourceUrl: `${host}/slow.csv` }],
    'annual data 2020',
    { structuredIntent: true },
  );
  await jest.advanceTimersByTimeAsync(8001);
  expect(await pending).toHaveLength(1);
  expect(parser.parseBuffer).toHaveBeenCalledTimes(1);
});

it('tries other observed candidates if the model-selected file fails', async () => {
  const { parser } = setup();
  const adaptive = {
    configured: true,
    fromBuffer: jest.fn().mockResolvedValue(undefined),
    analyze: jest.fn(async ({ links }) => ({ links: [links[0]] })),
  };
  const service = new SiteDataDiscoveryService(
    parser as never,
    new ConfigService(),
    adaptive as never,
  );
  const fetchBytes = jest
    .spyOn(service as any, 'fetchBytes')
    .mockImplementation(async (url: string) => {
      if (url === `${host}/index.html`)
        return {
          buffer: Buffer.from(
            '<a href="/first.csv">Annual data</a><a href="/second.csv">Annual data</a>',
          ),
          headers: new Headers({ 'content-type': 'text/html' }),
        };
      if (url.endsWith('first.csv')) return undefined;
      return {
        buffer: Buffer.from('year,value\n2020,1'),
        headers: new Headers({ 'content-type': 'text/csv' }),
      };
    });
  const rows = await service.discover(
    [{ sourceUrl: `${host}/index.html` }],
    'annual data 2020',
    { structuredIntent: true },
  );
  expect(rows.map((row) => row.sourceUrl)).toEqual([`${host}/second.csv`]);
  expect(fetchBytes.mock.calls.map(([url]) => url)).toContain(
    `${host}/first.csv`,
  );
});

it.each(['1960–present', '1960-2025', '1960年至今'])(
  'ranks the matching %s history above a shorter series',
  async (range) => {
    const { service, fetchBytes } = setup(1);
    fetchBytes.mockImplementation((url) =>
      Promise.resolve(
        url.endsWith('.csv')
          ? page('Year,Value\n2025,12', 'text/csv')
          : page(
              `<a href="/recent.csv">Solar generation, 1999-present</a><a href="/history.csv">Solar generation, ${range}</a>`,
              'text/html',
            ),
      ),
    );
    const files = await service.discover(
      [{ sourceUrl: `${host}/` }],
      'solar generation annual data 1980-2025',
      {
        context: {
          periods: Array.from({ length: 46 }, (_, i) => String(1980 + i)),
        },
      },
    );
    expect(files[0].sourceUrl).toBe(`${host}/history.csv`);
  },
);

it.each([
  { complete: true, dimensions: [] },
  { complete: false, dimensions: [] },
  { complete: true, dimensions: ['Country'] },
  { complete: false, dimensions: ['Country'] },
])(
  'uses annual gaps for download fallback with complete=$complete and dimensions=$dimensions',
  async ({ complete, dimensions }) => {
    const adaptive = {
      configured: true,
      fromBuffer: jest.fn().mockResolvedValue(undefined),
      analyze: jest.fn(({ links }: { links: Array<{ url: string }> }) =>
        Promise.resolve({
          links: links.filter((link) => link.url.endsWith('/selected.csv')),
        }),
      ),
    };
    const service = new SiteDataDiscoveryService(
      new DocumentParserService({} as never),
      new ConfigService(),
      adaptive as never,
    );
    const fetchBytes = jest
      .spyOn(
        service as unknown as {
          fetchBytes(url: string): Promise<ReturnType<typeof page>>;
        },
        'fetchBytes',
      )
      .mockImplementation((url) =>
        Promise.resolve(
          url.endsWith('.csv')
            ? page(
                `entity,indicator,year,value\nChina,Solar generation,2021,22\n${complete || url.endsWith('/history.csv') ? 'China,Solar generation,2020,21' : ''}`,
                'text/csv',
              )
            : page(
                '<a href="/selected.csv">Solar generation</a><a href="/history.csv">Solar generation 1990-present</a>',
                'text/html',
              ),
        ),
      );
    const files = await service.discover(
      [{ sourceUrl: `${host}/` }],
      'China annual solar generation 2020-2021',
      {
        context: {
          entityCodes: [{ code: 'CHN', name: 'China' }],
          metricCodes: [{ code: 'solar', label: 'Solar generation' }],
          periods: ['2020', '2021'],
          dimensions,
        },
      },
    );
    expect(files.map(({ sourceUrl }) => sourceUrl)).toEqual(
      complete
        ? [`${host}/selected.csv`]
        : [`${host}/selected.csv`, `${host}/history.csv`],
    );
    expect(fetchBytes).toHaveBeenCalledTimes(complete ? 2 : 3);
  },
);

it('combines multiple selected files across years and ignores translated search phrases when checking completeness', async () => {
  const adaptive = {
    configured: true,
    fromBuffer: jest.fn().mockResolvedValue(undefined),
    analyze: jest.fn(({ links }: { links: Array<{ url: string }> }) =>
      Promise.resolve({
        links: links.filter((link) => !link.url.endsWith('/extra.csv')),
      }),
    ),
  };
  const service = new SiteDataDiscoveryService(
    new DocumentParserService({} as never),
    new ConfigService(),
    adaptive as never,
  );
  const fetchBytes = jest
    .spyOn(
      service as unknown as {
        fetchBytes(url: string): Promise<ReturnType<typeof page>>;
      },
      'fetchBytes',
    )
    .mockImplementation((url) =>
      Promise.resolve(
        url.endsWith('.csv')
          ? page(
              `entity,indicator,year,value\nChina,Solar generation,${url.includes('early') ? 2020 : 2021},22`,
              'text/csv',
            )
          : page(
              '<a href="/early.csv">First</a><a href="/late.csv">Second</a><a href="/extra.csv">Extra</a>',
              'text/html',
            ),
      ),
    );
  await service.discover(
    [{ sourceUrl: `${host}/` }],
    '中国太阳能发电量年度数据 2020-2021',
    {
      context: {
        entityCodes: [{ code: 'CHN', name: 'China' }],
        periods: ['2020', '2021'],
        metricCodes: [
          '太阳能发电量',
          'Solar generation',
          'renewable energy',
        ].map((label, i) => ({ code: `requested_${i}`, label })),
        preferredIndicatorCodes: ['solar'],
        translations: [{ zh: '太阳能发电量', en: 'Solar generation' }],
        discovery: {
          metrics: ['renewable energy'],
          metricMappings: [{ code: 'solar', name: '太阳能发电量' }],
          entities: [],
          dataNeeds: [],
          websites: [],
        },
      },
    },
  );
  expect(fetchBytes.mock.calls.map(([url]) => url)).toEqual([
    `${host}/`,
    `${host}/early.csv`,
    `${host}/late.csv`,
  ]);
});

it('tries another observed file when the selected download parses but has no scoped observations', async () => {
  const parser = {
    parseBuffer: jest.fn((filename: string) =>
      Promise.resolve({
        storageType: 'structured' as const,
        recordCount: 1,
        textContent: filename,
        structuredData: [
          {
            entity: 'China',
            indicator:
              filename === 'first.csv' ? 'Unrelated' : 'Solar generation',
            year: 2020,
            value: 12,
          },
        ],
      }),
    ),
  };
  const adaptive = {
    configured: true,
    fromBuffer: jest.fn().mockResolvedValue(undefined),
    analyze: jest.fn(
      ({ links }: { links: Array<{ url: string; label: string }> }) =>
        Promise.resolve({ links: [links[0]] }),
    ),
  };
  const service = new SiteDataDiscoveryService(
    parser as unknown as DocumentParserService,
    new ConfigService(),
    adaptive as never,
  );
  const fetchBytes = jest
    .spyOn(
      service as unknown as {
        fetchBytes(url: string): Promise<ReturnType<typeof page>>;
      },
      'fetchBytes',
    )
    .mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('index.html')
          ? page(
              '<a href="/first.csv">Annual solar generation</a><a href="/second.csv">Annual solar generation</a>',
              'text/html',
            )
          : page('Year,Value\n2020,12', 'text/csv'),
      ),
    );
  const result = await service.discover(
    [{ sourceUrl: `${host}/index.html` }],
    'Solar generation 2020',
    {
      structuredIntent: true,
      context: {
        entityCodes: [{ code: 'CHN', name: 'China' }],
        metricCodes: [{ code: 'solar', label: 'Solar generation' }],
        periods: ['2020'],
      },
    },
  );
  expect(fetchBytes.mock.calls.map(([url]) => url)).toEqual([
    `${host}/index.html`,
    `${host}/first.csv`,
    `${host}/second.csv`,
  ]);
  expect(result.map(({ sourceUrl }) => sourceUrl)).toEqual([
    `${host}/first.csv`,
    `${host}/second.csv`,
  ]);
  expect(
    selectScopedRows(result[1].structuredData, {
      entities: ['China'],
      metrics: ['Solar generation'],
      periods: ['2020'],
      preferredIndicatorCodes: [],
    } as unknown as ResearchQueryPlan),
  ).toHaveLength(1);
});

it.each(['quarterly', 'monthly', 'point_in_time', 'unknown'])(
  'does not count a bare year with %s frequency as annual coverage',
  (frequency) => {
    const plan = {
      entities: ['China'],
      metrics: ['Solar generation'],
      periods: ['2020'],
      preferredIndicatorCodes: [],
    } as unknown as ResearchQueryPlan;
    const row = {
      entity: 'China',
      indicator: 'Solar generation',
      year: 2020,
      value: 12,
      frequency,
    };
    expect(selectScopedRows([row], plan)).toEqual([]);
    expect(
      checkStructuredCoverage(
        [{ storageType: 'structured', structuredData: [row] }],
        plan,
      ).complete,
    ).toBe(false);
  },
);

const liveWupTest = process.env.RUN_WUP_LIVE_DISCOVERY === '1' ? it : it.skip;
liveWupTest(
  'discovers and parses the official UN F02 workbook end to end',
  async () => {
    const realLookup =
      jest.requireActual<typeof import('node:dns/promises')>(
        'node:dns/promises',
      ).lookup;
    (lookup as jest.Mock).mockImplementation(realLookup);
    const parser = new DocumentParserService({} as never);
    const adaptive = {
      configured: true,
      fromBuffer: jest.fn().mockResolvedValue(undefined),
      analyze: jest.fn(
        async ({
          links,
        }: {
          links: Array<{ url: string; label: string; id: string }>;
        }) => ({
          links: links.filter(({ url }) =>
            url.includes(
              'WUP2025-F02-Degree-of-Urbanization_percPop_by_category',
            ),
          ),
          rows: [],
          diagnostic: {
            status: 'extracted',
            reason: 'test selector',
            attempts: 1,
            accepted: 0,
            rejected: 0,
            truncated: false,
          },
        }),
      ),
    };
    const service = new SiteDataDiscoveryService(
      parser,
      new ConfigService({
        SITE_DISCOVERY_MAX_PAGES: 8,
        SITE_DISCOVERY_MAX_BYTES: 8_000_000,
        SITE_DISCOVERY_MODEL_ENABLED: 'true',
      }),
      adaptive as never,
    );
    const sources = await service.discover(
      [{ sourceUrl: 'https://population.un.org/wup/downloads' }],
      '从联合国网站查找中国、美国、印度的城市化程度（Degree of Urbanization）数据1950-2020',
      { structuredIntent: true },
    );
    const f02 = sources.find((source) =>
      source.sourceUrl?.includes(
        'WUP2025-F02-Degree-of-Urbanization_percPop_by_category',
      ),
    );
    expect(f02?.storageType).toBe('structured');
    const rows = f02?.structuredData as Record<string, unknown>[];
    expect(rows).toHaveLength(852);
    for (const iso of ['CHN', 'USA', 'IND']) {
      const country = rows.filter((row) => row.entityCode === iso);
      expect(country).toHaveLength(284);
      for (const category of ['Rural', 'Towns', 'Cities', 'Cities and Towns']) {
        const series = country.filter((row) => row.category === category);
        expect(series).toHaveLength(71);
        expect(series.map((row) => row.year)).toEqual(
          Array.from({ length: 71 }, (_, index) => 1950 + index),
        );
      }
    }
    expect(adaptive.analyze).not.toHaveBeenCalled();
    expect(adaptive.fromBuffer).not.toHaveBeenCalled();
  },
  150_000,
);

it('lets the model promote an observed catalogue file beyond the download limit', async () => {
  const { parser } = setup();
  const adaptive = {
    configured: true,
    fromBuffer: jest.fn().mockResolvedValue(undefined),
    analyze: jest.fn(async ({ links }) => ({
      links: [links[7], { url: 'https://other.org/forged.csv' }],
    })),
  };
  const service = new SiteDataDiscoveryService(
    parser as never,
    new ConfigService(),
    adaptive as never,
  );
  const fetchBytes = jest
    .spyOn(service as any, 'fetchBytes')
    .mockImplementation(async (url: any) => {
      if (url === `${host}/`)
        return page(
          Array.from(
            { length: 8 },
            (_, i) => `<a href="/file${i}.csv">Download</a>`,
          ).join(''),
          'text/html',
        );
      return page('year,value\n2020,12', 'text/csv');
    });
  await service.discover([{ sourceUrl: `${host}/` }], 'annual data 2020', {
    structuredIntent: true,
  });
  expect(adaptive.analyze).toHaveBeenCalledTimes(1);
  const urls = fetchBytes.mock.calls.map(([url]) => url);
  expect(urls[1]).toBe(`${host}/file7.csv`);
  expect(urls).not.toContain('https://other.org/forged.csv');
});
