/* Read-only live acceptance: use configured model; no database writes. */
require('reflect-metadata');
const ExcelJS = require('exceljs');
const { ConfigService } = require('@nestjs/config');
const {
  DeepSeekChatService,
} = require('../src/infrastructure/ai/deepseek-chat.service');
const {
  AdaptiveDataExtractionService,
} = require('../src/research/adaptive-data-extraction.service');
const {
  workbookDataDocument,
} = require('../src/research/adaptive-data-document');
const {
  SiteDataDiscoveryService,
} = require('../src/research/site-data-discovery.service');
const {
  DocumentParserService,
} = require('../src/research/document-parser.service');
const { selectScopedRows } = require('../src/research/structured-coverage');
const {
  AnalysisSessionService,
} = require('../src/modules/analysis/analysis-session.service');

const query =
  '从联合国网站查找中国、美国、印度的城市化程度（Degree of Urbanization）数据1950-2020';
const periods = Array.from({ length: 71 }, (_, i) => String(1950 + i));
const context = {
  metricCodes: [{ code: 'requested_0', label: '城市化程度' }],
  entityCodes: [
    { code: 'CHN', name: '中国' },
    { code: 'USA', name: '美国' },
    { code: 'IND', name: '印度' },
  ],
  periods,
};

function scoped(rows) {
  return selectScopedRows(rows, {
    originalQuery: query,
    searchQuery: query,
    entities: ['中国', '美国', '印度'],
    metrics: ['城市化程度'],
    periods,
    mustTerms: [],
    preferredIndicatorCodes: [],
    intent: 'metric_query',
    confidence: 1,
  });
}

function validate(rows) {
  const counts = Object.fromEntries(
    context.entityCodes.map(({ code }) => [
      code,
      rows.filter((row) => row.entityCode === code).length,
    ]),
  );
  const keys = new Set(
    rows.map((row) => `${row.entityCode}:${row.year}:${row.category}`),
  );
  const valid =
    rows.length === 852 &&
    keys.size === 852 &&
    Object.values(counts).every((count) => count === 284) &&
    rows.every(
      (row) =>
        row.year >= 1950 &&
        row.year <= 2020 &&
        row.unit === 'percent' &&
        Number.isFinite(row.value) &&
        /^sheet:\d+:r\d+:c\d+$/.test(row.citation?.valueRef ?? '') &&
        Number(row.citation.rawValue) === row.value,
    ) &&
    ['Rural', 'Towns', 'Cities', 'Cities and Towns'].every(
      (category) =>
        rows.filter((row) => row.category === category).length === 213,
    );
  console.log(
    JSON.stringify({ validation: { valid, counts, uniqueRows: keys.size } }),
  );
  if (!valid) process.exitCode = 1;
}

async function validateAnalysis(rows) {
  // Exercise the real analysis pipeline with in-memory repositories. This does
  // not validate HTTP, authentication, database persistence, or browser rendering.
  const source = {
    id: 'live-probe',
    origin: 'local',
    storageType: 'structured',
    title: 'Live official workbook',
    sourceUrl: null,
    createdAt: new Date().toISOString(),
    mimeType: 'application/json',
    excerpt: '',
    textContent: '',
    recordCount: rows.length,
    structuredData: rows,
    metadata: { provider: 'site-navigation', format: 'model-layout' },
  };
  const service = new AnalysisSessionService(
    {
      researchRun: {
        findFirst: async () => ({
          query,
          sourceIds: [source.id],
          filters: { indicators: ['城市化程度'] },
          resultJson: {},
        }),
      },
      analysisSession: {
        findFirst: async () => null,
        create: async () => ({ id: 'probe-analysis', createdAt: new Date() }),
      },
      indicator: { findMany: async () => [] },
    },
    { getSourcesByIds: async () => [source] },
    { resolveAccessibleKnowledgeIds: async () => new Set() },
    {
      summarizeAnalysis: async () => '',
      translateDisplayNames: async () => ({}),
    },
    { ensureFullText: async (sources) => sources },
    { hydrateSources: async (sources) => sources },
  );
  const result = await service.create('probe-user', {
    runId: 'probe-run',
    query,
    sourceIds: [source.id],
  });
  const valid =
    result.status === 'ready' &&
    result.observations.length === 852 &&
    result.summary.length === 852 &&
    result.visualDatasets.length === 4 &&
    result.visualDatasets.every(
      (dataset) =>
        dataset.points.length === 213 &&
        dataset.points.every(
          (point) => !point.conflict && point.value !== null,
        ),
    ) &&
    result.observations.every(
      (row, index) =>
        row.value === rows[index].value &&
        row.category === rows[index].category &&
        row.citation.evidence.valueRef === rows[index].citation.valueRef,
    );
  console.log(
    JSON.stringify({
      analysisValidation: {
        valid,
        status: result.status,
        rows: result.rows.length,
        observations: result.observations.length,
        summary: result.summary.length,
      },
    }),
  );
  if (!valid) process.exitCode = 1;
}

async function main() {
  const chat = new DeepSeekChatService(new ConfigService(process.env), {
    record() {},
  });
  if (process.argv[2] === '--discover') {
    const adaptive = new AdaptiveDataExtractionService(chat);
    const discovery = new SiteDataDiscoveryService(
      new DocumentParserService({
        extract: async () => {
          throw new Error('PDF outside this probe');
        },
      }),
      new ConfigService(process.env),
      adaptive,
    );
    const sources = await discovery.discover(
      [{ sourceUrl: 'https://population.un.org/wup/downloads/' }],
      query,
      { structuredIntent: true, context, adaptiveBudget: { calls: 8 } },
    );
    const rows = sources.flatMap((source) =>
      Array.isArray(source.structuredData) ? source.structuredData : [],
    );
    const result = scoped(rows);
    console.log(
      JSON.stringify({
        sources: sources.map((source) => ({
          sourceUrl: source.sourceUrl,
          title: source.title,
          recordCount: source.recordCount,
          diagnostic: source.metadata?.adaptiveExtraction,
        })),
        scopedRows: result.length,
        categories: [...new Set(result.map((row) => row.category))],
        sample: result.slice(0, 2),
      }),
    );
    validate(result);
    await validateAnalysis(result);
    return;
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(process.argv[2]);
  const original = chat.planDataDocument.bind(chat);
  chat.planDataDocument = async (...args) => {
    const plan = await original(...args);
    console.log(JSON.stringify({ stage: 'model_plan', plan }));
    return plan;
  };
  const result = await new AdaptiveDataExtractionService(chat).analyze(
    workbookDataDocument(workbook),
    query,
    context,
    Date.now() + 120000,
    { calls: 2 },
  );
  const rows = scoped(result.rows);
  console.log(
    JSON.stringify({
      diagnostic: result.diagnostic,
      scopedRows: rows.length,
      categories: [...new Set(rows.map((row) => row.category))],
      sample: rows.slice(0, 2),
    }),
  );
  validate(rows);
}

main().catch(() => {
  console.error('Live acceptance failed');
  process.exitCode = 1;
});
