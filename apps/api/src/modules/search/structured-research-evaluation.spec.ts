import {
  evaluateStructuredResearch,
  withDiscoveryFeedback,
} from './structured-research-evaluation';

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
  expect(evaluateStructuredResearch([result], query, sufficient)?.gaps).toEqual([
    '美国 出口额 2020–2022 年',
  ]);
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
    expect(
      evaluateStructuredResearch([result], bilingual, sufficient),
    ).toBe(sufficient);
  },
);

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
