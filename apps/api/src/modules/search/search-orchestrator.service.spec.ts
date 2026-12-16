import type { ResearchSearchResponse } from '@agent/contracts';
import type { SourceEntity } from '../../research/research.types';
import { WPP_2024_URL } from '../../research/un-wpp-data.service';
import { DataAnalysisService } from '../data-analysis/data-analysis.service';
import { buildResearchQueryPlan } from './research-query-plan';
import { normalizeFilters } from './search-normalization';
import { SearchOrchestratorService } from './search-orchestrator.service';

jest.mock('../../infrastructure/milvus/milvus.service', () => ({
  MilvusService: class MockMilvusService {},
}));

const query =
  '联合国2024年版的全球人口预测数据：澳大利亚与法国，1950-2100年，每年的人口总量数据、每年的人口总和生育率、每年的新生人口数据、每年的移民人口数据';

describe('SearchOrchestratorService WPP route', () => {
  it.each(['unsupported', 'unavailable', 'error', 'incomplete'])(
    'continues model-planned web research when the direct route is %s',
    async (scenario) => {
      const query = '从联合国网站查找中国、美国、印度的城市化程度数据1950-2020';
      const filters = normalizeFilters();
      const resolution = {
        metrics: [],
        entities: [],
        concepts: [],
        dimensions: [],
        intent: 'metric_query' as const,
        confidence: 1,
        time: { type: 'RANGE' as const, start: '1950', end: '2020' },
        discovery: {
          dataset: 'un_wpp_2024',
          metrics: ['城市化程度'],
          metricMappings: [
            {
              code:
                scenario === 'unsupported'
                  ? 'degree_of_urbanization'
                  : 'population_total',
              name: '城市化程度',
            },
          ],
          entities: ['中国', '美国', '印度'],
          dimensions: [],
          dataNeeds: [],
          websites: [],
        },
      };
      const prepared = {
        optimizedQuery: query,
        resolution,
        plan: buildResearchQueryPlan({
          originalQuery: query,
          optimizedQuery: query,
          filters,
          resolution,
        }),
      };
      const aiQuery = {
        prepareQueryIntent: jest.fn().mockResolvedValue(prepared),
        prepareQuerySources: jest.fn().mockResolvedValue(prepared),
      };
      const wpp = {
        retrieveQuerySource:
          scenario === 'error'
            ? jest
                .fn()
                .mockRejectedValue(new Error('official download unavailable'))
            : jest
                .fn()
                .mockResolvedValue(
                  scenario === 'incomplete'
                    ? { source: { structuredData: [] } }
                    : undefined,
                ),
      };
      const external = {
        getStatus: jest.fn().mockReturnValue({ aiSearch: false }),
        search: jest.fn().mockResolvedValue({
          sources: [],
          stages: [],
          answer: '',
          usedExa: true,
        }),
      };
      const repository = {
        createRun: jest.fn().mockResolvedValue('fallback-run'),
        completeRun: jest.fn().mockResolvedValue(undefined),
      };
      const service = new SearchOrchestratorService(
        {
          search: jest.fn().mockResolvedValue({
            sources: [],
            stages: [],
            answer: '',
            localCoverageComplete: false,
          }),
        } as never,
        external as never,
        aiQuery as never,
        repository as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { get: jest.fn(() => undefined) } as never,
        {} as never,
        { reportReady: jest.fn() } as never,
        { get: jest.fn().mockResolvedValue(null), set: jest.fn() } as never,
        {} as never,
        {} as never,
        undefined,
        undefined,
        wpp as never,
      );

      const result = await service['searchUnmetered']('user-1', query);

      expect(result.runId).toBe('fallback-run');
      expect(aiQuery.prepareQuerySources).toHaveBeenCalledWith(
        query,
        filters,
        prepared,
        [],
      );
      expect(external.search).toHaveBeenCalled();
      if (scenario === 'unsupported')
        expect(wpp.retrieveQuerySource).not.toHaveBeenCalled();
      else expect(wpp.retrieveQuerySource).toHaveBeenCalled();
    },
  );

  it('returns direct WPP observations without invoking external search', async () => {
    const rows = Array.from({ length: 151 }, (_, index) => ({
      country: 'Australia',
      countryCode: 'AUS',
      year: 1950 + index,
      indicator: '人口总量',
      indicatorCode: 'population_total',
      value: 8_176_750 + index,
      unit: '人',
      sourceUrl: WPP_2024_URL,
    }));
    const wpp = {
      retrieveQuerySource: jest.fn().mockResolvedValue({
        scope: {
          countries: [{ code: 'AUS', name: '澳大利亚' }],
          years: rows.map((row) => String(row.year)),
          metrics: [
            {
              code: 'population_total',
              name: '人口总量',
            },
          ],
        },
        source: {
          id: 'wpp-input',
          title: '联合国 WPP 2024 官方年度数据',
          origin: 'exa',
          storageType: 'structured',
          sourceUrl: WPP_2024_URL,
          mimeType: 'application/json',
          excerpt: '',
          recordCount: rows.length,
          createdAt: new Date().toISOString(),
          textContent: '',
          structuredData: rows,
          metadata: { analysisProvider: 'un-wpp-2024' },
        } satisfies SourceEntity,
      }),
    };
    const persisted: SourceEntity = {
      id: 'wpp-snapshot',
      title: 'WPP 2024 Australia 1950-2100',
      origin: 'local',
      storageType: 'structured',
      sourceUrl: null,
      mimeType: 'application/json',
      excerpt: '',
      recordCount: rows.length,
      createdAt: new Date().toISOString(),
      textContent: '',
      structuredData: rows,
      metadata: { analysisProvider: 'un-wpp-2024' },
    };
    const repository = {
      createSource: jest.fn().mockResolvedValue(persisted),
      createRun: jest.fn().mockResolvedValue('wpp-run'),
      completeRun: jest.fn().mockResolvedValue(undefined),
    };
    const external = {
      getStatus: jest.fn().mockReturnValue({ externalSearch: true }),
      search: jest.fn(),
    };
    const redis = { set: jest.fn().mockResolvedValue(undefined) };
    const notifications = {
      reportReady: jest.fn().mockResolvedValue(undefined),
    };
    const aiQuery = {
      prepareQueryIntent: jest.fn().mockResolvedValue({
        optimizedQuery: query,
        plan: {},
        resolution: {
          metrics: [],
          entities: [],
          concepts: [],
          dimensions: [],
          intent: 'metric_query',
          confidence: 1,
          time: { type: 'RANGE', start: '1950', end: '2100' },
          discovery: {
            dataset: 'un_wpp_2024',
            metrics: ['人口总量'],
            metricMappings: [{ code: 'population_total', name: '人口总量' }],
            entities: ['澳大利亚'],
            dimensions: [],
            dataNeeds: [],
            websites: [],
          },
        },
      }),
    };
    const service = new SearchOrchestratorService(
      {} as never,
      external as never,
      aiQuery as never,
      repository as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { get: jest.fn(() => undefined) } as never,
      {} as never,
      notifications as never,
      redis as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      wpp as never,
    );
    const search = (
      service as unknown as {
        searchUnmetered: (
          ...args: unknown[]
        ) => Promise<ResearchSearchResponse>;
      }
    ).searchUnmetered.bind(service);

    const result = await search('user-1', query, undefined, 'mixed');

    expect(wpp.retrieveQuerySource).toHaveBeenCalledWith(
      expect.objectContaining({
        years: expect.arrayContaining(['1950', '2100']),
      }),
    );
    expect(external.search).not.toHaveBeenCalled();
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]?.recordCount).toBe(151);
    expect(result.plan.timeRanges).toEqual(['1950-2100']);
    expect(repository.createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    expect(repository.completeRun).toHaveBeenCalledWith(
      expect.objectContaining({ sourceIds: ['wpp-snapshot'] }),
    );
  });
});

describe('SearchOrchestratorService mixed country coverage', () => {
  it.each([
    'missing countries',
    'missing year',
    'missing indicator',
    'missing province',
    'missing discovered entity',
    'complete',
  ])('supplements only incomplete local coverage (%s)', async (scenario) => {
    const entities =
      scenario === 'missing province'
        ? ['广东', '浙江', '江苏']
        : scenario === 'missing discovered entity'
          ? ['葡萄牙', '芬兰', '冰岛']
          : ['澳大利亚', '新西兰', '加拿大'];
    const indicators =
      scenario === 'missing province'
        ? ['地区生产总值', '货物进出口总额']
        : scenario === 'missing discovered entity'
          ? ['发电量', '用电量']
          : ['人口总量', '总和生育率'];
    const query = `比较${entities.join('、')} 2022-2023 年的${indicators.join('和')}`;
    const filters = normalizeFilters();
    const resolution = {
      metrics: [],
      entities: [],
      concepts: [],
      dimensions: [],
      time: { type: 'YEAR', value: 2023 } as const,
      intent: 'metric_query' as const,
      confidence: 1,
      discovery: {
        metrics: indicators,
        entities: scenario === 'missing discovered entity' ? entities : [],
        dataNeeds: [],
        websites: [],
      },
    };
    const plan = buildResearchQueryPlan({
      originalQuery: query,
      optimizedQuery: `${entities[0]} 2023 年${indicators[0]}`,
      filters,
      resolution,
    });
    const prepared = { optimizedQuery: plan.searchQuery, plan, resolution };
    const aiQuery = {
      prepareQueryIntent: jest.fn().mockResolvedValue(prepared),
      prepareQuerySources: jest.fn().mockResolvedValue(prepared),
      execute: jest.fn().mockResolvedValue({
        aiQueryId: 'knowledge-query',
        resolution,
        stages: [],
        answer: '本地人口数据',
      }),
      summarizeBranchAnswers: jest.fn().mockResolvedValue('汇总人口数据'),
    };
    const rows = entities
      .flatMap((country) =>
        [2022, 2023].flatMap((year) =>
          indicators.map((indicator) => ({
            country,
            year,
            indicator,
            value: 100,
          })),
        ),
      )
      .filter(({ country, year, indicator }) => {
        if (
          scenario === 'missing province' ||
          scenario === 'missing discovered entity'
        )
          return country !== entities[2];
        if (scenario === 'missing countries') return country === '澳大利亚';
        if (scenario === 'missing year')
          return country !== '新西兰' || year !== 2022;
        if (scenario === 'missing indicator')
          return country !== '加拿大' || indicator !== '总和生育率';
        return true;
      });
    const source: SourceEntity = {
      id: 'local-source',
      title: '本地人口数据',
      origin: 'local',
      storageType: 'structured',
      sourceUrl: null,
      mimeType: 'application/json',
      excerpt: '',
      recordCount: rows.length,
      createdAt: new Date().toISOString(),
      textContent: '',
      structuredData: rows,
    };
    const repository = {
      findCachedStructuredSources: jest.fn().mockResolvedValue([source]),
      createRun: jest.fn().mockResolvedValue('mixed-run'),
      completeRun: jest.fn().mockResolvedValue(undefined),
    };
    const config = { get: jest.fn() };
    const knowledge = new DataAnalysisService(
      aiQuery as never,
      repository as never,
      { load: jest.fn() } as never,
      {
        plan: jest.fn().mockReturnValue({ ...filters, intent: 'lookup' }),
      } as never,
      {
        queryEvidence: { findMany: jest.fn().mockResolvedValue([]) },
      } as never,
      {} as never,
      {} as never,
      config as never,
    );
    const external = {
      getStatus: jest
        .fn()
        .mockReturnValue({ externalSearch: true, aiSearch: false }),
      search: jest.fn().mockResolvedValue({
        sources: [{ ...source, id: 'web-source', origin: 'exa' }],
        stages: [],
        answer: '联网人口数据',
        usedExa: true,
        exaConfigured: true,
      }),
    };
    const service = new SearchOrchestratorService(
      knowledge,
      external as never,
      aiQuery as never,
      repository as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      config as never,
      {} as never,
      { reportReady: jest.fn().mockResolvedValue(undefined) } as never,
      { get: jest.fn().mockResolvedValue(null), set: jest.fn() } as never,
      {} as never,
      {} as never,
    );

    const result = await service['searchUnmetered']('user-1', query);

    if (scenario === 'complete') {
      expect(aiQuery.prepareQuerySources).not.toHaveBeenCalled();
      expect(external.search).not.toHaveBeenCalled();
      expect(result.sources.map(({ id }) => id)).toEqual(['local-source']);
    } else {
      expect(aiQuery.prepareQuerySources).toHaveBeenCalledWith(
        query,
        filters,
        prepared,
        {
          'missing countries': [
            '加拿大 人口总量 2022–2023 年',
            '加拿大 总和生育率 2022–2023 年',
            '新西兰 人口总量 2022–2023 年',
            '新西兰 总和生育率 2022–2023 年',
          ],
          'missing year': [
            '新西兰 人口总量 2022 年',
            '新西兰 总和生育率 2022 年',
          ],
          'missing indicator': ['加拿大 总和生育率 2022–2023 年'],
          'missing province': [
            '江苏 地区生产总值 2022–2023 年',
            '江苏 货物进出口总额 2022–2023 年',
          ],
          'missing discovered entity': [
            '冰岛 发电量 2022–2023 年',
            '冰岛 用电量 2022–2023 年',
          ],
        }[scenario],
      );
      expect(external.search).toHaveBeenCalledWith(
        'user-1',
        query,
        undefined,
        expect.objectContaining({ mode: 'exa' }),
      );
      expect(result.sources.map(({ id }) => id)).toEqual([
        'local-source',
        'web-source',
      ]);
      expect(result.usedExa).toBe(true);
    }
  });
});
