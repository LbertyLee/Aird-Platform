import type { SourceEntity } from '../../research/research.types';
import { AnalysisSessionService } from './analysis-session.service';
import { normalizeObservationUnits } from './unit-normalize';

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
});
