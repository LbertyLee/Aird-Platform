import {
  UnWppDataService,
  WPP_2024_URL,
  isWppSource,
  wpp2024ScopeFromResolution,
} from './un-wpp-data.service';
import type { SourceEntity } from './research.types';

const query =
  '联合国2024年版的全球人口预测数据：澳大利亚与法国，1950-2100年，每年的人口总量数据、每年的人口总和生育率、每年的新生人口数据、每年的移民人口数据';

jest.setTimeout(30_000);

describe('UnWppDataService', () => {
  const service = new UnWppDataService();
  it('builds the WPP 2024 scope from the LLM semantic resolution', () => {
    const scope = wpp2024ScopeFromResolution({
      metrics: [],
      entities: [],
      concepts: [],
      dimensions: [],
      intent: 'metric_query',
      confidence: 1,
      time: { type: 'RANGE', start: '1950', end: '2100' },
      discovery: {
        dataset: 'un_wpp_2024',
        metrics: ['人口总量', '总和生育率', '新生人口', '净迁移人数'],
        metricMappings: [
          { code: 'population_total', name: '人口总量' },
          { code: 'tfr', name: '总和生育率' },
          { code: 'births', name: '出生人数' },
          { code: 'net_migration', name: '净迁移人数' },
        ],
        entities: ['澳大利亚', '法国'],
        dimensions: [],
        dataNeeds: [],
        websites: [],
      },
    });

    expect(scope?.countries.map(({ code }) => code).sort()).toEqual([
      'AUS',
      'FRA',
    ]);
    expect(scope?.years).toHaveLength(151);
    expect(scope?.years[0]).toBe('1950');
    expect(scope?.years.at(-1)).toBe('2100');
    expect(scope?.metrics.map(({ code }) => code).sort()).toEqual([
      'births',
      'net_migration',
      'population_total',
      'tfr',
    ]);
    expect(
      wpp2024ScopeFromResolution({
        metrics: [],
        entities: [],
        concepts: [],
        dimensions: [],
        intent: 'metric_query',
        confidence: 1,
        time: { type: 'RANGE', start: '1950', end: '2100' },
        discovery: {
          metrics: [],
          entities: [],
          dimensions: [],
          dataNeeds: [],
          websites: [],
        },
      }),
    ).toBeUndefined();
  });

  it('maps the LLM-normalized population quantity metric to the official series', () => {
    const scope = wpp2024ScopeFromResolution({
      metrics: [],
      entities: [],
      concepts: [],
      dimensions: [],
      intent: 'metric_query',
      confidence: 1,
      time: { type: 'RANGE', start: '1950', end: '2100' },
      discovery: {
        dataset: 'un_wpp_2024',
        metrics: ['人口数量'],
        metricMappings: [{ code: 'population_total', name: '人口总量' }],
        entities: ['CHN', 'USA', 'IND'],
        dimensions: [],
        dataNeeds: [],
        websites: [],
      },
    });
    expect(scope?.metrics.map(({ code }) => code)).toEqual([
      'population_total',
    ]);
    expect(scope?.countries.map(({ code }) => code)).toEqual([
      'CHN',
      'USA',
      'IND',
    ]);
    expect(scope?.years).toHaveLength(151);
  });

  it('does not infer dataset series from unnormalized natural-language metrics', () => {
    const scope = wpp2024ScopeFromResolution({
      metrics: [],
      entities: [],
      concepts: [],
      dimensions: [],
      intent: 'metric_query',
      confidence: 1,
      time: { type: 'RANGE', start: '1950', end: '2100' },
      discovery: {
        dataset: 'un_wpp_2024',
        metrics: ['人口总量', '新生人口'],
        entities: ['CHN'],
        dimensions: [],
        dataNeeds: [],
        websites: [],
      },
    });
    expect(scope).toBeUndefined();
  });

  it('recognizes UN population portal results and hydrates recent births from WPP', async () => {
    const portal: SourceEntity = {
      id: 'un-population-portal',
      title: 'Time-Plot | Matrix | Data Portal',
      origin: 'exa',
      storageType: 'knowledge',
      sourceUrl: 'https://population.un.org/dataportal/indicators/births',
      mimeType: 'text/html',
      excerpt: '',
      textContent: 'United Nations Population Division Data Portal',
      recordCount: 0,
      createdAt: new Date().toISOString(),
    };
    expect(isWppSource(portal)).toBe(true);
    const years = Array.from({ length: 10 }, (_, index) =>
      String(2016 + index),
    );
    const [hydrated] = await service.hydrateSources(
      [portal],
      '中国近10年人口出生数量',
      ['中国'],
      years,
      ['births'],
    );
    const rows = hydrated.structuredData as Array<Record<string, unknown>>;
    expect(hydrated.metadata?.analysisProvider).toBe('un-wpp-2024');
    expect(rows).toHaveLength(8);
    expect(rows.map((row) => row.year)).toEqual(years.slice(0, 8).map(Number));
    expect(
      rows.every(
        (row) =>
          typeof row.value === 'number' && row.indicatorCode === 'births',
      ),
    ).toBe(true);
    expect(rows.find((row) => row.year === 2023)?.estimateType).toBe(
      'estimate',
    );
    expect(rows.some((row) => row.estimateType === 'projection')).toBe(false);
  });

  it('returns all 1208 verified observations from the bundled official workbook', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('network access disabled in this test'));
    const scope = wpp2024ScopeFromResolution({
      metrics: [],
      entities: [],
      concepts: [],
      dimensions: [],
      intent: 'metric_query',
      confidence: 1,
      time: { type: 'RANGE', start: '1950', end: '2100' },
      discovery: {
        dataset: 'un_wpp_2024',
        metrics: ['人口总量', '总和生育率', '新生人口', '净迁移人数'],
        metricMappings: [
          { code: 'population_total', name: '人口总量' },
          { code: 'tfr', name: '总和生育率' },
          { code: 'births', name: '出生人数' },
          { code: 'net_migration', name: '净迁移人数' },
        ],
        entities: ['澳大利亚', '法国'],
        dimensions: [],
        dataNeeds: [],
        websites: [],
      },
    });
    let result: Awaited<ReturnType<UnWppDataService['retrieveQuerySource']>>;
    try {
      result = await service.retrieveQuerySource(scope!);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }

    expect(result).toBeDefined();
    const rows = result!.source.structuredData as Array<
      Record<string, unknown>
    >;
    expect(rows).toHaveLength(1208);
    expect(result!.source.metadata?.analysisProvider).toBe('un-wpp-2024');
    expect(result!.source.recordCount).toBe(1208);

    const value = (countryCode: string, year: number, metric: string) =>
      rows.find(
        (row) =>
          row.countryCode === countryCode &&
          row.year === year &&
          row.indicatorCode === metric,
      )?.value;
    expect(value('AUS', 1950, 'population_total')).toBe(8_176_750);
    expect(value('FRA', 1950, 'net_migration')).toBe(130_529);
    expect(value('AUS', 2100, 'population_total')).toBe(43_143_685);
    expect(value('FRA', 2100, 'tfr')).toBe(1.646);
    expect(
      rows.find((row) => row.countryCode === 'AUS' && row.year === 2023)
        ?.estimateType,
    ).toBe('estimate');
    expect(
      rows.find((row) => row.countryCode === 'AUS' && row.year === 2024)
        ?.estimateType,
    ).toBe('projection');
  });

  it('fills three countries from the official workbook when the selected snapshot holds only Australia', async () => {
    const countries = ['澳大利亚', '新西兰', '加拿大'];
    const metrics = ['population_total', 'tfr'];
    const years = ['2023', '2024'];
    const cached: SourceEntity = {
      id: 'cached-australia',
      origin: 'local',
      storageType: 'structured',
      title: '澳大利亚人口数据',
      sourceUrl: null,
      createdAt: new Date().toISOString(),
      mimeType: 'application/json',
      excerpt: '',
      textContent: '',
      recordCount: 1,
      structuredData: [
        {
          countryCode: 'AUS',
          year: 2023,
          indicatorCode: 'population_total',
          value: 26_451_124,
        },
      ],
      metadata: {
        analysisProvider: 'un-wpp-2024',
        officialDataUrl: WPP_2024_URL,
      },
    };
    const request =
      '使用联合国 WPP 2024 预测数据比较澳大利亚、新西兰、加拿大 2023 至 2024 年人口总量、总和生育率';
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('network access disabled in this test'));
    try {
      const [source] = await service.hydrateSources(
        [cached],
        request,
        countries,
        years,
        metrics,
      );
      const rows = source.structuredData as Record<string, unknown>[];
      expect(source.id).toBe(cached.id);
      expect(rows).toHaveLength(12);
      expect(new Set(rows.map((row) => row.countryCode))).toEqual(
        new Set(['AUS', 'NZL', 'CAN']),
      );
      expect(rows.every((row) => row.sourceUrl === WPP_2024_URL)).toBe(true);
      expect(
        (
          await service.hydrateSources(
            [source],
            request,
            countries,
            years,
            metrics,
          )
        )[0],
      ).toBe(source);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
