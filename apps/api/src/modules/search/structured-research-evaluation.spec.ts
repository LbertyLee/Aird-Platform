import {
  evaluateStructuredResearch,
  withDiscoveryFeedback,
} from './structured-research-evaluation';

it('passes document rejection reasons to the next source planner', () => {
  const evaluation = withDiscoveryFeedback(null, {
    targets: 4,
    parsedFiles: 0,
    matchedFiles: 0,
    extractionReasons: ['GDP.xlsx: 全国季度数据，缺少州级实体'],
  });
  expect(evaluation?.gaps.join(' ')).toContain('全国季度数据，缺少州级实体');
});

it.each([0, 4])(
  'feeds discovery failure back to planning after parsing %s files',
  (parsedFiles) => {
    const evaluation = withDiscoveryFeedback(null, {
      targets: 4,
      parsedFiles,
      matchedFiles: 0,
    });
    expect(evaluation?.sufficient).toBe(false);
    expect(evaluation?.gaps.join(' ')).toContain('API 文档');
    expect(evaluation?.gaps.join(' ')).toContain(
      parsedFiles ? '没有文件包含符合请求范围的数值' : '未获取可解析的数据文件',
    );
  },
);

it('preserves verified success and useful discoveries without adding failure feedback', () => {
  expect(
    withDiscoveryFeedback(sufficient, {
      targets: 4,
      parsedFiles: 4,
      matchedFiles: 0,
    }),
  ).toBe(sufficient);
  expect(
    withDiscoveryFeedback(null, {
      targets: 4,
      parsedFiles: 4,
      matchedFiles: 1,
    }),
  ).toBeNull();
});
import { runResearchRetrievalGraph } from './research-retrieval-graph';
import {
  requestedStructuredMetrics,
  selectScopedRows,
} from '../../research/structured-coverage';
import type { ResearchQueryPlan } from './research-query-plan';
import type {
  ResearchEvaluation,
  ResearchSourcePlan,
} from '../semantic/semantic.types';
import type { ExaResult } from '../../research/research.types';

const query: ResearchQueryPlan = {
  originalQuery: '美国出口额 2020-2022',
  searchQuery: 'US exports',
  entities: ['美国'],
  metrics: ['出口额'],
  periods: ['2020', '2021', '2022'],
  mustTerms: [],
  preferredIndicatorCodes: [],
  intent: 'metric_query',
  confidence: 1,
};
const sufficient: ResearchEvaluation = {
  sufficient: true,
  reason: 'Relevant source found',
  gaps: [],
  coveredNeeds: [],
  evidenceUrls: [],
};
function file(years: number[]): ExaResult {
  const rows = years.map((year) => ({
    entity: '美国',
    indicator: '出口额',
    year: String(year),
    value: year,
  }));
  return {
    title: 'Trade',
    url: 'https://stats.example.org/trade.csv',
    description: 'Annual exports',
    extraSnippets: [],
    structuredDownload: {
      title: 'Trade',
      origin: 'exa',
      storageType: 'structured',
      textContent: '',
      searchText: '',
      recordCount: rows.length,
      structuredData: rows,
    },
  };
}

it('does not accept relevant pages as annual numeric coverage', () => {
  const page = { ...file([]), structuredDownload: undefined };
  expect(evaluateStructuredResearch([page], query, sufficient)).toMatchObject({
    sufficient: false,
    gaps: ['美国 出口额 2020–2022 年'],
  });
});

it('checks all rows before URL deduplication and accepts complementary official data', () => {
  const official = {
    ...file([]),
    structuredDownload: undefined,
    officialData: [
      { entity: '美国', indicator: '出口额', year: '2022', value: 0 },
    ],
  };
  expect(
    evaluateStructuredResearch(
      [file([2020]), file([2021]), official],
      query,
      sufficient,
    ),
  ).toBe(sufficient);
});

it('counts numeric metric columns without accepting other metrics or missing values', () => {
  const result = file([]);
  result.structuredDownload!.structuredData = [
    { entity: '美国', year: '2020', 出口额: 12 },
    { entity: '美国', year: '2021', 出口额: 0 },
    { entity: '美国', year: '2022', 出口额: '1,234' },
  ];
  expect(evaluateStructuredResearch([result], query, sufficient)).toBe(
    sufficient,
  );
  result.structuredDownload!.structuredData = [
    { entity: '美国', year: '2020', 出口额: 12 },
    { entity: '美国', year: '2021', 进口额: 5 },
    { entity: '美国', year: '2022', 出口额: null },
  ];
  expect(evaluateStructuredResearch([result], query, sufficient)?.gaps).toEqual(
    ['美国 出口额 2021–2022 年'],
  );
});

it('reports missing years when model evaluation is unavailable', () => {
  expect(evaluateStructuredResearch([file([2020])], query, null)).toMatchObject(
    {
      sufficient: false,
      gaps: ['美国 出口额 2021–2022 年'],
    },
  );
});

it('still checks annual coverage when a requested locality is also a dimension', () => {
  expect(
    evaluateStructuredResearch(
      [file([2020])],
      { ...query, dimensions: ['省份'], periods: ['2020', '2021'] },
      sufficient,
    ),
  ).toMatchObject({
    sufficient: false,
    gaps: ['美国 出口额 2021 年'],
  });
});

it('does not count ambiguous units or mismatched end dates', () => {
  const result = file([]);
  result.officialData = [
    {
      entity: '美国',
      indicator: '出口额',
      year: '2020',
      endTime: '2020-03-31',
      value: 1,
    },
    {
      entity: '美国',
      indicator: '出口额',
      year: '2021',
      value: 1,
      unitAmbiguous: true,
    },
  ];
  expect(evaluateStructuredResearch([result], query, sufficient)?.gaps).toEqual(
    ['美国 出口额 2020–2022 年'],
  );
});

it.each(['出口额', 'Exports'])(
  'merges explicitly supplied bilingual metric translations for scalar %s rows',
  (indicator) => {
    const bilingual = {
      ...query,
      metrics: ['出口额', 'Exports'],
      translations: [{ zh: '出口额', en: 'Exports' }],
    };
    const result = file([]);
    result.officialData = [2020, 2021, 2022].map((year) => ({
      entity: '美国',
      indicator,
      year: String(year),
      value: year,
    }));
    expect(evaluateStructuredResearch([result], bilingual, sufficient)).toBe(
      sufficient,
    );
  },
);

it('requires mapped indicators, not their discovery phrases, without losing other requested metrics', () => {
  const plan: ResearchQueryPlan = {
    ...query,
    metrics: ['对外贸易', '出口额', 'Exports', '出口统计'],
    preferredIndicatorCodes: ['exports'],
    translations: [{ zh: '出口额', en: 'Exports' }],
    discovery: {
      metrics: ['对外贸易', '出口统计'],
      metricMappings: [{ name: '出口额', code: 'exports' }],
      entities: [],
      dataNeeds: [],
      websites: [],
    },
  };
  const results = [file([2020, 2021, 2022])];
  const rows = results[0].structuredDownload!.structuredData;
  if (!Array.isArray(rows)) throw new Error('Expected structured rows');
  rows.push(
    ...['对外贸易', '出口统计'].map((indicator) => ({
      entity: '美国',
      indicator,
      year: '2020',
      value: 999,
    })),
  );
  expect(
    selectScopedRows(results[0].structuredDownload!.structuredData, plan),
  ).toHaveLength(3);
  expect(evaluateStructuredResearch(results, plan, sufficient)).toBe(
    sufficient,
  );
  expect(
    evaluateStructuredResearch(
      results,
      { ...plan, metrics: [...plan.metrics, '进口额'] },
      sufficient,
    )?.gaps,
  ).toEqual(['美国 进口额 2020–2022 年']);
  expect(
    evaluateStructuredResearch([file([2021])], plan, sufficient)?.gaps,
  ).toEqual(['美国 出口额 2020、2022 年']);
});

it('scopes and counts mapped provider codes without a grounded catalog or translation', () => {
  const code = 'trade_exports_usd';
  const plan: ResearchQueryPlan = {
    ...query,
    metrics: ['出口额', 'trade', 'Exports'],
    discovery: {
      metrics: ['trade', 'Exports'],
      metricMappings: [{ code, name: '出口额' }],
      entities: [],
      dataNeeds: [],
      websites: [],
    },
  };
  const row = {
    countryCode: 'USA',
    indicatorCode: code,
    catalogIndicatorCode: code,
    indicator: 'Merchandise exports',
    year: 2020,
    value: 10,
    unit: 'USD',
  };
  const other = { entity: '美国', year: 2021, value: 20 };
  const result = file([]);
  result.officialData = [
    row,
    { ...row, year: 2021, unitAmbiguous: true },
    ...[
      'trade',
      'Exports',
      'trade_imports_usd',
      'trade_exports_cny',
      'trade_exports_usd (吨)',
      '出口额 (CNY)',
    ].map((indicator) => ({ ...other, indicator })),
  ];
  expect(selectScopedRows(result.officialData, plan)).toEqual([row]);
  expect(evaluateStructuredResearch([result], plan, sufficient)?.gaps).toEqual([
    '美国 出口额 2021–2022 年',
  ]);

  result.officialData.push(
    { ...other, indicator: code, indicatorName: 'Merchandise exports' },
    { entity: '美国', year: 2022, [code]: 0 },
  );
  expect(evaluateStructuredResearch([result], plan, sufficient)).toBe(
    sufficient,
  );
});

it('accepts a physical unit on the requested header itself unless row units disagree', () => {
  const plan = { ...query, metrics: ['发电量'] };
  const field = '发电量（亿千瓦时）';
  const row = { entity: '美国', year: 2020, [field]: 0 };
  const result = file([]);
  result.structuredDownload!.structuredData = [
    { ...row, '用电量（亿千瓦时）': 9 },
    { ...row, year: 2021, 单位: '千瓦时' },
    { entity: '美国', year: 2022, '发电量（%）': 10 },
  ];
  expect(
    selectScopedRows(result.structuredDownload!.structuredData, plan),
  ).toEqual([{ ...row, __originalField: field }]);
  expect(evaluateStructuredResearch([result], plan, sufficient)?.gaps).toEqual([
    '美国 发电量 2021–2022 年',
  ]);
});

it('counts preferred codes with corroborated physical units in scalar and wide rows', () => {
  const code = 'STEEL_OUTPUT';
  const plan: ResearchQueryPlan = {
    ...query,
    originalQuery: '美国钢产量 2020-2022',
    metrics: ['钢产量'],
    requestedMetrics: ['钢产量'],
    metricIdentities: [{ code, name: '钢产量' }],
    preferredIndicatorCodes: [code],
  };
  const row = {
    entity: '美国',
    year: 2020,
    indicator: `${code}（吨）`,
    value: 5,
    unit: '吨',
  };
  const result = file([]);
  result.officialData = [
    row,
    { entity: '美国', year: 2021, [`${code} (吨)`]: 0, 单位: '吨' },
    { ...row, year: 2022, unit: '万吨' },
    { ...row, year: 2022, unit: undefined },
    { ...row, year: 2022, unit: '吨', 单位: '万吨' },
    { ...row, year: 2022, indicator: 'other_code (吨)' },
    { ...row, year: 2022, indicator: `${code} (USD)`, unit: 'USD' },
    { ...row, year: 2022, indicator: `${code} (%)`, unit: '%' },
  ];
  expect(selectScopedRows(result.officialData, plan)).toEqual([
    row,
    { ...result.officialData[1], __originalField: `${code} (吨)` },
  ]);
  expect(evaluateStructuredResearch([result], plan, sufficient)?.gaps).toEqual([
    '美国 钢产量 2022 年',
  ]);
});

it('ignores mappings outside an explicitly narrowed request', () => {
  const plan: ResearchQueryPlan = {
    ...query,
    metrics: ['出口额', '进口额', 'trade'],
    requestedMetrics: ['出口额'],
    discovery: {
      metrics: ['trade'],
      metricMappings: [
        { code: 'trade_exports_usd', name: '出口额' },
        { code: 'trade_imports_usd', name: '进口额' },
      ],
      entities: [],
      dataNeeds: [],
      websites: [],
    },
  };
  const rows = ['trade_imports_usd', 'trade'].map((indicator) => ({
    entity: '美国',
    year: 2020,
    indicator,
    value: 10,
  }));
  expect(selectScopedRows(rows, plan)).toEqual([]);
  expect(
    selectScopedRows(rows, {
      ...plan,
      preferredIndicatorCodes: ['trade_exports_usd', 'trade_imports_usd'],
    }),
  ).toEqual([]);
});

it('retains explicitly requested metrics even when also listed as discovery phrases', () => {
  const plan: ResearchQueryPlan = {
    ...query,
    metrics: ['出口额', 'Exports', '进口额', 'trade'],
    requestedMetrics: ['出口额', '进口额'],
    translations: [{ zh: '出口额', en: 'Exports' }],
    discovery: {
      metrics: ['出口额', 'trade'],
      metricMappings: [{ name: '出口额', code: 'exports' }],
      entities: [],
      dataNeeds: [],
      websites: [],
    },
  };
  const rows = [
    { entity: '美国', indicator: '出口额', year: '2020', value: 10 },
    { entity: '美国', indicator: '进口额', year: '2020', value: 20 },
    { entity: '美国', indicator: 'trade', year: '2020', value: 30 },
  ];

  expect(requestedStructuredMetrics(plan)).toEqual(['出口额', '进口额']);
  expect(selectScopedRows(rows, plan)).toEqual(rows.slice(0, 2));
});

it('rejects unrelated, nonnumeric and unverified observations', () => {
  const result = file([]);
  result.officialData = [
    { entity: '中国', indicator: '出口额', year: '2020', value: 1 },
    { entity: '美国', indicator: '进口额', year: '2020', value: 1 },
    { entity: '美国', indicator: '出口额', year: '2021', value: null },
    {
      entity: '美国',
      indicator: '出口额',
      year: '2022',
      value: 1,
      verification: 'pending_review',
    },
  ];
  expect(evaluateStructuredResearch([result], query, sufficient)?.gaps).toEqual(
    ['美国 出口额 2020–2022 年'],
  );
});

it('preserves model semantic gaps and leaves nonannual questions unchanged', () => {
  const semanticGap = {
    ...sufficient,
    sufficient: false,
    gaps: ['Unit not established'],
  };
  expect(
    evaluateStructuredResearch([file([2020, 2021, 2022])], query, semanticGap),
  ).toBe(semanticGap);
  expect(
    evaluateStructuredResearch(
      [],
      { ...query, periods: ['2020-Q1'] },
      sufficient,
    ),
  ).toBe(sufficient);
});

it('feeds actual missing years into another restricted search and accumulates observations', async () => {
  const initial: ResearchSourcePlan = {
    status: 'ready',
    intentSummary: 'Annual trade',
    dataNeeds: ['Annual exports'],
    allowDiscovery: false,
    sources: [
      {
        websiteUrl: 'https://stats.example.org',
        query: 'annual trade',
        reason: '',
      },
    ],
    discoveryQueries: { zh: '', en: '' },
  };
  const retrieve = jest.fn().mockImplementation(async () => ({
    attempted: 1,
    succeeded: 1,
    failed: 0,
    skipped: 0,
    results: [
      {
        sourceId: '',
        sourceName: '',
        results: [
          file(retrieve.mock.calls.length === 1 ? [2020] : [2021, 2022]),
        ],
      },
    ],
  }));
  const replan = jest.fn().mockResolvedValue({
    ...initial,
    sources: [{ ...initial.sources[0], query: 'annual trade 2021 2022' }],
  });
  const result = await runResearchRetrievalGraph({
    initialPlan: initial,
    retrieve,
    replan,
    maxRounds: 3,
    evaluate: async (summary) =>
      evaluateStructuredResearch(
        summary.results.flatMap((group) => group.results),
        query,
        sufficient,
      ),
  });
  expect(replan.mock.calls[0][0].gaps).toEqual(['美国 出口额 2021–2022 年']);
  expect(retrieve).toHaveBeenCalledTimes(2);
  expect(retrieve.mock.calls[1][0].allowDiscovery).toBe(false);
  expect(result.round).toBe(2);
  expect(result.evaluation?.sufficient).toBe(true);
});
