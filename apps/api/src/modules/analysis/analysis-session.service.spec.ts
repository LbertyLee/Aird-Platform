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

describe('saved analysis recovery', () => {
  function history(result: Record<string, unknown>) {
    const findFirst = jest.fn().mockResolvedValue({
      id: 'saved',
      createdAt: new Date(),
      selectedSourceIds: ['original'],
      selectedIndicatorIds: ['metric'],
      resultJson: {
        query: 'question',
        runId: 'run',
        selectedSourceIds: [],
        status: 'partial',
        observations: [],
        ...result,
      },
    });
    const create = jest.fn();
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const service = new AnalysisSessionService(
      { analysisSession: { findFirst, create, updateMany } } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, findFirst, create, updateMany };
  }

  it.each(['presentation', 'generateReport', 'editReport'] as const)(
    'does not persist the derived recovery input when saving %s',
    async (operation) => {
      const observation = {
        sourceId: 'original',
        source: 'Source',
        indicatorId: 'metric',
        indicatorName: 'Metric',
        indicatorCode: 'metric',
        unit: 'USD',
        entity: 'China',
        period: '2020',
        value: 10,
        originalValue: 10,
        citation: { rowIndex: 0, field: 'value' },
      };
      const presentation = {
        datasetId: 'metric',
        entities: ['China'],
        startPeriod: '2020',
        endPeriod: '2020',
        currentPeriod: '2020',
        view: 'table' as const,
        reportViews: [],
      };
      const { service, updateMany } = history({
        pipelineVersion: 17,
        selectedSourceIds: ['original'],
        sources: [{ id: 'original', title: 'Source', observationCount: 1 }],
        availableIndicators: [{ id: 'metric', name: 'Metric', unit: 'USD' }],
        observations: [observation],
        warnings: [],
        visualReport: { presentation, sections: [] },
      });
      const current = await service.get('owner', 'saved');
      presentation.datasetId = current.visualDatasets[0].id;
      const response =
        operation === 'editReport'
          ? await service.editReport('owner', 'saved', {
              title: 'Updated',
              sections: [],
              edits: [],
            })
          : await service.savePresentation(
              'owner',
              'saved',
              presentation,
              operation === 'generateReport',
            );
      expect(response.reextraction?.reason).toBe('outdated');
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'saved', userId: 'owner' } }),
      );
      const calls = updateMany.mock.calls as Array<
        [{ data: { resultJson: Record<string, unknown> } }]
      >;
      const saved = calls[0][0];
      expect(saved.data.resultJson).not.toHaveProperty('reextraction');
    },
  );

  it.each([
    { pipelineVersion: 16, observations: [], reason: 'empty' },
    { pipelineVersion: 19, observations: [{ value: null }], reason: 'empty' },
    {
      pipelineVersion: 19,
      observations: [{ value: 12, normalizationStatus: 'unknown' }],
      reason: 'empty',
    },
    { pipelineVersion: 17, observations: [{ value: 0 }], reason: 'outdated' },
  ])(
    'offers $reason recovery on passive reads of pipeline $pipelineVersion',
    async ({ reason, ...result }) => {
      const { service, findFirst, create } = history(result);
      const direct = await service.get('owner', 'saved');
      const recent = await service.recent('owner', ['run']);
      expect(direct).toMatchObject({
        id: 'saved',
        observations: result.observations,
        reextraction: {
          reason,
          input: {
            reextractFromSessionId: 'saved',
            runId: 'run',
            query: 'question',
            sourceIds: ['original'],
            indicatorIds: ['metric'],
          },
        },
      });
      expect(recent).toEqual([direct]);
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'saved', userId: 'owner' } }),
      );
      expect(create).not.toHaveBeenCalled();
    },
  );

  it.each([
    { pipelineVersion: 14, coverage: { status: 'unavailable' } },
    { pipelineVersion: 15, tableMapping: { sourceId: 'original' } },
    { pipelineVersion: 19, observations: [{ value: 0 }] },
    {
      pipelineVersion: 19,
      observations: [{ value: null, normalizedValue: 0 }],
    },
    { pipelineVersion: 19, observations: [{ value: null }, { value: 9 }] },
  ])(
    'leaves verified, mapped and usable partial results intact: %j',
    async (result) => {
      const { service } = history(result);
      const saved = await service.get('owner', 'saved');
      expect(saved).not.toHaveProperty('reextraction', expect.anything());
    },
  );
});

describe('AnalysisSessionService country coverage', () => {
  function populationAnalysis() {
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
    const input = { runId: 'run-1', query, sourceIds: [source.id] };
    const original = {
      id: 'original',
      createdAt: new Date(),
      selectedSourceIds: input.sourceIds,
      selectedIndicatorIds: null,
      resultJson: {
        runId: input.runId,
        query,
        pipelineVersion: 12,
        status: 'ready',
        observations: [],
      },
    };
    const findFirst = jest.fn().mockResolvedValue(original);
    const create = jest.fn().mockResolvedValue({
      id: 'fresh-analysis',
      createdAt: new Date(),
    });
    const findIndicators = jest.fn().mockResolvedValue([indicator]);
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
        analysisSession: { findFirst, create },
        indicator: { findMany: findIndicators },
      } as never,
      { getSourcesByIds: jest.fn().mockResolvedValue([source]) } as never,
      {
        resolveAccessibleKnowledgeIds: jest.fn().mockResolvedValue(new Set()),
      } as never,
      {
        summarizeAnalysis: jest.fn().mockResolvedValue('澳大利亚人口数据'),
        translateDisplayNames: jest.fn().mockResolvedValue({}),
      } as never,
      {
        ensureFullText: jest.fn((sources: SourceEntity[]) =>
          Promise.resolve(sources),
        ),
      } as never,
      {
        hydrateSources: jest.fn((sources: SourceEntity[]) =>
          Promise.resolve(sources),
        ),
      } as never,
    );

    return {
      service,
      input,
      original,
      create,
      findFirst,
      source,
      indicator,
      findIndicators,
    };
  }

  it.each(['same-name-codes', 'numeric-codes'])(
    'keeps catalog identity for %s when another series has more observations',
    async (kind) => {
      const { service, input, source, indicator, findIndicators } =
        populationAnalysis();
      const catalogs = [
        { ...indicator, id: 'people', code: '101', unit: '人' },
        { ...indicator, id: 'scaled', code: '102', unit: '万人' },
      ];
      findIndicators.mockResolvedValue(catalogs);
      source.structuredData = [
        { entity: 'Australia', code: '101', value: 10, unit: '人' },
        { entity: 'Australia', code: '102', value: 20, unit: '万人' },
        { entity: 'Canada', code: '102', value: 30, unit: '万人' },
      ].map(({ code, ...row }) => ({
        ...row,
        year: 2023,
        indicatorCode: kind === 'numeric-codes' ? Number(code) : code,
        ...(kind === 'same-name-codes' ? { indicator: indicator.name } : {}),
      }));
      const result = await service.create('user-1', {
        ...input,
        indicatorIds: catalogs.map((item) => item.id),
      });
      expect(result.observations).toHaveLength(3);
      expect(result.observations.map((item) => item.indicatorId)).toEqual([
        'people',
        'scaled',
        'scaled',
      ]);
      expect(result.preferredIndicatorIds).toEqual(['people', 'scaled']);
    },
  );

  it('uses a current cache hit only for ordinary requests, never for explicit recovery', async () => {
    const { service, input, original, create, findFirst } =
      populationAnalysis();
    const snapshot = structuredClone(original);
    const cached = {
      ...original,
      id: 'matching-ready',
      resultJson: {
        ...original.resultJson,
        pipelineVersion: 19,
        observations: [{ value: 0 }],
        summary: [],
      },
    };
    findFirst.mockImplementation(({ where }: { where: { id?: string } }) =>
      Promise.resolve(where.id === original.id ? original : cached),
    );
    expect((await service.create('user-1', input)).id).toBe(cached.id);
    expect(create).not.toHaveBeenCalled();
    const fresh = await service.create('user-1', {
      ...input,
      reextractFromSessionId: original.id,
    });
    expect(findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: original.id, userId: 'user-1' } }),
    );
    expect(fresh.id).toBe('fresh-analysis');
    expect(create).toHaveBeenCalledTimes(1);
    await service.create('user-1', {
      ...input,
      reextractFromSessionId: original.id,
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(original).toEqual(snapshot);
  });

  it('requires an accessible original session even when the run belongs to the caller', async () => {
    const { service, input, create, findFirst } = populationAnalysis();
    findFirst.mockResolvedValue(null);
    await expect(
      service.create('user-1', { ...input, reextractFromSessionId: 'other' }),
    ).rejects.toMatchObject({ status: 404 });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'other', userId: 'user-1' } }),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    { resultJson: { runId: 'different-run' } },
    { resultJson: { query: 'different question' } },
    { selectedSourceIds: ['different-source'] },
    { selectedIndicatorIds: ['different-indicator'] },
    { resultJson: { coverage: { status: 'unavailable' } } },
    { resultJson: { tableMapping: { sourceId: 'australia' } } },
    { resultJson: { pipelineVersion: 19, observations: [{ value: 0 }] } },
  ])('rejects an ineligible or mismatched original %j', async (patch) => {
    const { service, input, original, create, findFirst } =
      populationAnalysis();
    findFirst.mockResolvedValue({
      ...original,
      ...patch,
      resultJson: { ...original.resultJson, ...patch.resultJson },
    });
    await expect(
      service.create('user-1', {
        ...input,
        reextractFromSessionId: original.id,
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(create).not.toHaveBeenCalled();
  });

  it('reports countries without observations and refreshes a prior ready analysis', async () => {
    const { service, input, create } = populationAnalysis();
    const result = await service.create('user-1', input);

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

  it.each([
    { cachedVersion: null, catalogUnit: null },
    { cachedVersion: 15, catalogUnit: null },
    { cachedVersion: 18, catalogUnit: null },
    { cachedVersion: 16, catalogUnit: 'people' },
    { cachedVersion: 16, catalogUnit: 'percent' },
    { cachedVersion: 16, catalogUnit: 'ratio' },
  ])(
    'keeps model-layout categories distinct with cached version $cachedVersion and catalog unit $catalogUnit',
    async ({ cachedVersion, catalogUnit }) => {
      const hasCatalog = catalogUnit !== null;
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
            value: 25 + sheet + entityIndex + index / 100,
            unit: 'percent',
            extractionMethod: 'model_layout',
            citation: {
              valueRef: `sheet:${sheet}:r${entityIndex + 2}:c${index + 11}`,
              rawValue: String(25 + sheet + entityIndex + index / 100),
            },
          })),
        ),
      );
      const catalog = {
        id: 'urbanization-catalog',
        code: 'degree_of_urbanization',
        name: '城市化程度',
        unit: catalogUnit ?? 'percent',
        definition: 'Population share by degree of urbanization',
        aliases: [],
      };
      const source: SourceEntity = {
        id: 'model-workbook',
        origin: hasCatalog ? 'exa' : 'local',
        storageType: 'structured',
        title: 'Official workbook',
        sourceUrl: null,
        createdAt: new Date().toISOString(),
        mimeType: 'application/json',
        excerpt: '',
        textContent: '',
        recordCount: rows.length,
        metadata: {
          provider: 'site-navigation',
          format: 'model-layout',
          ...(hasCatalog
            ? {
                researchSourcePlan: {
                  translations: [
                    { zh: '城市化程度', en: 'Degree of Urbanization' },
                  ],
                },
              }
            : {}),
        },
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
          indicator: {
            findMany: jest.fn(({ where }: { where: Record<string, unknown> }) =>
              Promise.resolve(!hasCatalog || 'code' in where ? [] : [catalog]),
            ),
          },
        } as never,
        { getSourcesByIds: jest.fn().mockResolvedValue([source]) } as never,
        {
          resolveAccessibleKnowledgeIds: jest.fn().mockResolvedValue(new Set()),
        } as never,
        {
          summarizeAnalysis: jest.fn().mockResolvedValue(''),
          translateDisplayNames: jest.fn().mockResolvedValue({}),
        } as never,
        {
          ensureFullText: jest.fn((sources: SourceEntity[]) =>
            Promise.resolve(sources),
          ),
        } as never,
        {
          hydrateSources: jest.fn((sources: SourceEntity[]) =>
            Promise.resolve(sources),
          ),
        } as never,
      );
      const result = await service.create('user-1', {
        runId: 'run',
        query,
        sourceIds: [source.id],
      });
      expect(result.rows).toHaveLength(852);
      expect(result.observations).toHaveLength(852);
      expect(result.summary).toHaveLength(852);
      if (!hasCatalog) {
        expect(result.warnings.join('\n')).toContain('指标 城市化程度');
        expect(result.warnings.join('\n')).not.toContain('指标 （未识别）');
      }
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
      if (hasCatalog) {
        const nativeSeriesId = result.observations.find(
          (item) => item.category === 'Rural',
        )?.indicatorId;
        expect(nativeSeriesId).toBeDefined();
        expect(result.preferredIndicatorIds).toEqual([nativeSeriesId]);
        expect(result.preferredIndicatorIds).not.toContain(catalog.id);
      }
      expect(result.pipelineVersion).toBe(19);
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

  it('shows nonconvertible layout values as a separate native-unit series and deduplicates display countries', async () => {
    const query = '美国 货物出口额 2020-2021';
    const native = '[Millions of dollars, months seasonally adjusted]';
    const source: SourceEntity = {
      id: 'table',
      origin: 'exa',
      storageType: 'structured',
      title: 'Annual series',
      sourceUrl: 'https://stats.example.org/annual.xlsx',
      createdAt: new Date().toISOString(),
      mimeType: 'application/json',
      textContent: '',
      excerpt: '',
      recordCount: 4,
      metadata: { provider: 'site-navigation', format: 'model-layout' },
      structuredData: [native, '百万美元', '$', native].map((unit, i) => ({
        entity: 'United States',
        year: i === 3 ? 2019 : 2020 + (i % 2),
        indicator: '货物出口额',
        indicatorCode: 'requested_0',
        value: 120 + i,
        unit,
        extractionMethod: 'model_layout',
        unitAmbiguous: i === 2,
        citation: { valueRef: `sheet:0:r${i + 1}:c3` },
      })),
    };
    const catalog = {
      id: 'catalog',
      code: 'goods_exports',
      name: '货物出口额',
      unit: '万亿美元',
      definition: '',
      aliases: [],
    };
    const service = new AnalysisSessionService(
      {
        researchRun: {
          findFirst: jest.fn().mockResolvedValue({
            query,
            sourceIds: [source.id],
            filters: {},
            resultJson: {
              plan: {
                entities: ['美国', 'United States'],
                indicators: ['货物出口额'],
              },
            },
          }),
        },
        analysisSession: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest
            .fn()
            .mockResolvedValue({ id: 'analysis', createdAt: new Date() }),
        },
        indicator: { findMany: jest.fn().mockResolvedValue([catalog]) },
      } as never,
      { getSourcesByIds: jest.fn().mockResolvedValue([source]) } as never,
      {
        resolveAccessibleKnowledgeIds: jest.fn().mockResolvedValue(new Set()),
      } as never,
      {
        summarizeAnalysis: jest.fn().mockResolvedValue(''),
        translateDisplayNames: jest.fn().mockResolvedValue({}),
      } as never,
      {
        ensureFullText: jest.fn((sources: SourceEntity[]) =>
          Promise.resolve(sources),
        ),
      } as never,
      {
        hydrateSources: jest.fn((sources: SourceEntity[]) =>
          Promise.resolve(sources),
        ),
      } as never,
    );
    const result = await service.create('user', {
      runId: 'run',
      query,
      sourceIds: [source.id],
    });
    expect(result.observations).toHaveLength(2);
    expect(result.observations[0]).toMatchObject({
      value: 120,
      unit: native,
      citation: { evidence: { valueRef: 'sheet:0:r1:c3' } },
    });
    expect(result.observations[0].indicatorId).not.toBe(catalog.id);
    expect(result.observations[1]).toMatchObject({
      value: 0.000121,
      unit: '万亿美元',
      indicatorId: catalog.id,
    });
    expect(result.rows.find((row) => row.year === 2021)).toMatchObject({
      value: 0.000121,
      unit: '万亿美元',
    });
    expect(result.preferredIndicatorIds).toContain(catalog.id);
    expect(result.queryDimensions?.entities).toEqual(['美国']);
    expect(
      result.visualDatasets?.flatMap((dataset) =>
        dataset.points.map((point) => point.value),
      ),
    ).toContain(120);
    expect(result.warnings.join(' ')).toContain('原单位');
    expect(result.warnings.join(' ')).not.toContain('暂未形成结构化观测');
  });

  it.each([
    { frequency: 'annual', periods: ['2020', '2021'], category: '' },
    {
      frequency: 'annual',
      periods: ['2020', '2021'],
      category: '',
      inputPeriods: ['', '  '],
    },
    {
      frequency: 'annual',
      periods: ['2020', '2021'],
      category: '',
      inputPeriods: [null, { unavailable: true }],
    },
    {
      frequency: 'annual',
      periods: ['2020', '2021'],
      category: '',
      inputPeriods: ['Not available', false],
    },
    {
      frequency: 'annual',
      periods: ['2020', '2021'],
      category: '',
      inputPeriods: ['2020-Q4', '2021-Q4'],
      yearEnd: true,
    },
    { frequency: 'quarterly', periods: ['2020-Q1', '2020-Q2'], category: '' },
    { frequency: 'monthly', periods: ['2020-01', '2020-02'], category: '' },
    {
      frequency: 'monthly',
      periods: ['2020-01', '2020-02'],
      category: 'Goods',
    },
    {
      frequency: 'monthly',
      periods: ['2020-01', '2020-02'],
      category: 'Goods',
      origin: 'upload',
    },
  ])(
    'selects the populated native-unit series and preserves $frequency periods ($category, $origin, $inputPeriods)',
    async ({ frequency, periods, category, inputPeriods, yearEnd, origin }) => {
      const query = `美国货物出口额 ${frequency === 'quarterly' ? '季度' : frequency === 'monthly' ? '月度' : '年度'}数据 2020-2021`;
      const nativeUnit = '[Millions of dollars, months seasonally adjusted]';
      const catalog = {
        id: 'goods-exports',
        code: 'goods_exports',
        name: '货物出口额',
        unit: '万亿美元',
        definition: '',
        aliases: [],
      };
      const source: SourceEntity = {
        id: 'native-trade-source',
        origin: origin === 'upload' ? 'upload' : 'exa',
        storageType: 'structured',
        title: 'Official trade table',
        sourceUrl: 'https://stats.example.org/trade.xlsx',
        createdAt: new Date().toISOString(),
        mimeType: 'application/json',
        excerpt: '',
        textContent: '',
        recordCount: 2,
        metadata: {
          provider: 'site-navigation',
          format: 'model-layout',
          researchSourcePlan: {
            translations: [{ zh: '货物出口额', en: 'Goods Exports' }],
          },
        },
        structuredData: periods.map((period, index) => ({
          entity: 'United States',
          indicator: 'Goods Exports',
          indicatorCode: 'requested_0',
          year: Number(period.slice(0, 4)),
          period: inputPeriods ? inputPeriods[index] : period,
          frequency: yearEnd ? 'quarterly' : frequency,
          ...(yearEnd
            ? {
                periodSelection: 'year_end_stock',
                sourcePeriod: inputPeriods?.[index],
              }
            : {}),
          ...(category ? { category } : {}),
          value: 120 + index,
          unit: nativeUnit,
          extractionMethod: 'model_layout',
          citation: { valueRef: `sheet:0:r${index + 2}:c3` },
        })),
      };
      const service = new AnalysisSessionService(
        {
          researchRun: {
            findFirst: jest.fn().mockResolvedValue({
              query,
              sourceIds: [source.id],
              filters: { indicators: ['货物出口额'] },
              resultJson: {},
            }),
          },
          analysisSession: {
            findFirst: jest.fn().mockResolvedValue(null),
            create: jest
              .fn()
              .mockResolvedValue({ id: 'analysis', createdAt: new Date() }),
          },
          indicator: {
            findMany: jest.fn(({ where }: { where: Record<string, unknown> }) =>
              Promise.resolve('code' in where ? [] : [catalog]),
            ),
          },
        } as never,
        { getSourcesByIds: jest.fn().mockResolvedValue([source]) } as never,
        {
          resolveAccessibleKnowledgeIds: jest.fn().mockResolvedValue(new Set()),
        } as never,
        {
          summarizeAnalysis: jest.fn().mockResolvedValue(''),
          translateDisplayNames: jest.fn().mockResolvedValue({}),
        } as never,
        {
          ensureFullText: jest.fn((sources: SourceEntity[]) =>
            Promise.resolve(sources),
          ),
        } as never,
        {
          hydrateSources: jest.fn((sources: SourceEntity[]) =>
            Promise.resolve(sources),
          ),
        } as never,
      );

      const result = await service.create('user-1', {
        runId: 'run-native',
        query,
        sourceIds: [source.id],
      });

      expect(result.observations).toHaveLength(2);
      expect(result.observations.every((row) => row.unit === nativeUnit)).toBe(
        true,
      );
      expect(result.preferredIndicatorIds).toEqual([
        result.observations[0].indicatorId,
      ]);
      expect(result.observations.map((row) => row.period)).toEqual(periods);
      expect(result.queryDimensions.periods).toEqual(periods);
      expect(result.warnings.join(' ')).not.toContain('与问题要求的');
    },
  );

  it.each([
    {
      terms: ['货物出口额', 'Goods Exports', 'Exports', 'trade'],
      explicit: [],
    },
    { terms: ['Exports', 'trade'], explicit: [] },
    {
      terms: ['货物出口额', 'Goods Exports', 'Exports', 'trade'],
      explicit: ['Imports'],
    },
  ])(
    'reuses grounded saved metrics while respecting explicit scope $explicit with $terms',
    async ({ terms, explicit }) => {
      const query = 'United States Goods Exports 2020';
      const catalog = {
        id: 'goods-exports',
        code: 'goods_exports',
        name: '货物出口额',
        unit: 'USD',
        definition: '',
        aliases: [],
      };
      const source: SourceEntity = {
        id: 'trade-source',
        origin: 'exa',
        storageType: 'structured',
        title: 'Official trade table',
        sourceUrl: 'https://stats.example.org/trade.xlsx',
        createdAt: new Date().toISOString(),
        mimeType: 'application/json',
        excerpt: '',
        textContent: '',
        recordCount: 3,
        metadata: {
          researchSourcePlan: {
            translations: [{ zh: '货物出口额', en: 'Goods Exports' }],
          },
          researchRequestedMetrics: ['货物出口额'],
          researchDiscovery: {
            metrics: ['Exports', 'trade'],
            entities: ['United States'],
            metricMappings: [{ code: 'goods_exports', name: '货物出口额' }],
            dataNeeds: [],
            websites: [],
          },
        },
        structuredData: [
          {
            entity: 'United States',
            indicator: 'Goods Exports',
            indicatorCode: 'requested_0',
            year: 2020,
            value: 10,
            unit: 'USD',
          },
          {
            entity: 'United States',
            indicator: 'Exports',
            year: 2020,
            value: 100,
            unit: 'USD',
          },
          {
            entity: 'United States',
            indicator: 'trade',
            year: 2020,
            value: 1000,
            unit: 'USD',
          },
        ],
      };
      const service = new AnalysisSessionService(
        {
          researchRun: {
            findFirst: jest.fn().mockResolvedValue({
              query,
              sourceIds: [source.id],
              filters: { indicators: explicit },
              resultJson: {
                plan: {
                  entities: ['United States'],
                  indicators: terms,
                  timeRanges: ['2020'],
                },
              },
            }),
          },
          analysisSession: {
            findFirst: jest.fn().mockResolvedValue(null),
            create: jest
              .fn()
              .mockResolvedValue({ id: 'analysis', createdAt: new Date() }),
          },
          indicator: {
            findMany: jest.fn(({ where }: { where: Record<string, unknown> }) =>
              Promise.resolve('code' in where ? [] : [catalog]),
            ),
          },
        } as never,
        { getSourcesByIds: jest.fn().mockResolvedValue([source]) } as never,
        {
          resolveAccessibleKnowledgeIds: jest.fn().mockResolvedValue(new Set()),
        } as never,
        {
          summarizeAnalysis: jest.fn().mockResolvedValue(''),
          translateDisplayNames: jest.fn().mockResolvedValue({}),
        } as never,
        {
          ensureFullText: jest.fn((sources: SourceEntity[]) =>
            Promise.resolve(sources),
          ),
        } as never,
        {
          hydrateSources: jest.fn((sources: SourceEntity[]) =>
            Promise.resolve(sources),
          ),
        } as never,
      );

      const result = await service.create('user-1', {
        runId: 'run-1',
        query,
        sourceIds: [source.id],
      });

      if (explicit.length) {
        expect(result.observations).toEqual([]);
      } else {
        expect(result.observations).toHaveLength(1);
        expect(result.observations[0]).toMatchObject({
          indicatorCode: 'goods_exports',
          value: 10,
          period: '2020',
        });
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
      {
        ensureFullText: jest.fn((sources: SourceEntity[]) =>
          Promise.resolve(sources),
        ),
      } as never,
      {
        hydrateSources: jest.fn((sources: SourceEntity[]) =>
          Promise.resolve(sources),
        ),
      } as never,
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
