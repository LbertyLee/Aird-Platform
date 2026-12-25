import { readFile } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { ConfigService } from '@nestjs/config';
import { parse } from 'csv-parse/sync';
import {
  BEA_STATE_GDP_URL,
  US_STATE_NAMES,
  isBeaStateGdpGrowthQuery,
  parseBeaStateGdpGrowth,
} from './bea-state-gdp';
import { SiteDataDiscoveryService } from './site-data-discovery.service';
import { DocumentParserService } from './document-parser.service';
import {
  checkStructuredCoverage,
  selectScopedRows,
} from './structured-coverage';
import {
  buildResearchQueryPlan,
  buildResearchQueryPlanLite,
} from '../modules/search/research-query-plan';
import { normalizeFilters } from '../modules/search/search-normalization';
import { ResearchPlanningGraphService } from '../modules/search/research-planning-graph.service';
import { AiQueryService } from '../modules/ai-query/ai-query.service';
import { EvidenceService } from '../modules/ai-query/evidence.service';
import { ExternalSearchService } from '../modules/external-search/external-search.service';
import { SearchOrchestratorService } from '../modules/search/search-orchestrator.service';
import { inferAnnualRequirements } from './annual-requirements';
import { AnalysisSessionService } from '../modules/analysis/analysis-session.service';
import type { SourceEntity } from './research.types';
import type { SemanticResolution } from '../modules/semantic/semantic.types';

jest.mock('../infrastructure/milvus/milvus.service', () => ({
  MilvusService: class MockMilvusService {},
}));

const query =
  '从美国经济分析局网站(BEA)查找美国各个州的GDP增长年度数据(2000-2025)';

it.each([
  '从BEA查询美国各州名义GDP增长2000-2025',
  '从BEA查询美国各州季度GDP增长2000-2025',
  '美国各州GDP总量2000-2025',
  '中国各省GDP增长2000-2025',
])(
  'leaves other metrics and frequencies to their existing routes: %s',
  (text) => {
    expect(isBeaStateGdpGrowthQuery(text)).toBe(false);
  },
);

it('discovers the official ZIP and retains all 50 states and 26 years through normal scoping', async () => {
  const archive = await readFile(
    path.resolve(__dirname, '../../../../artifacts/bea-state-gdp/SAGDP.zip'),
  );
  const service = new SiteDataDiscoveryService(
    new DocumentParserService({} as never),
    new ConfigService({ SITE_DISCOVERY_MODEL_ENABLED: 'false' }),
  );
  jest.spyOn(service as never, 'fetchBytes').mockImplementation((async (
    url: string,
  ) =>
    url === BEA_STATE_GDP_URL
      ? {
          buffer: archive,
          headers: new Headers({ 'content-type': 'application/zip' }),
        }
      : undefined) as never);
  const plan = buildResearchQueryPlan({
    originalQuery: query,
    optimizedQuery: 'US states real GDP growth 2000-2025',
    filters: normalizeFilters(),
    resolution: {
      metrics: [],
      entities: [],
      concepts: [],
      dimensions: [],
      time: { type: 'RANGE', start: '2000', end: '2025' },
      confidence: 1,
      intent: 'metric_query',
      discovery: {
        metrics: ['GDP实际增速', 'GDP增长', 'GDP growth', 'state GDP'],
        entities: ['美国各州', 'US states', '美国'],
        dataNeeds: [],
        websites: [],
      },
    },
  });
  expect(plan.regions).toEqual(US_STATE_NAMES);
  const sources = await service.discover(
    [{ sourceUrl: 'https://www.bea.gov/data/gdp/gdp-state' }],
    query,
    {
      structuredIntent: true,
      context: {
        ...plan,
        entityCodes: US_STATE_NAMES.map((name) => ({ code: name, name })),
        metricCodes: [{ code: 'bea_sagdp11_growth', label: 'GDP实际增速' }],
      },
    },
  );
  expect(service['fetchBytes']).toHaveBeenCalledTimes(1);
  expect(sources).toHaveLength(1);
  expect(sources[0].metadata?.format).toBe('bea-sagdp11');
  const scoped = selectScopedRows(sources[0].structuredData, plan);
  expect(scoped).toHaveLength(1300);
  expect(checkStructuredCoverage(sources, plan)).toEqual({
    complete: true,
    gaps: [],
  });
  expect(selectScopedRows(scoped, plan)).toEqual(scoped);
  expect(scoped).toContainEqual(
    expect.objectContaining({ entity: 'Alabama', year: 2000, value: 1.3 }),
  );
  expect(scoped).not.toContainEqual(
    expect.objectContaining({ entity: 'District of Columbia' }),
  );
  expect(
    scoped.every(
      (row) => row.sourceArchiveEntry === 'SAGDP11__ALL_AREAS_1998_2025.csv',
    ),
  ).toBe(true);
  // An independently extracted, committed table supplies the source-value oracle.
  const oracle = parse(
    await readFile(
      path.resolve(
        __dirname,
        '../../../../artifacts/bea-state-gdp/state-real-gdp-growth-2000-2025.csv',
      ),
    ),
    { columns: true, bom: true },
  );
  const values = new Map(
    oracle.map((row: Record<string, string>) => [
      `${row.state}:${row.year}`,
      Number(row.value),
    ]),
  );
  for (const row of scoped)
    expect(row.value).toBe(values.get(`${row.entity}:${row.year}`));
  const lite = buildResearchQueryPlanLite(query);
  expect(selectScopedRows(scoped, lite)).toHaveLength(1300);
  expect(inferAnnualRequirements(query)).toBeUndefined();
  expect(
    inferAnnualRequirements(query.replace('GDP增长', 'GDP增长率')),
  ).toBeUndefined();
}, 30_000);

it('returns the official dataset through planning, AI query evidence and the external search response', async () => {
  const archive = await readFile(
    path.resolve(__dirname, '../../../../artifacts/bea-state-gdp/SAGDP.zip'),
  );
  const discovery = new SiteDataDiscoveryService(
    new DocumentParserService({} as never),
    new ConfigService({ SITE_DISCOVERY_MODEL_ENABLED: 'false' }),
  );
  jest.spyOn(discovery as never, 'fetchBytes').mockImplementation((async (
    url: string,
  ) =>
    url === BEA_STATE_GDP_URL
      ? {
          buffer: archive,
          headers: new Headers({ 'content-type': 'application/zip' }),
        }
      : undefined) as never);
  const records: Array<{
    id: string;
    metadataJson: unknown;
    content: string;
    score: number;
  }> = [];
  const prisma = {
    dataset: { findMany: jest.fn().mockResolvedValue([]) },
    aiQuery: {
      create: jest.fn().mockResolvedValue({ id: 'bea-query' }),
      update: jest.fn().mockResolvedValue({}),
    },
    semanticQuery: { create: jest.fn().mockResolvedValue({}) },
    queryEvidence: {
      findMany: jest.fn(async () => records),
      create: jest.fn(
        async ({
          data,
        }: {
          data: {
            metadataJson: unknown;
            content: string;
            score: number;
          };
        }) => {
          const record = { id: `evidence-${records.length}`, ...data };
          records.push(record);
          return record;
        },
      ),
    },
  };
  const chat = {
    planResearchSources: jest.fn().mockResolvedValue({
      status: 'ready',
      intentSummary: query,
      sources: [],
      dataNeeds: [],
      allowDiscovery: false,
    }),
    evaluateResearchEvidence: jest.fn().mockResolvedValue({
      sufficient: true,
      reason: 'All requested observations are available',
      gaps: [],
      coveredNeeds: [],
      evidenceUrls: [BEA_STATE_GDP_URL],
    }),
    translateDisplayNames: jest.fn().mockResolvedValue({}),
  };
  const planning = new ResearchPlanningGraphService(
    {} as never,
    chat as never,
    prisma as never,
  );
  const resolution: SemanticResolution = {
    metrics: [],
    entities: [],
    dimensions: [],
    concepts: [],
    time: { type: 'RANGE', start: '2000', end: '2025' },
    confidence: 1,
    intent: 'metric_query',
    discovery: {
      metrics: ['GDP实际增速', 'GDP增长', 'GDP growth', 'state GDP'],
      entities: ['美国各州', 'US states', '美国'],
      dataNeeds: [],
      websites: [],
    },
  };
  const prepared = await planning.prepareSources(query, normalizeFilters(), {
    optimizedQuery: query,
    resolution,
  });
  expect(prepared.resolution.sourcePlan?.sources[0].websiteUrl).toBe(
    BEA_STATE_GDP_URL,
  );
  const exa = {
    configured: false,
    isConfigured: jest.fn().mockReturnValue(false),
  };
  const evidence = new EvidenceService(prisma as never);
  const savedEvidence = jest.spyOn(evidence, 'saveExternalEvidence');
  const ai = new AiQueryService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    evidence as never,
    chat as never,
    exa as never,
    new ConfigService(),
    planning,
    { getCriteria: () => undefined } as never,
    { retrieve: async () => [] } as never,
    discovery,
  );
  const repository = {
    createSource: jest.fn(async (input) => ({
      ...input,
      id: 'bea-source',
      createdAt: new Date().toISOString(),
      excerpt: '',
    })),
  };
  const external = new ExternalSearchService(
    ai,
    exa as never,
    prisma as never,
    repository as never,
  );
  const result = await external.search('test-user', query, undefined, {
    prepared,
    persistHistory: false,
    skipBranchAnswer: true,
  });
  expect(result.sources).toHaveLength(1);
  expect(result.sources[0].recordCount).toBe(1300);
  expect(result.sources[0].structuredData).toHaveLength(1300);
  expect(result.sources[0].sourceUrl).toBe(BEA_STATE_GDP_URL);
  expect(result.stages.some((stage) => stage.status === 'failed')).toBe(false);
  expect(savedEvidence).toHaveBeenCalledTimes(1);
  expect(chat.evaluateResearchEvidence).not.toHaveBeenCalled();
}, 30_000);

it('refreshes an empty cached response', async () => {
  const service = Object.create(
    SearchOrchestratorService.prototype,
  ) as SearchOrchestratorService;
  Object.assign(service, {
    redis: {
      get: jest
        .fn()
        .mockResolvedValue(JSON.stringify({ sources: [], cacheHit: true })),
    },
  });
  expect(await service['readCachedResult']('bea-query')).toBeNull();
});

it('retains every BEA observation when analysis restores a saved search plan', async () => {
  const archive = await readFile(
    path.resolve(__dirname, '../../../../artifacts/bea-state-gdp/SAGDP.zip'),
  );
  const input = await parseBeaStateGdpGrowth(archive, BEA_STATE_GDP_URL);
  const source = {
    ...input,
    id: 'bea-source',
    createdAt: new Date().toISOString(),
    excerpt: '',
  } as SourceEntity;
  const chat = {
    summarizeAnalysis: jest.fn().mockImplementation(() => new Promise(() => {})),
    translateDisplayNames: jest.fn().mockImplementation(() => new Promise(() => {})),
  };
  const discovery = { discover: jest.fn().mockResolvedValue([input]) };
  const service = new AnalysisSessionService(
    {
      researchRun: { findFirst: jest.fn().mockResolvedValue({
        query, sourceIds: [source.id], filters: {},
        resultJson: { plan: {
          countries: ['美国'], entities: ['美国各州', 'US states'],
          indicators: ['GDP实际增速', 'GDP增长', 'GDP growth', 'state GDP'],
          timeRanges: ['2000-2025'],
        } },
      }) },
      analysisSession: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'analysis', createdAt: new Date() }),
      },
      indicator: { findMany: jest.fn(async ({ where }) =>
        where.code || where.OR ? [] : [{
          id: 'nominal-gdp', code: 'gdp_current_usd', name: '国内生产总值(现价美元)',
          unit: '美元', aliases: [{ alias: 'GDP' }], definition: '',
        }],
      ) },
    } as never,
    { getSourcesByIds: jest.fn().mockResolvedValue([source]) } as never,
    { resolveAccessibleKnowledgeIds: jest.fn().mockResolvedValue(new Set()) } as never,
    chat as never,
    { ensureFullText: jest.fn(async (sources: SourceEntity[]) => sources) } as never,
    { hydrateSources: jest.fn(async (sources: SourceEntity[]) => sources) } as never,
    undefined,
    undefined,
    discovery as never,
  );
  const result = await service.create('user', { runId: 'run', query, sourceIds: [source.id] });
  expect(result.observations).toHaveLength(1300);
  expect(new Set(result.observations.map((row) => row.entity)).size).toBe(50);
  expect(result.observations.every((row) => row.unit === '%')).toBe(true);
  expect(result.status).toBe('ready');
  expect(result.queryDimensions.entities).toHaveLength(50);
  expect(result.sources).toHaveLength(1);
  expect(discovery.discover).not.toHaveBeenCalled();
  expect(chat.summarizeAnalysis).not.toHaveBeenCalled();
  expect(chat.translateDisplayNames).not.toHaveBeenCalled();
  expect(result.warnings.join(' ')).not.toContain('尚无可用观测');
}, 30_000);

it('keeps explicit geographic filters', () => {
  const plan = buildResearchQueryPlanLite(query, { regions: ['California'] });
  expect(plan.regions).toEqual(['California']);
});

it('rejects growth contributions, missing values and unrelated archive origins', async () => {
  const archive = new JSZip();
  archive.file(
    'SAGDP11__ALL_AREAS_2000_2025.csv',
    [
      'GeoFIPS,GeoName,TableName,LineCode,Description,Unit,2000,2025',
      '01000,Alabama,SAGDP11,1,All industry total,Percent change,1.3,(NA)',
      '01000,Alabama,SAGDP11,2,Private industries,Percentage points,7,8',
      '11000,District of Columbia,SAGDP11,1,All industry total,Percent change,9,10',
    ].join('\n'),
  );
  const buffer = await archive.generateAsync({ type: 'nodebuffer' });
  const result = await parseBeaStateGdpGrowth(buffer, BEA_STATE_GDP_URL);
  expect(result?.recordCount).toBe(1);
  expect(
    await parseBeaStateGdpGrowth(buffer, 'https://example.org/SAGDP.zip'),
  ).toBeUndefined();
});
