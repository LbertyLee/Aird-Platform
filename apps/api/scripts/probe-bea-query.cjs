/* Read-only live acceptance; credentials are supplied only through the environment. */
require('reflect-metadata');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { ConfigService } = require('@nestjs/config');
const {
  DeepSeekChatService,
} = require('../src/infrastructure/ai/deepseek-chat.service');
const {
  LlmUsageMeterService,
} = require('../src/infrastructure/ai/llm-usage-meter.service');
const {
  AdaptiveDataExtractionService,
} = require('../src/research/adaptive-data-extraction.service');
const {
  workbookDataDocument,
  documentEvidence,
} = require('../src/research/adaptive-data-document');
const { selectScopedRows } = require('../src/research/structured-coverage');
const {
  AnalysisSessionService,
} = require('../src/modules/analysis/analysis-session.service');

let validationStage = 'startup';
const query =
  '从美国经济分析局网站（BEA.gov）查找美国进出口贸易年度数据1980-2025';
const periods = Array.from({ length: 46 }, (_, i) => String(1980 + i));
const context = {
  intent: 'metric_query',
  metrics: ['出口额', '进口额'],
  periods,
  metricCodes: [
    { code: 'exports', label: '出口额' },
    { code: 'imports', label: '进口额' },
  ],
  entityCodes: [{ code: 'USA', name: '美国' }],
};
async function validateAnalysis(rows) {
  // Real analysis service with memory repositories: excludes HTTP/auth/DB/browser validation.
  const source = {
    id: 'bea-live-probe',
    origin: 'local',
    storageType: 'structured',
    title: 'U.S. International Trade in Goods and Services',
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
          filters: { indicators: context.metrics },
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
  assert.equal(result.status, 'ready');
  assert.equal(result.observations.length, 92);
  assert.equal(result.summary.length, 92);
  assert.equal(result.visualDatasets.length, 2);
  assert(
    result.visualDatasets.every(
      (dataset) =>
        dataset.points.length === 46 &&
        dataset.points.every(
          (point) => !point.conflict && point.value !== null,
        ),
    ),
  );
  assert(
    result.observations.every(
      (row, index) =>
        row.value === rows[index].value &&
        row.citation.evidence.valueRef === rows[index].citation.valueRef,
    ),
  );
  console.log(
    JSON.stringify({
      analysisValidation: {
        status: result.status,
        observations: result.observations.length,
        datasets: result.visualDatasets.length,
      },
    }),
  );
}
async function main() {
  const url = process.argv[2];
  assert(url && new URL(url).hostname === 'www.bea.gov');
  const response = await fetch(url);
  assert(response.ok, `Official workbook HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const evidence = documentEvidence(workbookDataDocument(workbook));
  const chat = new DeepSeekChatService(
    new ConfigService(process.env),
    new LlmUsageMeterService(),
  );
  const planDataDocument = chat.planDataDocument.bind(chat);
  chat.planDataDocument = async (...args) => {
    const started = Date.now();
    try {
      return await planDataDocument(...args);
    } catch (error) {
      // Report only a fixed error category and HTTP status, never API messages.
      const name = error?.constructor?.name;
      const category = [
        'APIConnectionTimeoutError',
        'APIConnectionError',
        'AuthenticationError',
        'PermissionDeniedError',
        'RateLimitError',
        'BadRequestError',
        'InternalServerError',
        'SyntaxError',
      ].includes(name)
        ? name
        : 'OtherError';
      const status =
        Number.isInteger(error?.status) &&
        error.status >= 400 &&
        error.status <= 599
          ? error.status
          : undefined;
      console.log(
        JSON.stringify({
          modelFailure: { category, status, elapsedMs: Date.now() - started },
        }),
      );
      throw error;
    }
  };
  const adaptive = new AdaptiveDataExtractionService(chat);
  const result = await adaptive.fromBuffer(
    buffer,
    new URL(url).pathname.split('/').pop(),
    response.headers.get('content-type'),
    url,
    query,
    context,
    Date.now() + 180000,
    { calls: 3 },
    'U.S. International Trade in Goods and Services, 1960-present',
  );
  const rows = selectScopedRows(result?.rows, {
    originalQuery: query,
    searchQuery: query,
    entities: ['美国'],
    metrics: context.metrics,
    periods,
    mustTerms: [],
    preferredIndicatorCodes: [],
    intent: 'metric_query',
    confidence: 1,
  });
  console.log(
    JSON.stringify({
      diagnostic: result?.diagnostic,
      extractedRows: result?.rows.length,
      scopedRows: rows.length,
    }),
  );
  validationStage = 'scoped-count';
  assert.equal(rows.length, 92);
  validationStage = 'unique-metric-years';
  assert.equal(
    new Set(rows.map((row) => `${row.indicatorCode}:${row.year}`)).size,
    92,
  );
  for (const code of ['exports', 'imports']) {
    validationStage = `year-coverage-${code}`;
    assert.deepEqual(
      rows
        .filter((row) => row.indicatorCode === code)
        .map((row) => row.year)
        .sort((a, b) => a - b),
      periods.map(Number),
    );
  }
  for (const row of rows) {
    validationStage = 'entity';
    assert.equal(row.entityCode, 'USA');
    validationStage = 'frequency';
    assert.equal(row.frequency, 'annual');
    // Fixture-specific oracle, independent of the model's selected evidence.
    // Table 1 has annual totals in exports c5/imports c8, 1980 at r30.
    validationStage = 'total-series-column';
    const expectedColumn = row.indicatorCode === 'exports' ? 5 : 8;
    const expectedRow = row.year - 1980 + 30;
    const expectedValueRef = `sheet:1:r${expectedRow}:c${expectedColumn}`;
    assert.equal(row.citation.valueRef, expectedValueRef);
    assert.equal(evidence.get(`sheet:1:r8:c${expectedColumn}`), 'Total');
    assert.equal(evidence.get(`sheet:1:r${expectedRow}:c1`), String(row.year));
    assert.equal(
      row.value,
      Number(evidence.get(expectedValueRef).replace(/,/g, '')),
    );
    validationStage = 'source-value';
    assert.equal(
      row.value,
      Number(evidence.get(row.citation.valueRef).replace(/,/g, '')),
    );
    validationStage = 'raw-value';
    assert.equal(row.citation.rawValue, evidence.get(row.citation.valueRef));
    validationStage = 'source-period';
    assert.equal(String(row.year), evidence.get(row.citation.periodRef));
    validationStage = 'source-unit';
    assert.match(row.originalUnit, /Millions of dollars/i);
  }
  console.log(
    JSON.stringify(
      {
        diagnostic: result.diagnostic,
        scopedRows: rows.length,
        sample: rows.filter((row) => [1980, 2025].includes(row.year)),
      },
      null,
      2,
    ),
  );
  await validateAnalysis(rows);
}
main().catch((error) => {
  console.error(
    `Live acceptance failed at ${validationStage} (${error?.constructor?.name ?? 'Error'}); details withheld.`,
  );
  for (const frame of (error?.stack ?? '').split('\n').slice(1, 6)) {
    if (
      /^\s+at .*\.(?:ts|js|cjs):\d+:\d+\)?$/.test(frame) &&
      !/https?:\/\//.test(frame)
    )
      console.error(frame);
  }
  process.exitCode = 1;
});
