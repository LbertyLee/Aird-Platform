import type { SourceEntity } from '../../research/research.types';
import {
  AnalysisSessionService,
  summarizeObservations,
} from './analysis-session.service';
import { normalizeObservationUnits } from './unit-normalize';

describe('analysis observation categories', () => {
  it('keeps categories as independent conflict groups', () => {
    const base = {
      sourceId: 'source-1',
      source: 'workbook',
      indicatorId: 'metric-1',
      indicatorCode: 'metric',
      indicatorName: 'Metric',
      value: 10,
      originalValue: 10,
      unit: '人',
      entity: '中国',
      period: '2023',
      citation: { rowIndex: 2, field: 'B2' },
    };
    const result = summarizeObservations([
      {
        ...base,
        category: '城市',
        citation: { ...base.citation, evidence: 'B2' },
      },
      { ...base, category: '农村', value: 20, originalValue: 20 },
    ]);

    expect(result).toHaveLength(2);
    expect(result.map((item) => item.category)).toEqual(['城市', '农村']);
    expect(result.every((item) => !item.conflict)).toBe(true);
  });
});

describe('population observation unit conversion', () => {
  it('converts national births reported in 万人 to 人', () => {
    expect(
      normalizeObservationUnits({
        value: 956,
        originalUnit: '万人',
        targetUnit: '人',
        period: '2022',
      }),
    ).toEqual({
      originalUnit: '万人',
      normalizedValue: 9_560_000,
      value: 9_560_000,
      normalizationStatus: 'converted',
    });
  });
});

describe('AnalysisSessionService country coverage', () => {
  it('reports countries without observations and refreshes a prior ready analysis', async () => {
    const query = '比较澳大利亚、新西兰、加拿大 2023 年的人口总量';
    const source: SourceEntity = {
      id: 'australia',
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
          country: 'Australia',
          year: 2023,
          indicator: '人口总量',
          indicatorCode: 'population_total',
          value: 26_451_124,
          unit: '人',
          category: '总人口',
          citation: { valueRef: 'sheet:0:r2:c3', categoryRef: 'sheet-name:0' },
        },
      ],
    };
    const indicator = {
      id: 'population',
      code: 'population_total',
      name: '人口总量',
      unit: '人',
      definition: '',
      aliases: [],
    };
    const create = jest.fn().mockResolvedValue({
      id: 'fresh-analysis',
      createdAt: new Date(),
    });
    const service = new AnalysisSessionService(
      {
        researchRun: {
          findFirst: jest.fn().mockResolvedValue({
            query,
            sourceIds: [source.id],
            filters: {},
            resultJson: {},
          }),
        },
        analysisSession: {
          findFirst: jest.fn().mockResolvedValue({
            resultJson: { pipelineVersion: 12, status: 'ready' },
          }),
          create,
        },
        indicator: { findMany: jest.fn().mockResolvedValue([indicator]) },
      } as never,
      { getSourcesByIds: jest.fn().mockResolvedValue([source]) } as never,
      {
        resolveAccessibleKnowledgeIds: jest.fn().mockResolvedValue(new Set()),
      } as never,
      {
        summarizeAnalysis: jest.fn().mockResolvedValue('澳大利亚人口数据'),
        translateDisplayNames: jest.fn().mockResolvedValue({}),
      } as never,
      { ensureFullText: jest.fn(async (sources) => sources) } as never,
      { hydrateSources: jest.fn(async (sources) => sources) } as never,
    );

    const result = await service.create('user-1', {
      runId: 'run-1',
      query,
      sourceIds: [source.id],
    });

    expect(result.status).toBe('partial');
    expect(result.observations).toHaveLength(1);
    expect(result.observations[0]).toMatchObject({
      category: '总人口',
      citation: {
        evidence: { valueRef: 'sheet:0:r2:c3', categoryRef: 'sheet-name:0' },
      },
    });
    expect(result.summary[0]).toMatchObject({ category: '总人口' });
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /人口总量 × 加拿大 × 2023.*人口总量 × 新西兰 × 2023/,
        ),
      ]),
    );
    expect(result.warnings.join('\n')).not.toContain(
      '人口总量 × 澳大利亚 × 2023',
    );
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([null, 15])(
    'creates model-layout chart observations with cached pipeline version %s',
    async (cachedVersion) => {
      const query =
        '从联合国网站查找中国、美国、印度的城市化程度（Degree of Urbanization）数据1950-2020';
      const categories = ['Rural', 'Towns', 'Cities', 'Cities and Towns'];
      const rows = ['中国', '美国', '印度'].flatMap((entity, entityIndex) =>
        categories.flatMap((category, sheet) =>
          Array.from({ length: 71 }, (_, index) => ({
            entity,
            entityCode: ['CHN', 'USA', 'IND'][entityIndex],
            indicator: '城市化程度',
            indicatorCode: 'requested_0',
            year: 1950 + index,
            period: String(1950 + index),
            category,
            value: 25 + entityIndex + index / 100,
            unit: 'percent',
            extractionMethod: 'model_layout',
            citation: {
              valueRef: `sheet:${sheet}:r${entityIndex + 2}:c${index + 11}`,
              rawValue: String(25 + entityIndex + index / 100),
            },
          })),
        ),
      );
      const source: SourceEntity = {
        id: 'model-workbook',
        origin: 'local',
        storageType: 'structured',
        title: 'Official workbook',
        sourceUrl: null,
        createdAt: new Date().toISOString(),
        mimeType: 'application/json',
        excerpt: '',
        textContent: '',
        recordCount: rows.length,
        metadata: { provider: 'site-navigation', format: 'model-layout' },
        structuredData: rows,
      };
      const service = new AnalysisSessionService(
        {
          researchRun: {
            findFirst: jest.fn().mockResolvedValue({
              query,
              sourceIds: [source.id],
              filters: { indicators: ['城市化程度'] },
              resultJson: {},
            }),
          },
          analysisSession: {
            findFirst: jest.fn().mockResolvedValue(
              cachedVersion === null
                ? null
                : {
                    id: 'stale-analysis',
                    createdAt: new Date(),
                    resultJson: {
                      pipelineVersion: cachedVersion,
                      status: 'ready',
                      observations: [],
                      summary: [],
                    },
                  },
            ),
            create: jest
              .fn()
              .mockResolvedValue({ id: 'analysis', createdAt: new Date() }),
          },
          indicator: { findMany: jest.fn().mockResolvedValue([]) },
        } as never,
        { getSourcesByIds: jest.fn().mockResolvedValue([source]) } as never,
        {
          resolveAccessibleKnowledgeIds: jest.fn().mockResolvedValue(new Set()),
        } as never,
        {
          summarizeAnalysis: jest.fn().mockResolvedValue(''),
          translateDisplayNames: jest.fn().mockResolvedValue({}),
        } as never,
        { ensureFullText: jest.fn(async (sources) => sources) } as never,
        { hydrateSources: jest.fn(async (sources) => sources) } as never,
      );
      const result = await service.create('user-1', {
        runId: 'run',
        query,
        sourceIds: [source.id],
      });
      expect(result.rows).toHaveLength(852);
      expect(result.observations).toHaveLength(852);
      expect(result.summary).toHaveLength(852);
      expect(result.observations.every((row) => row.unit === 'percent')).toBe(
        true,
      );
      expect(new Set(result.observations.map((row) => row.category))).toEqual(
        new Set(categories),
      );
      expect(result.observations[0]).toMatchObject({
        indicatorName: '城市化程度 · Rural',
        value: rows[0].value,
        citation: { evidence: rows[0].citation },
      });
      expect(result.pipelineVersion).toBe(16);
      expect(result.visualDatasets).toHaveLength(4);
      for (const dataset of result.visualDatasets ?? []) {
        expect(dataset.points).toHaveLength(213);
        expect(
          dataset.points.every(
            (point) => !point.conflict && point.value !== null,
          ),
        ).toBe(true);
        expect(dataset.entities).toHaveLength(3);
        expect(dataset.periods).toHaveLength(71);
      }
    },
  );

  it('keeps verified annual snapshots when the lightweight metric label does not match', async () => {
    const query = '查找中国、日本 external debt 2015-2025';
    const source: SourceEntity = {
      id: 'annual-snapshot',
      origin: 'local',
      storageType: 'structured',
      title: '已核验年度数据',
      sourceUrl: null,
      createdAt: new Date().toISOString(),
      mimeType: 'application/json',
      excerpt: '',
      textContent: 'verified annual observations',
      recordCount: 2,
      metadata: { annualSnapshot: true, dataOwner: 'user-1' },
      structuredData: [
        {
          entity: '中国',
          entityCode: 'CHN',
          year: 2015,
          indicator: '外债存量总额（现价美元）',
          indicatorCode: 'external_debt_stocks_usd',
          value: 1_000,
          unit: '美元',
          sourceUrl: 'https://api.worldbank.org/v2/country/CHN',
          verification: 'verified',
        },
        {
          entity: '日本',
          entityCode: 'JPN',
          year: 2015,
          indicator: '外债存量总额（现价美元）',
          indicatorCode: 'external_debt_stocks_usd',
          value: 2_000,
          unit: '美元',
          sourceUrl: 'https://api.worldbank.org/v2/country/JPN',
          verification: 'verified',
        },
      ],
    };
    const indicator = {
      id: 'external-debt',
      code: 'external_debt_stocks_usd',
      name: '外债存量总额',
      unit: '美元',
      definition: '',
      aliases: [],
    };
    const service = new AnalysisSessionService(
      {
        researchRun: {
          findFirst: jest.fn().mockResolvedValue({
            query,
            sourceIds: [source.id],
            filters: { indicators: ['external debt'] },
            // New mixed search runs can lack annual requirements/coverage even
            // when they include a verified annual snapshot as a source.
            resultJson: {},
          }),
        },
        analysisSession: {
          findFirst: jest.fn().mockResolvedValue({
            resultJson: { pipelineVersion: 12, status: 'ready' },
          }),
          create: jest.fn().mockResolvedValue({
            id: 'analysis-with-snapshot',
            createdAt: new Date(),
          }),
        },
        indicator: { findMany: jest.fn().mockResolvedValue([indicator]) },
      } as never,
      { getSourcesByIds: jest.fn().mockResolvedValue([source]) } as never,
      {
        resolveAccessibleKnowledgeIds: jest.fn().mockResolvedValue(new Set()),
      } as never,
      {
        summarizeAnalysis: jest.fn().mockResolvedValue('外债数据'),
        translateDisplayNames: jest.fn().mockResolvedValue({}),
      } as never,
      { ensureFullText: jest.fn(async (sources) => sources) } as never,
      { hydrateSources: jest.fn(async (sources) => sources) } as never,
    );

    const result = await service.create('user-1', {
      runId: 'mixed-run',
      query,
      sourceIds: [source.id],
    });

    expect(result.observations).toHaveLength(2);
    expect(result.observations.map((item) => item.entity)).toEqual([
      '中国',
      '日本',
    ]);
    expect(result.observations.map((item) => item.value)).toEqual([
      1_000, 2_000,
    ]);
  });
});
