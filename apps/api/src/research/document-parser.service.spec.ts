import { DocumentParserService } from './document-parser.service';
import type { PdfTextExtractor } from './pdf-text.extractor';
import { validateDatasetFile } from '../modules/dataset/dataset-file-preview';
import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
import { AnalysisSessionService } from '../modules/analysis/analysis-session.service';
import { WorldBankDataService } from './world-bank-data.service';
import type { SourceEntity } from './research.types';
import { OfficialResearchCoverage } from '../modules/search/official-research-coverage';
import {
  buildResearchQueryPlan,
  buildResearchQueryPlanLite,
} from '../modules/search/research-query-plan';
import { selectScopedRows } from './structured-coverage';
import { textMatchesRequestedData } from '../modules/ai-query/retrieval-relevance';
import { normalizeFilters } from '../modules/search/search-normalization';
import { planChinaRegionalSeries } from '../modules/search/china-regional-series-plan';
import {
  needsStructuredDiscovery,
  SiteDataDiscoveryService,
} from './site-data-discovery.service';
import { runResearchRetrievalGraph } from '../modules/search/research-retrieval-graph';
import { SearchOrchestratorService } from '../modules/search/search-orchestrator.service';
import { ConfigService } from '@nestjs/config';
import { AnnualResearchService } from './annual-research.service';
import { ChinaYearbookDataService } from './china-yearbook-data.service';
import {
  annualRow,
  assessAnnualCoverage,
  describeAnnualRelationship,
  readAnnualTableRows,
} from './annual-observations';
import { inferAnnualRequirements } from './annual-requirements';
import { withEntityGroupScope } from '../modules/semantic/entity-group-resolution';
import type { SemanticResolution } from '../modules/semantic/semantic.types';

jest.mock('../infrastructure/milvus/milvus.service', () => ({
  MilvusService: class MilvusService {},
}));

const resolvedLookup: SemanticResolution = {
  metrics: [],
  entities: [],
  concepts: [],
  dimensions: [],
  time: { type: 'UNKNOWN' },
  intent: 'metric_query',
  confidence: 1,
};

it.each([
  ['查找联合国主要国家1960一2025年GDP与总人口的变化关系', ['CHN', 'FRA', 'RUS', 'GBR', 'USA']],
  ['Compare total population and GDP of G7 countries, 2000 to 2025', ['CAN', 'FRA', 'DEU', 'ITA', 'JPN', 'GBR', 'USA']],
])('expands %s to a documented annual scope', (query, codes) => {
  const resolution = withEntityGroupScope(query, {
    ...resolvedLookup,
    discovery: { entities: ['墨西哥'], metrics: [], dataNeeds: [], websites: [] },
  });
  expect(resolution.entityGroups?.[0]).toMatchObject({
    name: expect.any(String),
    members: resolution.discovery?.entities,
    sourceUrl: expect.stringMatching(/^https:\/\//),
  });
  expect(resolution.discovery?.entities).not.toContain('墨西哥');
  const scope = inferAnnualRequirements(query, undefined, resolution);
  expect(scope?.entities.map(({ code }) => code)).toEqual(codes);
  expect(scope?.years.at(-1)).toBe(2025);
  expect(scope?.metrics).toEqual(['gdp_current_usd', 'population_total']);
  expect(scope?.sources).toEqual(['https://data.worldbank.org']);
});

it.each([
  '使用联合国主要国家2024年人口总量数据',
  'G7国家2024年人口总量（仅用联合国数据）',
  'G7国家2024年GDP（不含美国）',
  'G7中的英国和法国2024年GDP',
  '2024年联合国成员国GDP前十名',
  '主要国家2024年GDP与人口总量',
  '1960年当时的安理会常任理事国GDP',
])('preserves qualifiers or unresolved membership in %s', (query) => {
  const resolution = {
    ...resolvedLookup,
    discovery: { entities: ['美国'], metrics: [], dataNeeds: [], websites: [] },
  };
  expect(inferAnnualRequirements(query, undefined, resolution)).toBeUndefined();
});

it.each([
  ['查找澳大利亚1960一2025年的GDP总量与人口总量数据的变化关系', 'AUS', 1960, 2025],
  ['Relationship between total population and GDP in Canada, 1980 to 2022', 'CAN', 1980, 2022],
] as const)('maps %s to both official series and every requested year', (query, country, start, end) => {
  const resolution = { ...resolvedLookup, intent: 'analysis' as const, time: { type: 'YEAR' as const, value: 2024 } };
  const scope = inferAnnualRequirements(query, undefined, resolution);
  expect(scope).toMatchObject({
    entities: [expect.objectContaining({ code: country })],
    metrics: ['gdp_current_usd', 'population_total'],
    sources: ['https://data.worldbank.org'],
  });
  expect(scope?.years).toEqual(Array.from({ length: end - start + 1 }, (_, index) => start + index));
  const plan = buildResearchQueryPlan({ originalQuery: query, optimizedQuery: query, filters: normalizeFilters(), resolution });
  expect(plan.periods).toEqual(scope?.years.map(String));
});

it('keeps explicit sources, currency, and causal questions out of the default annual route', () => {
  for (const query of [
    '使用澳大利亚统计局数据查询澳大利亚1960一2025年GDP总量与人口总量的变化关系',
    '用世界银行和 OECD 比较澳大利亚1960一2025年GDP总量与人口总量的变化关系',
    '澳大利亚1960一2025年GDP总量（澳元）与人口总量的变化关系',
    '澳大利亚1960一2025年人口总量如何影响 GDP 总量',
  ]) {
    expect(inferAnnualRequirements(query, undefined, resolvedLookup)).toBeUndefined();
  }
});

it('describes a relationship using shared verified years without bridging a missing year for growth', () => {
  const scope = inferAnnualRequirements('从世界银行查澳大利亚2018—2024年GDP与总人口的变化关系')!;
  const entity = scope.entities[0];
  const source = 'https://api.worldbank.org/v2';
  const rows = [2018, 2019, 2020, 2022, 2023].flatMap((year, index) => [
    annualRow('gdp_current_usd', entity, year, (index + 1) ** 2, '美元', source)!,
    annualRow('population_total', entity, year, (index + 1) ** 2 * 3, '人', source)!,
  ]);
  const [relationship] = describeAnnualRelationship(scope, assessAnnualCoverage(scope, rows).observations);
  expect(relationship).toContain('5 个共同核验年份');
  expect(relationship).toContain('1.000（3 对）');
});

it.each([false, true])(
  'waits for local retrieval to finish before deciding whether to schedule external search (complete=%s)',
  async (complete) => {
    const result = { sources: [], stages: [], answer: '', localCoverageComplete: complete };
    let finishLocal!: () => void;
    const localPending = new Promise<void>((resolve) => {
      finishLocal = resolve;
    });
    let coverageReported!: () => void;
    const coveragePending = new Promise<void>((resolve) => {
      coverageReported = resolve;
    });
    const gaps = complete ? [] : ['贵州发电量'];
    const searchLocal = jest.fn(
      async (
        _user: string,
        _query: string,
        _filters: unknown,
        options: {
          onLocalCoverageChecked: (complete: boolean, gaps: string[]) => void;
        },
      ) => {
        options.onLocalCoverageChecked(complete, gaps);
        coverageReported();
        await localPending;
        return result;
      },
    );
    const searchExternal = jest.fn().mockResolvedValue(result);
    const planSources = jest.fn().mockResolvedValue({});
    const summarize = jest.fn();
    const service = new SearchOrchestratorService(
      { search: searchLocal } as never,
      {
        search: searchExternal,
        getStatus: jest.fn().mockReturnValue({ aiSearch: false }),
      } as never,
      {
        prepareQueryIntent: async () => ({}),
        prepareQuerySources: planSources,
        summarizeBranchAnswers: summarize,
      } as never,
      { createRun: async () => 'run', completeRun: jest.fn() } as never,
      {} as never, {} as never, {} as never, {} as never,
      new ConfigService({ RESEARCH_ANNUAL_ENABLED: 'false' }),
      { assertCanSearch: jest.fn(), consumeLlmUsagePoints: jest.fn() } as never,
      { reportReady: jest.fn() } as never,
      { get: async () => null, set: jest.fn() } as never,
      { measure: async (operation: () => Promise<unknown>) => ({ result: await operation(), usage: [] }) } as never,
      { run: (_model: unknown, operation: () => Promise<unknown>) => operation() } as never,
    );
    const pending = service.search('owner', '查找贵州发电量');
    try {
      await Promise.race([coveragePending, pending]);
      expect(searchLocal).toHaveBeenCalledTimes(1);
      expect(planSources).not.toHaveBeenCalled();
      expect(searchExternal).not.toHaveBeenCalled();
    } finally {
      finishLocal();
      await pending;
    }
    expect(planSources).toHaveBeenCalledTimes(complete ? 0 : 1);
    if (!complete) {
      expect(planSources).toHaveBeenCalledWith(
        '查找贵州发电量',
        expect.any(Object),
        expect.any(Object),
        gaps,
      );
    }
    expect(searchExternal).toHaveBeenCalledTimes(complete ? 0 : 1);
    expect(summarize).not.toHaveBeenCalled();
  },
);

it('keeps an explicit year when semantic planning supplies a different period', () => {
  const plan = buildResearchQueryPlan({
    originalQuery: '贵州2022年发电量',
    optimizedQuery: '贵州2021至2025年发电量',
    filters: normalizeFilters(),
    resolution: {
      ...resolvedLookup,
      time: { type: 'RANGE', start: '2021', end: '2025' },
    },
  });
  expect(plan.periods).toEqual(['2022']);
});

it('drops other places, periods and similar indicators from a downloaded table', () => {
  const plan = buildResearchQueryPlanLite('贵州2022年发电量', {
    indicators: ['发电量'],
  });
  const match = { 地区: '贵州省', 年份: 2022, '发电量（亿千瓦时）': 380 };
  expect(
    selectScopedRows(
      [
        { ...match, '用电量（亿千瓦时）': 410 },
        { ...match, 地区: '云南省' },
        { ...match, 城市: '贵阳' },
        { ...match, 年份: 2021 },
        { 地区: '贵州省', 年份: 2022, 指标: '用电量', 数值: 400 },
        {
          地区: '贵州省',
          指标: '发电量',
          '2021': 371,
          '2022': 380,
          '2023': '-',
        },
      ],
      plan,
    ),
  ).toEqual([
    { ...match, __originalField: '发电量（亿千瓦时）' },
    {
      地区: '贵州省',
      indicator: '发电量',
      year: '2022',
      value: 380,
      __originalField: '2022',
    },
  ]);
});

it('requires numerical evidence for the requested region, year and GDP measure', () => {
  const plan = buildResearchQueryPlanLite('杭州2024年GDP', {
    indicators: ['GDP', '地区生产总值'],
  });
  expect(
    textMatchesRequestedData('杭州市2024年地区生产总值为21860亿元。', plan),
  ).toBe(true);
  for (const content of [
    '杭州市2024年GDP数据目录。',
    '杭州市2023年地区生产总值为20059亿元。',
    '杭州市2024年人均GDP为17万元。',
    '杭州市2024年GDP增长率为5%。',
    '杭州市2024年统计目录。宁波市2024年GDP为18000亿元。',
  ])
    expect(textMatchesRequestedData(content, plan)).toBe(false);
});

function fetchUrl(input: Parameters<typeof fetch>[0]) {
  return new URL(input instanceof Request ? input.url : input);
}

it('takes exact country and year observations from the official workbook when the API is blocked', async () => {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([
      ['Data Source', 'World Development Indicators'],
      [
        'Country Name',
        'Country Code',
        'Indicator Name',
        'Indicator Code',
        '2019',
        '2020',
        '2021',
      ],
      ['Brazil', 'BRA', 'Population, total', 'SP.POP.TOTL', 210, 211, 212],
      ['Vietnam', 'VNM', 'Population, total', 'SP.POP.TOTL', 95, 96, 97],
      ['Brazil', 'BRA', 'Population growth', 'SP.POP.GROW', 1, 2, 3],
    ]),
    'Data',
  );
  const excel = XLSX.write(workbook, {
    type: 'buffer',
    bookType: 'biff8',
  }) as Buffer;
  const mockFetch = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected extra World Bank request'))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response(new Uint8Array(excel)));
  try {
    const bank = new WorldBankDataService();
    const plan = {
      countries: ['BRA'],
      regions: [],
      entities: [],
      indicators: ['SP.POP.TOTL'],
      timeRanges: ['2020', '2021'],
      sources: ['World Bank'],
      confidence: 1,
      intent: 'lookup' as const,
      explanation: '',
    };
    const [result] = await bank.fetch(plan, '');
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const [api, download] = mockFetch.mock.calls.map(([url]) => fetchUrl(url));
    expect(api.pathname).toBe('/v2/country/BRA/indicator/SP.POP.TOTL');
    expect(api.searchParams.get('date')).toBe('2020:2021');
    expect(download.href).toBe(
      'https://api.worldbank.org/v2/en/indicator/SP.POP.TOTL?downloadformat=excel',
    );
    expect(result.sourceUrl).toBe(download.href);
    expect(
      result.structuredData.map(({ countryCode, year, value, sourceUrl }) => [
        countryCode,
        year,
        value,
        sourceUrl,
      ]),
    ).toEqual([
      ['BRA', 2020, 211, result.sourceUrl],
      ['BRA', 2021, 212, result.sourceUrl],
    ]);
  } finally {
    mockFetch.mockRestore();
  }
});

it('keeps the original field and unit when official data has one year per column', () => {
  const scope = inferAnnualRequirements('杭州 2023—2025年年末常住人口')!;
  const rows = readAnnualTableRows(
    scope,
    [
      {
        地区: '杭州',
        指标: '年末常住人口',
        单位: '万人',
        '2023年': '1,250',
        '2024年': '-',
        '2025年': 1265,
      },
    ],
    'https://www.stats.gov.cn/table.xlsx',
  );
  expect(rows).toEqual([
    expect.objectContaining({
      year: 2023,
      value: 12500000,
      citation: { rowIndex: 0, field: '2023年' },
    }),
    expect.objectContaining({
      year: 2025,
      value: 12650000,
      citation: { rowIndex: 0, field: '2025年' },
    }),
  ]);
});

it('follows a yearbook download and reads trade totals from the destination and origin columns', async () => {
  const scope = inferAnnualRequirements(
    '上海、北京、杭州2013年货物进出口总额',
  )!;
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([
      ['11-9 分地区货物进出口总额(2013年)'],
      ['单位：万美元'],
      ['地 区', '按经营单位所在地分', '', '', '按境内目的地和货源地分'],
      ['', '进出口', '出 口', '进 口', '进出口', '出 口', '进 口'],
      ['北 京', 900, 300, 600, 200, 100, 100],
      ['上 海', 800, 400, 400, 400, 200, 200],
      ['杭 州', 100, 50, 50, 100, 50, 50],
    ]),
    'Sheet1',
  );
  const body = XLSX.write(workbook, {
    type: 'buffer',
    bookType: 'biff8',
  }) as Buffer;
  const mockFetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      new Response(
        "<a href='zk/html/Z1109C.HTM'>11-9 分地区货物进出口总额(2013年)</a>",
      ),
    )
    .mockResolvedValueOnce(new Response("<a href='Z1109C.xls '>下载</a>"))
    .mockResolvedValueOnce(new Response(new Uint8Array(body)));
  try {
    const service = new ChinaYearbookDataService({} as never);
    const result = await service.inspect(
      scope,
      2013,
      Date.now() + 10_000,
      false,
      true,
    );
    expect(
      result.observations.map(({ entity, value, unit }) => [
        entity,
        value,
        unit,
      ]),
    ).toEqual([
      ['北京', 2000000, '美元'],
      ['上海', 4000000, '美元'],
    ]);
    expect(result.observations[0].sourceUrl).toContain('Z1109C.xls');
    expect(result.actions).toHaveLength(4);
  } finally {
    mockFetch.mockRestore();
  }
});

it.each([
  '世界银行的越南和巴西 2019至2021 年 GDP、人均国内生产总值、总人口',
  'Use World Bank for total population, GDP and GDP per capita in Brazil and Vietnam from 2019 to 2021',
])(
  'retains countries, years and distinct metric definitions for %s',
  (query) => {
    const scope = inferAnnualRequirements(query);
    expect(scope?.entities.map((item) => item.code)).toEqual(
      expect.arrayContaining(['VNM', 'BRA']),
    );
    expect(scope?.years).toEqual([2019, 2020, 2021]);
    expect(scope?.metrics).toEqual([
      'gdp_per_capita',
      'gdp_current_usd',
      'population_total',
    ]);
  },
);

it('combines semantic metric and place with a source and year filter', () => {
  expect(
    inferAnnualRequirements(
      '我想要这个数据',
      {
        sources: ['世界银行'],
        timeRanges: ['2019年到2021年'],
      },
      {
        ...resolvedLookup,
        discovery: {
          metrics: ['人口总数'],
          entities: ['南非'],
          websites: [],
          dataNeeds: [],
        },
      },
    ),
  ).toMatchObject({
    metrics: ['population_total'],
    entities: [{ code: 'ZAF', kind: 'country' }],
    years: [2019, 2020, 2021],
    sources: ['https://data.worldbank.org'],
    sourcePolicy: 'only',
  });
});

it('leaves the whole question to general research when another metric has no annual adapter', () => {
  expect(
    inferAnnualRequirements('广东2023到2025年地区生产总值和用电量', undefined, {
      ...resolvedLookup,
      discovery: {
        metrics: ['地区生产总值', '用电量'],
        entities: ['广东省'],
        websites: [],
        dataNeeds: [],
      },
    }),
  ).toBeUndefined();
  expect(
    inferAnnualRequirements('仅使用 IMF 查询越南 2022 年 GDP'),
  ).toBeUndefined();
  expect(
    inferAnnualRequirements('世界银行 巴西 2022 年的不变价 GDP'),
  ).toBeUndefined();
  expect(inferAnnualRequirements('杭州2024年人均GDP')).toBeUndefined();
  expect(
    inferAnnualRequirements('世界银行 巴西 2020 年 GDP', {
      timeRanges: ['2021'],
    }),
  ).toBeUndefined();
});

it('reads a different regional metric from explicitly labelled table columns', () => {
  const scope = inferAnnualRequirements(
    '从国家统计局查杭州市和广东省 2021 年到 2023 年年底常住人口',
  )!;
  expect(scope.entities.map((item) => item.code)).toEqual(
    expect.arrayContaining(['杭州', '广东']),
  );
  expect(scope.metrics).toEqual(['regional_resident_population']);
  expect(
    readAnnualTableRows(
      scope,
      [
        { 地区: '杭州市', 年份: '2021年', '年底常住人口（万人）': '1,234.5' },
        { 地区: '广东省', 年份: 2022, '年末户籍人口（万人）': 8900 },
        { 地区: '广东省', 年份: 2023, 年末常住人口: 8900 },
      ],
      'https://www.stats.gov.cn/table.xlsx',
    ),
  ).toEqual([
    expect.objectContaining({
      entityCode: '杭州',
      year: 2021,
      value: 12345000,
      unit: '人',
    }),
  ]);
});

it('queries multiple World Bank series independently and retains negative growth', async () => {
  const scope = inferAnnualRequirements(
    '世界银行 巴西 2019至2021年 GDP增速和总人口',
  )!;
  const fetchBank = jest.fn(async (plan) => {
    const code = plan.indicators[0];
    const growth = code === 'NY.GDP.MKTP.KD.ZG';
    return [
      {
        sourceUrl: 'https://api.worldbank.org/v2/country/BRA/indicator/' + code,
        structuredData: [
          {
            countryCode: 'BRA',
            indicatorCode: code,
            year: 2020,
            unit: growth ? '%' : '人',
            value: growth ? -3.3 : 210000000,
          },
        ],
      },
    ];
  });
  const service = new AnnualResearchService(
    { findCachedStructuredSources: async () => [] } as never,
    { fetch: fetchBank } as never,
    {} as never,
    new ConfigService(),
    {} as never,
    {} as never,
  );
  const result = await service.retrieve('owner', scope);
  expect(fetchBank.mock.calls.map(([plan]) => plan.indicators)).toEqual([
    ['NY.GDP.MKTP.KD.ZG'],
    ['SP.POP.TOTL'],
  ]);
  expect(result.coverage).toMatchObject({
    status: 'partial',
    verified: 2,
    expected: 6,
  });
  expect(result.observations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        indicatorCode: 'gdp_real_growth',
        value: -3.3,
        unit: '%',
      }),
    ]),
  );
  const bankActions = result.trace.rounds.flatMap((round) =>
    (round.actions ?? []).filter((action) => action.kind === 'api'),
  );
  expect(bankActions).toHaveLength(2);
  expect(bankActions.map(({ target }) => target)).toEqual(
    expect.arrayContaining([
      expect.stringContaining('/BRA/indicator/NY.GDP.MKTP.KD.ZG'),
      expect.stringContaining('/BRA/indicator/SP.POP.TOTL'),
    ]),
  );
});

it('searches the planned local statistics site and verifies the downloaded regional rows', async () => {
  const scope = inferAnnualRequirements('查杭州2021到2023年年末常住人口')!;
  const site = 'https://tjj.hangzhou.gov.cn';
  const sourceUrl = site + '/public/table.xlsx';
  const searchSources = jest.fn().mockResolvedValue({
    results: [{ results: [{ url: sourceUrl }] }],
    attempted: 1,
    succeeded: 1,
    failed: 0,
    skipped: 0,
  });
  const discoverSources = jest.fn().mockResolvedValue({
    results: [],
    attempted: 1,
    succeeded: 1,
    failed: 0,
    skipped: 0,
  });
  const discover = jest.fn().mockResolvedValue([
    {
      sourceUrl,
      structuredData: [
        { 地区: '杭州市', 年份: 2021, '年末常住人口（万人）': 1220 },
        { 地区: '杭州市', 年份: 2023, '年末常住人口（万人）': 1250 },
      ],
    },
  ]);
  const service = new AnnualResearchService(
    { findCachedStructuredSources: async () => [] } as never,
    {} as never,
    {} as never,
    new ConfigService(),
    { discover } as never,
    { searchSources, discoverSources, configured: true } as never,
  );
  const result = await service.retrieve('owner', scope, async () => ({
    status: 'ready',
    allowDiscovery: false,
    intentSummary: '',
    dataNeeds: [],
    sources: [{ websiteUrl: site, reason: '', query: '杭州统计年鉴' }],
  }));
  expect(searchSources).toHaveBeenCalledWith(
    expect.stringContaining('杭州 2021—2023 年末常住人口'),
    expect.arrayContaining([expect.objectContaining({ websiteUrl: site })]),
  );
  expect(discoverSources).toHaveBeenCalledWith(
    expect.stringContaining('杭州'),
    expect.arrayContaining([site]),
    'exa',
  );
  expect(discover).toHaveBeenCalledWith(
    [{ sourceUrl }],
    expect.any(String),
    expect.any(Object),
  );
  expect(result.coverage).toMatchObject({
    status: 'partial',
    verified: 2,
    expected: 3,
  });
  expect(result.coverage.cells.find((cell) => cell.year === 2022)?.status).toBe(
    'missing',
  );
  expect(result.trace.rounds.flatMap((round) => round.actions)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'download', target: sourceUrl }),
    ]),
  );
});

it('keeps an exact missing year when the World Bank is missing one observation', async () => {
  const scope = inferAnnualRequirements('查找世界银行中国外债总量2015—2025年')!;
  const sourceUrl =
    'https://api.worldbank.org/v2/country/CHN/indicator/DT.DOD.DECT.CD';
  const cached = annualRow(
    'external_debt_stocks_usd',
    scope.entities[0],
    2024,
    9,
    '美元',
    sourceUrl,
  )!;
  const fetch = jest.fn().mockResolvedValue([
    {
      sourceUrl,
      structuredData: scope.years
        .filter((year) => year !== 2022)
        .map((year) => ({
          countryCode: 'CHN',
          year,
          value: 10,
          unit: '美元',
          indicatorCode: 'DT.DOD.DECT.CD',
        })),
    },
  ]);
  const service = new AnnualResearchService(
    {
      findCachedStructuredSources: async () => [
        {
          structuredData: [cached],
          metadata: { annualSnapshot: true, dataOwner: 'owner' },
        },
      ],
    } as never,
    { fetch } as never,
    {} as never,
    new ConfigService(),
    {} as never,
    {} as never,
  );
  const result = await service.retrieve('owner', scope);
  expect(fetch).toHaveBeenCalledWith(
    expect.objectContaining({
      timeRanges: scope.years.filter((year) => year !== 2024).map(String),
    }),
    '',
  );
  expect(result.coverage).toMatchObject({
    status: 'partial',
    expected: 11,
    verified: 10,
  });
  expect(
    result.coverage.cells.filter((cell) => cell.status !== 'verified'),
  ).toEqual([
    expect.objectContaining({ entity: '中国', year: 2022, status: 'missing' }),
  ]);
  expect(result.trace.rounds.at(-1)?.gaps).toEqual([
    expect.stringContaining('2022'),
  ]);
});

it('derives only same-year, same-currency ratios while retaining original units and conflicts', () => {
  const scope = inferAnnualRequirements(
    '仅使用国家统计局查询北京和上海2024—2025年GDP、进出口贸易值及其比值',
  )!;
  const entity = scope.entities[0];
  const url = 'https://www.stats.gov.cn/sj/ndsj/2025/html/C03-09.jpg';
  const gdp = annualRow(
    'regional_gdp_current_cny',
    entity,
    2024,
    10,
    '亿元',
    url,
  )!;
  const trade = annualRow(
    'regional_goods_trade_total',
    entity,
    2024,
    5,
    '亿元',
    url,
  )!;
  const otherYear = annualRow(
    'regional_goods_trade_total',
    entity,
    2025,
    5,
    '亿美元',
    url,
  )!;
  const { coverage, observations } = assessAnnualCoverage(scope, [
    gdp,
    trade,
    otherYear,
  ]);
  expect(coverage).toMatchObject({
    status: 'partial',
    expected: 12,
    verified: 4,
  });
  expect(
    observations.find(
      (row) => row.indicatorCode === 'regional_goods_trade_to_gdp',
    ),
  ).toMatchObject({ value: 50, originalUnit: '%', inputs: [trade, gdp] });
  expect(
    assessAnnualCoverage(scope, [
      gdp,
      trade,
      { ...gdp, value: gdp.value + 1 },
    ]).coverage.cells.some((cell) => cell.status === 'conflict'),
  ).toBe(true);
  expect(
    assessAnnualCoverage(scope, [
      { ...gdp, sourceUrl: 'https://tjj.sh.gov.cn/table' },
    ]).coverage.verified,
  ).toBe(0);
});

it('finds the original yearbook image and leaves OCR results pending review', async () => {
  const scope = inferAnnualRequirements(
    '上海、北京2024年地区生产总值、货物进出口总额',
  )!;
  const fetcher = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      new Response("<a href='html/C03-09.jpg'>3-9 地区生产总值(2024年)</a>"),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array([255, 216, 255]), {
        headers: { 'content-type': 'image/jpeg' },
      }),
    );
  try {
    const service = new ChinaYearbookDataService({
      recognizeTableImage: async () => '上海 53759.53',
    } as never);
    const found = await service.inspect(scope, 2024, Date.now() + 30000, true);
    expect(found.candidates[0]).toMatchObject({
      year: 2024,
      edition: 2025,
      excerpt: '上海 53759.53',
    });
    const { coverage } = assessAnnualCoverage(
      scope,
      [],
      [
        {
          metric: 'regional_gdp_current_cny',
          year: 2024,
          sourceUrl: found.candidates[0].sourceUrl,
        },
      ],
    );
    expect(coverage.verified).toBe(0);
    expect(
      coverage.cells.filter((cell) => cell.status === 'pending_review'),
    ).toHaveLength(2);
  } finally {
    fetcher.mockRestore();
  }
});

it('opens the yearbook frame before downloading the structured table', async () => {
  const root = 'https://statistics.example.org/yearbook/index.htm';
  const frame = 'https://statistics.example.org/yearbook/left.htm';
  const file = 'https://statistics.example.org/yearbook/gdp.csv';
  const pages: Record<string, [string, string]> = {
    [root]: ['<frameset><frame src="left.htm"></frameset>', 'text/html'],
    [frame]: ['<a href="gdp.csv">地区生产总值</a>', 'text/html'],
    [file]: ['地区,年份,地区生产总值\n上海,2024,53759.53', 'text/csv'],
  };
  const service = new SiteDataDiscoveryService(
    new DocumentParserService({} as PdfTextExtractor),
    new ConfigService(),
  );
  const fetchBytes = jest
    .spyOn(
      service as unknown as {
        fetchBytes: (
          url: string,
        ) => Promise<{ buffer: Buffer; headers: Headers } | undefined>;
      },
      'fetchBytes',
    )
    .mockImplementation((url) => {
      const page = pages[url];
      if (!page) return Promise.resolve(undefined);
      const [body, contentType] = page;
      return Promise.resolve({
        buffer: Buffer.from(body),
        headers: new Headers({ 'Content-Type': contentType }),
      });
    });
  const [table] = await service.discover(
    [{ sourceUrl: root }],
    '上海2024—2025年GDP',
  );
  expect(fetchBytes.mock.calls.map(([url]) => url)).toEqual([
    root,
    frame,
    file,
  ]);
  expect(table.sourceUrl).toBe(file);
  expect(table.structuredData).toEqual([
    { 地区: '上海', 年份: '2024', 地区生产总值: '53759.53' },
  ]);
});

it('continues through a different route when the first evaluation fails', async () => {
  const initialPlan = {
    status: 'ready' as const,
    intentSummary: '查找沪京 GDP 原始表',
    dataNeeds: ['2000—2025 年地区生产总值'],
    sources: [
      {
        websiteUrl: 'https://data.stats.gov.cn',
        query: '分省数据',
        reason: '查询数据库',
      },
    ],
    allowDiscovery: true,
    discoveryQueries: { zh: '中国统计年鉴 地区生产总值 原始表', en: '' },
  };
  const result = await runResearchRetrievalGraph({
    initialPlan,
    replan: async () => initialPlan,
    retrieve: async (plan) => ({
      results: [],
      attempted: 1,
      failed: plan.sources[0].websiteUrl ? 1 : 0,
      succeeded: plan.sources[0].websiteUrl ? 0 : 1,
      skipped: 0,
    }),
    evaluate: jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        sufficient: false,
        reason: '原表仅有图片',
        gaps: ['年度数值'],
        coveredNeeds: [],
        evidenceUrls: [],
      }),
  });
  expect(result.history).toHaveLength(2);
  expect(result.history[0].retrieval.failed).toBe(1);
  expect(result.history[1].sources[0].query).toContain('原始表');
  expect(result.evaluation.gaps).toEqual(['年度数值']);
});

describe('DocumentParserService upload formats', () => {
  it('uses model-selected arbitrary column names and rejects invented fields', async () => {
    const source: SourceEntity = { id: 'arbitrary', title: 'data.csv', origin: 'upload', storageType: 'structured', sourceUrl: null, mimeType: null, createdAt: '2026-12-14T00:00:00Z', excerpt: '', textContent: '', recordCount: 1, metadata: { format: 'csv' }, structuredData: [{ 地名: '甲城', 统计年度: '2020', '产出（万元）': '123' }] };
    const chat = { isReady: () => true, identifyUploadedTable: jest.fn().mockResolvedValue({ entityField: '地名', periodField: '统计年度', valueFields: ['产出（万元）'] }), summarizeAnalysis: async () => undefined, translateDisplayNames: async () => ({}) };
    const service = new AnalysisSessionService({ indicator: { findMany: async () => [] } } as never, {} as never, {} as never, chat as never, {} as never, new WorldBankDataService());
    const result = await service['prepare']('2020年产出', [source]);
    expect(result.observations).toEqual(expect.arrayContaining([expect.objectContaining({ entity: '甲城', period: '2020', value: 123, unit: '万元' })]));
    chat.identifyUploadedTable.mockResolvedValue({ entityField: '不存在', periodField: '统计年度', valueFields: ['产出（万元）'] });
    const invalid = await service['prepare']('2020年产出', [source]);
    expect(invalid.warnings.join(' ')).toContain('大模型表格识别未完成');
    expect(invalid.observations).toHaveLength(0);
  });
  it('preserves a statistical table title year, city and GDP unit and rejects a mismatched requested year', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('数据');
    sheet.addRow([]);
    sheet.addRow(['中国2020年县级市数据', '', '3-1 人口（人）', '3-2 地区生产总值（万元）']);
    sheet.addRow(['城 市', 'City', '年末户籍人口', '地区生产总值 Gross Regional Product']);
    sheet.addRow(['', '', 'Population', '']);
    sheet.addRow(['河北省', 'Hebei']);
    sheet.addRow(['辛集市', 'Xinji', 629495, 4263981]);
    const parser = new DocumentParserService({} as PdfTextExtractor);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const parsed = await parser.parseBuffer('县级市.xlsx', '', buffer);
    expect(parsed.metadata.sheets).toEqual([expect.objectContaining({ headerRow: 3 })]);
    const rows = parsed.structuredData as Record<string, string>[];
    expect(rows.find((row) => row['城 市'] === '辛集市')).toEqual(expect.objectContaining({
      年份: '2020', '地区生产总值 Gross Regional Product（万元）': '4263981',
    }));
    const scoped = await parser.parseBuffer('县级市.xlsx', '', buffer, { query: '2020年地区生产总值排名' });
    expect((scoped.structuredData as Record<string, string>[]).find((row) => row['城 市'] === '辛集市')).toBeDefined();
    const source: SourceEntity = { ...parsed, id: 'cities', title: '县级市.xlsx', origin: 'upload', sourceUrl: null, mimeType: null, createdAt: '2026-12-14T00:00:00Z', excerpt: '' };
    const service = new AnalysisSessionService(
      { indicator: { findMany: async () => [] } } as never, {} as never, {} as never,
      { summarizeAnalysis: async () => undefined, translateDisplayNames: async () => ({}) } as never,
      {} as never, new WorldBankDataService(),
    );
    const matching = await service['prepare']('2020年县级市地区生产总值排名', [source]);
    expect(matching.observations).toEqual(expect.arrayContaining([expect.objectContaining({ entity: '辛集市', period: '2020', value: 4263981, unit: '万元' })]));
    const mismatch = await service['prepare']('2021年县级市地区生产总值排名', [source]);
    expect(mismatch.observations).toHaveLength(0);
    expect(mismatch.warnings.join(' ')).toContain('数据年份为 2020');
  });
  it('extracts content from each supported format through the shared parser', async () => {
    const pdfText = {
      extract: jest.fn().mockResolvedValue({
        text: 'pdf marker',
        pages: 1,
        method: 'text-layer',
      }),
    };
    const parser = new DocumentParserService(pdfText as unknown as PdfTextExtractor);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([['country', 'GDP'], ['China', '100']]),
      'data',
    );
    const xls = XLSX.write(workbook, { type: 'buffer', bookType: 'xls' }) as Buffer;
    const xlsx = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const cases: Array<[string, string, Buffer, string]> = [
      ['sample.pdf', 'application/pdf', Buffer.from('%PDF-1.7'), 'pdf marker'],
      ['sample.csv', 'text/csv', Buffer.from('country,GDP\nChina,100'), 'China'],
      ['sample.xls', 'application/vnd.ms-excel', xls, 'China'],
      ['sample.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsx, 'China'],
      ['sample.txt', 'text/plain', Buffer.from('plain marker'), 'plain marker'],
      ['sample.md', 'text/markdown', Buffer.from('# markdown marker'), 'markdown marker'],
      ['sample.html', 'text/html', Buffer.from('<p>html marker</p>'), 'html marker'],
      ['sample.json', 'application/json', Buffer.from('{"marker":"json marker"}'), 'json marker'],
    ];
    for (const [filename, mimeType, buffer, expected] of cases) {
      const parsed = await parser.parseBuffer(filename, mimeType, buffer);
      expect(parsed.textContent).toContain(expected);
    }
  });

  it.each(['upload', 'exa'] as const)(
    'uses an annual table from %s without catalog mappings',
    async (origin) => {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('历史数据');
      sheet.addRow(['年度贸易统计']);
      sheet.addRow(['指标', '地区', '2024年', '2025年']);
      const row = sheet.addRow([
        '贸易比重',
        '上海',
        { formula: '1/4', result: 0.25 },
        0.3,
      ]);
      row.getCell(3).numFmt = '0.0%';
      row.getCell(4).numFmt = '0.0%';
      const parser = new DocumentParserService({} as PdfTextExtractor);
      const parsed = await parser.parseBuffer(
        '贸易.xlsx',
        '',
        Buffer.from(await workbook.xlsx.writeBuffer()),
      );
      const input: SourceEntity = {
        ...parsed,
        id: 'test-upload',
        title: '贸易.xlsx',
        origin,
        metadata: {
          ...parsed.metadata,
          ...(origin === 'exa' ? { provider: 'site-navigation' } : {}),
        },
        sourceUrl: null,
        mimeType: null,
        createdAt: '2026-12-02T00:00:00Z',
        excerpt: '',
      };
      const service = new AnalysisSessionService(
        { indicator: { findMany: async () => [] } } as never,
        {} as never,
        {} as never,
        {
          summarizeAnalysis: async () => undefined,
          translateDisplayNames: async () => ({}),
        } as never,
        {} as never,
        new WorldBankDataService(),
      );
      const result = await service['prepare']('上海2024-2025年贸易比重', [
        input,
      ]);
      expect(result.observations).toEqual([
        expect.objectContaining({
          indicatorName: '贸易比重',
          period: '2024',
          entity: '上海',
          value: 25,
          unit: '%',
          citation: { field: '2024年', rowIndex: 0 },
        }),
        expect.objectContaining({
          indicatorName: '贸易比重',
          period: '2025',
          entity: '上海',
          value: 30,
          unit: '%',
        }),
      ]);
      expect(result.availableIndicators).toHaveLength(1);
    },
  );
  it('extracts readable text from HTML instead of indexing markup', async () => {
    const parser = new DocumentParserService({} as PdfTextExtractor);
    const result = await parser.parseBuffer(
      'report.html',
      'text/html',
      Buffer.from(
        '<html><body><h1>Annual data</h1><script>ignore()</script><p>GDP grew 3%.</p></body></html>',
      ),
    );
    expect(result.storageType).toBe('knowledge');
    expect(result.textContent).toContain('Annual data');
    expect(result.textContent).toContain('GDP grew 3%.');
    expect(result.textContent).not.toContain('<p>');
    expect(result.textContent).not.toContain('ignore()');
  });

  it('accepts the requested ten file extensions in the knowledge upload validator', () => {
    const extensions = [
      'pdf',
      'csv',
      'xls',
      'xlsx',
      'doc',
      'docx',
      'txt',
      'md',
      'html',
      'json',
    ];
    for (const extension of extensions) {
      let buffer = Buffer.from('sample');
      if (extension === 'pdf') buffer = Buffer.from('%PDF-1.7');
      if (extension === 'doc' || extension === 'xls')
        buffer = Buffer.from('d0cf11e0a1b11ae1', 'hex');
      if (extension === 'docx' || extension === 'xlsx')
        buffer = Buffer.from('PK\u0003\u0004sample');
      expect(() =>
        validateDatasetFile({
          originalname: `sample.${extension}`,
          buffer,
          size: buffer.length,
        } as Express.Multer.File),
      ).not.toThrow();
    }
  });
});

it('keeps the full time range and both measures in the original regional example', () => {
  const query =
    '查找中国统计局网站 上海、北京的GDP、进出口贸易值及其比值（2000-2025）';
  const plan = planChinaRegionalSeries(query);
  expect(plan?.sources.map((source) => source.websiteUrl)).toEqual([
    'https://www.stats.gov.cn',
    'https://data.stats.gov.cn',
  ]);
  expect(inferAnnualRequirements(query)?.metrics).toEqual(
    expect.arrayContaining([
      'regional_gdp_current_cny',
      'regional_goods_trade_total',
      'regional_goods_trade_to_gdp',
    ]),
  );
  expect(
    plan?.sources.every((source) => source.query.includes('2000—2025')),
  ).toBe(true);
  expect(needsStructuredDiscovery(query)).toBe(true);
});
it('plans source navigation by the new region and semantic indicator outside the annual adapters', () => {
  const query = '请查福建、贵州2018—2023年每年发了多少电';
  const plan = planChinaRegionalSeries(query, {
    ...resolvedLookup,
    discovery: {
      metrics: ['发电量'],
      entities: ['福建', '贵州'],
      websites: [],
      dataNeeds: [],
    },
  });
  expect(plan?.needs).toEqual(
    expect.arrayContaining([
      '福建 2018—2023 年度 发电量',
      '贵州 2018—2023 年度 发电量',
    ]),
  );
  expect(plan?.sources[0].query).toContain('发电量');
});
it('fills the full requested external debt range from the World Bank series', async () => {
  const query = '世界银行中国2015—2025年外债总量';
  const plan = buildResearchQueryPlanLite(query);
  plan.metrics = ['外债总量'];
  const bank = new WorldBankDataService();
  const observations = Array.from({ length: 11 }, (_, index) => ({
    date: String(2015 + index),
    countryiso3code: 'CHN',
    value: 100 + index,
    indicator: { id: 'DT.DOD.DECT.CD' },
  }));
  const fetcher = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected extra World Bank request'))
    .mockResolvedValueOnce(
      Response.json([{ page: 1, pages: 1 }, observations]),
    );
  try {
    const coverage = new OfficialResearchCoverage(
      bank,
      query,
      {
        countries: [],
        regions: [],
        entities: [],
        indicators: [],
        timeRanges: [],
        sources: [],
      },
      plan,
      true,
    );
    const [result] = await coverage.retrieve();
    expect(fetcher).toHaveBeenCalledTimes(1);
    const requestedUrl = fetchUrl(fetcher.mock.calls[0][0]);
    expect(requestedUrl.pathname).toBe(
      '/v2/country/CHN/indicator/DT.DOD.DECT.CD',
    );
    expect(requestedUrl.searchParams.get('date')).toBe('2015:2025');
    expect(result.officialData).toHaveLength(11);
    expect(result.officialData?.[0]).toMatchObject({
      indicatorCode: 'external_debt_stocks_usd',
      unit: '美元',
    });
    expect(coverage.evaluate(null)?.sufficient).toBe(true);
  } finally {
    fetcher.mockRestore();
  }
});

it('queries a missing official year once across web search rounds and preserves the gap', async () => {
  const query = '世界银行中国2023到2024年外债总量';
  const plan = buildResearchQueryPlanLite(query);
  plan.metrics = ['外债总量'];
  const bank = new WorldBankDataService();
  const fetchSeries = jest.spyOn(bank, 'fetch').mockResolvedValueOnce([{
    title: 'World Bank External Debt',
    sourceUrl: 'https://api.worldbank.org/v2/country/CHN/indicator/DT.DOD.DECT.CD',
    textContent: '',
    metadata: {},
    structuredData: [{
      countryCode: 'CHN', indicatorCode: 'DT.DOD.DECT.CD', year: 2023, value: 100,
    }],
  }]).mockResolvedValue([]);
  const coverage = new OfficialResearchCoverage(bank, query, normalizeFilters(), plan, true);
  expect((await coverage.retrieve())[0].officialData).toHaveLength(1);
  expect(await coverage.retrieve()).toEqual([]);
  expect(await coverage.retrieve()).toEqual([]);
  expect(fetchSeries).toHaveBeenCalledTimes(2);
  expect(fetchSeries).toHaveBeenLastCalledWith(expect.objectContaining({
    indicators: ['DT.DOD.DECT.CD'], timeRanges: ['2024'],
  }), '');
  expect(coverage.evaluate(null)).toMatchObject({
    sufficient: false, gaps: [expect.stringContaining('2024')],
  });
});
