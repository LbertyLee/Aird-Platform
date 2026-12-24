import { ConfigService } from '@nestjs/config';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { lookup } from 'node:dns/promises';
import { AdaptiveDataExtractionService } from './adaptive-data-extraction.service';
import {
  htmlDataDocument,
  workbookDataDocument,
  jsonDataDocument,
  documentPlanningPacket,
} from './adaptive-data-document';
import { SiteDataDiscoveryService } from './site-data-discovery.service';
import { DocumentParserService } from './document-parser.service';
import type { DeepSeekChatService } from '../infrastructure/ai/deepseek-chat.service';
import { readAnnualTableRows } from './annual-observations';
import { selectScopedRows } from './structured-coverage';

it('plans only evidence-backed GET requests to observed same-site API links', async () => {
  const { chat, adaptive } = setup();
  chat.planDataApiRequest.mockResolvedValue({
    endpointLinkId: 'link:0',
    method: 'GET',
    methodEvidenceRef: 'text:1',
    params: [
      { name: 'country', value: 'AUS', evidenceRef: 'text:1' },
      { name: 'year', value: '2020', evidenceRef: 'text:1' },
    ],
    responseFormat: 'json',
    responseFormatEvidenceRef: 'text:1',
    pagination: null,
    reason: '文档说明country和year参数',
    reasonEvidenceRef: 'text:1',
  });
  const result = await adaptive.planApiRequest(
    '<title>API documentation</title><p>GET returns JSON. Parameters country and year</p><a href="/api/v1/data">Observations API</a>',
    'https://stats.gov.au/developers',
    'Australia population 2020',
    { periods: ['2020'], entityCodes: [{ code: 'AUS', name: 'Australia' }] },
    Date.now() + 10_000,
    { calls: 1 },
  );
  expect(result?.url).toBe(
    'https://stats.gov.au/api/v1/data?country=AUS&year=2020',
  );
  expect(chat.planDataApiRequest).toHaveBeenCalledTimes(1);
});

it.each([
  {
    endpointLinkId: 'link:9',
    params: [],
  },
  {
    endpointLinkId: 'link:0',
    params: [{ name: 'year', value: '2020', evidenceRef: 'not-shown' }],
  },
  {
    endpointLinkId: 'link:0',
    params: [{ name: 'api_key', value: 'secret', evidenceRef: 'text:0' }],
  },
])('rejects API plans without observed evidence: %j', async (partialPlan) => {
  const { chat, adaptive } = setup();
  chat.planDataApiRequest.mockResolvedValue({
    endpointLinkId: partialPlan.endpointLinkId,
    method: 'GET',
    methodEvidenceRef: 'text:1',
    params: partialPlan.params,
    responseFormat: 'json',
    responseFormatEvidenceRef: 'text:1',
    pagination: null,
    reason: 'invalid plan test',
    reasonEvidenceRef: 'text:1',
  });
  const result = await adaptive.planApiRequest(
    '<title>API documentation</title><p>GET JSON. Parameters year and api_key</p><a href="/api/v1/data">API</a>',
    'https://stats.gov.au/developers',
    'Australia population 2020',
    { periods: ['2020'], entityCodes: [{ code: 'AUS', name: 'Australia' }] },
    Date.now() + 10_000,
    { calls: 1 },
  );
  expect(result).toBeUndefined();
});

it('filters signed API URLs before sending evidence to the planner', async () => {
  const { chat, adaptive } = setup();
  const result = await adaptive.planApiRequest(
    '<p>GET JSON</p><a href="/api/data?X-Amz-Signature=redacted">Signed export</a>',
    'https://stats.gov.au/developers',
    'population 2020',
    {},
    Date.now() + 10_000,
    { calls: 1 },
  );
  expect(result).toBeUndefined();
  expect(chat.planDataApiRequest).not.toHaveBeenCalled();
});

it('rejects request plans without evidence for the GET method', async () => {
  const { chat, adaptive } = setup();
  chat.planDataApiRequest.mockResolvedValue({
    endpointLinkId: 'link:0',
    method: 'GET',
    methodEvidenceRef: 'text:0',
    params: [],
    responseFormat: 'json',
    responseFormatEvidenceRef: 'text:0',
    pagination: null,
    reason: 'documented endpoint',
    reasonEvidenceRef: 'text:0',
  });
  expect(
    await adaptive.planApiRequest(
      '<p>JSON data endpoint</p><a href="/api/data">API</a>',
      'https://stats.gov.au/developers',
      'population 2020',
      {},
      Date.now() + 10_000,
      { calls: 1 },
    ),
  ).toBeUndefined();
});

it.each([
  'http://stats.gov.au/api/data',
  'https://other.example.org/api/data',
  'https://stats.gov.au:8443/api/data',
])(
  'rejects API endpoints outside the documentation origin: %s',
  async (endpoint) => {
    const { chat, adaptive } = setup();
    chat.planDataApiRequest.mockResolvedValue({
      endpointLinkId: 'link:0',
      method: 'GET',
      methodEvidenceRef: 'text:0',
      params: [],
      responseFormat: 'json',
      responseFormatEvidenceRef: 'text:0',
      pagination: null,
      reason: 'observed link',
      reasonEvidenceRef: 'text:0',
    });
    expect(
      await adaptive.planApiRequest(
        `<p>GET JSON API endpoint</p><a href="${endpoint}">API</a>`,
        'https://stats.gov.au/developers',
        'population 2020',
        {},
        Date.now() + 10_000,
        { calls: 1 },
      ),
    ).toBeUndefined();
  },
);

it.each([false, true])(
  'validates pagination evidence and first-page start: conflict=%s',
  async (conflict) => {
    const { chat, adaptive } = setup();
    chat.planDataApiRequest.mockResolvedValue({
      endpointLinkId: 'link:0',
      method: 'GET',
      methodEvidenceRef: 'text:0',
      params: conflict
        ? [{ name: 'page', value: '2', evidenceRef: 'text:0' }]
        : [],
      responseFormat: 'json',
      responseFormatEvidenceRef: 'text:0',
      pagination: {
        parameter: 'page',
        evidenceRef: 'text:0',
        start: 1,
        step: 1,
        maxPages: 3,
      },
      reason: 'documented pagination',
      reasonEvidenceRef: 'text:0',
    });
    const result = await adaptive.planApiRequest(
      '<p>GET JSON; page starts at 1 and increments by 1; example page 2</p><a href="/api/data">API</a>',
      'https://stats.gov.au/developers',
      'population 2020',
      {},
      Date.now() + 10_000,
      { calls: 1 },
    );
    if (conflict) expect(result).toBeUndefined();
    else expect(result?.url).toBe('https://stats.gov.au/api/data?page=1');
  },
);

it('preserves rich hyperlink display text without aborting workbook extraction', async () => {
  const original = new ExcelJS.Workbook();
  const sheet = original.addWorksheet('Annual trade');
  sheet.addRow(['U.S. trade', 'Exports', 'Imports']);
  sheet.addRow([1980, 100, 120]);
  sheet.getCell('A3').value = {
    text: { richText: [{ text: 'Official ' }, { text: 'data' }] },
    hyperlink: 'https://example.org/data',
  } as unknown as ExcelJS.CellHyperlinkValue;
  sheet.getCell('B3').value = { formula: 'B2+1', result: 101 };
  sheet.getCell('C3').value = { richText: [{ text: 'Millions of dollars' }] };
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(await original.xlsx.writeBuffer());
  expect(workbookDataDocument(loaded).grids[0].rows).toEqual([
    ['U.S. trade', 'Exports', 'Imports'],
    ['1980', '100', '120'],
    ['Official data', '101', 'Millions of dollars'],
  ]);
});

it('samples observed numeric request-period boundaries from a long vertical table', () => {
  const rows = [
    ['Year', 'Exports'],
    ...Array.from({ length: 100 }, (_, i) => [String(1950 + i), String(i)]),
  ];
  const packet = documentPlanningPacket(
    { grids: [{ id: 'sheet:0', rows }], text: {}, links: [], truncated: false },
    Array.from({ length: 46 }, (_, i) => String(1980 + i)),
  );
  const samples = packet.grids[0].samples;
  expect(samples.find((sample) => sample.row === 32)?.cells).toContainEqual({
    ref: 'sheet:0:r32:c1',
    text: '1980',
  });
  expect(samples.find((sample) => sample.row === 77)?.cells).toContainEqual({
    ref: 'sheet:0:r77:c1',
    text: '2025',
  });
});

it.each([
  { frequency: 'annual' },
  {
    frequency: 'quarterly',
    periodSelection: 'year_end_stock',
    sourcePeriod: '2025Q4',
  },
])(
  'preserves extraction metadata when scoping observations: %j',
  (metadata) => {
    const row = {
      entityCode: 'USA',
      entity: '美国',
      indicatorCode: 'exports',
      indicator: '出口额',
      year: 2025,
      value: 100,
      unit: 'USD',
      originalUnit: 'Millions of U.S. dollars',
      unitAmbiguous: false,
      extractionMethod: 'model_layout',
      citation: { valueRef: 'sheet:0:r2:c2', rawValue: '100' },
      ...metadata,
    };
    expect(
      selectScopedRows([row], {
        originalQuery: '美国出口额2025',
        searchQuery: '美国出口额2025',
        entities: ['美国'],
        metrics: ['出口额'],
        periods: ['2025'],
        mustTerms: [],
        preferredIndicatorCodes: [],
        intent: 'metric_query',
        confidence: 1,
      }),
    ).toEqual([row]);
  },
);

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
afterEach(() => jest.restoreAllMocks());
const context = {
  metricCodes: [{ code: 'population_total', label: '人口', unit: '人' }],
  entityCodes: [{ code: 'AUS', name: '澳大利亚' }],
};
function setup() {
  const chat = {
    isReady: jest.fn().mockReturnValue(true),
    planDataDocument: jest.fn(),
    planDataApiRequest: jest.fn(),
  };
  return {
    chat,
    adaptive: new AdaptiveDataExtractionService(
      chat as unknown as DeepSeekChatService,
    ),
  };
}
type DownloadResponse = {
  status?: number;
  buffer: Buffer;
  headers: Headers;
};

function mockServiceFetch(
  service: SiteDataDiscoveryService,
  respond: (url: string) => DownloadResponse,
) {
  return jest
    .spyOn(
      service as unknown as {
        fetchBytes: (
          url: string,
          accept: string,
          deadline: number,
        ) => Promise<{ buffer: Buffer; headers: Headers } | undefined>;
      },
      'fetchBytes',
    )
    .mockImplementation((url) => Promise.resolve(respond(url)));
}

function htmlResponse(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
) {
  return {
    status,
    buffer: Buffer.from(body),
    headers: new Headers({ 'content-type': 'text/html', ...headers }),
  };
}

function annualDocument() {
  return htmlDataDocument(
    '<title>Australia population</title><p>人</p><table><tr><td>Year<td>Population<tr><td>2020<td>25<tr><td>2021<td>26</table>',
    'https://stats.gov.au/',
  );
}
function annualPlan() {
  return {
    series: [
      {
        tableId: 'table:0',
        axis: 'column',
        valueIndex: 2,
        start: 2,
        end: 3,
        periodIndex: 1,
        periodRef: null,
        entityCode: 'AUS',
        entityRef: 'text:0',
        metricCode: 'population_total',
        metricRef: 'table:0:r1:c2',
        unitRef: 'text:1',
        frequency: 'annual',
        frequencyRef: 'table:0:r1:c1',
      },
    ],
    linkIds: [],
    reason: '年度人口表',
  };
}

it('selects a CSV from a ZIP with AI and copies original values with archive provenance', async () => {
  const { chat, adaptive } = setup();
  const archive = new JSZip();
  archive.file(
    'SAGDP11__ALL_AREAS_1998_2025.csv',
    'Year,Population,Entity,Unit\n2020,25,AUS,people\n2021,26,AUS,people',
  );
  archive.file(
    'SAGDP11__definition.xml',
    '<TABLE_DEFINITIONS Table="SAGDP11" Name="Contributions to percent change in real GDP"><LINE><Code>1</Code><Description>All industry total</Description></LINE></TABLE_DEFINITIONS>',
  );
  chat.planDataDocument
    .mockResolvedValueOnce({
      series: [],
      linkIds: [],
      reason: 'Need more evidence',
      inspect: [{
        tableId: 'archive:0',
        startRow: 1,
        endRow: 1,
        startColumn: 1,
        endColumn: 1,
      }],
    })
    .mockResolvedValueOnce({
      series: [],
      linkIds: ['archive:0'],
      reason: 'Observed population CSV',
    })
    .mockResolvedValueOnce({
      ...annualPlan(),
      series: [
        {
          ...annualPlan().series[0],
          tableId: 'csv:0',
          entityRef: 'csv:0:r2:c3',
          metricRef: 'csv:0:r1:c2',
          unitRef: 'csv:0:r2:c4',
          frequencyRef: 'csv:0:r1:c1',
        },
      ],
    });
  const result = await adaptive.fromBuffer(
    await archive.generateAsync({ type: 'nodebuffer' }),
    'observations.zip',
    'application/zip',
    'https://stats.gov/observations.zip',
    'Australia population 2020-2021',
    context,
    Date.now() + 10000,
    { calls: 3 },
  );
  expect(result?.rows.map((row) => row.value)).toEqual([25, 26]);
  expect(result?.rows[0].sourceArchiveEntry).toBe(
    'SAGDP11__ALL_AREAS_1998_2025.csv',
  );
  expect(chat.planDataDocument).toHaveBeenCalledTimes(3);
  expect(chat.planDataDocument.mock.calls[1][0].links[0].label).toContain(
    'Contributions to percent change in real GDP',
  );
});

it('interprets irregular valid HTML through a model plan and reads values from original cells', async () => {
  const { chat, adaptive } = setup();
  chat.planDataDocument.mockResolvedValue({ ...annualPlan(), value: 999999 });
  const result = await adaptive.analyze(
    annualDocument(),
    'Australia population 2020-2021',
    context,
    Date.now() + 10000,
    { calls: 2 },
  );
  expect(result.rows.map((row) => row.value)).toEqual([25, 26]);
  expect(result.rows[0]).toMatchObject({
    year: 2020,
    unit: '人',
    citation: { valueRef: 'table:0:r2:c2', rawValue: '25' },
  });
  const scope = {
    version: 1 as const,
    entities: [{ kind: 'country' as const, code: 'AUS', name: '澳大利亚' }],
    years: [2020, 2021],
    metrics: ['population_total' as const],
    sources: [],
    sourcePolicy: 'prefer' as const,
  };
  expect(
    readAnnualTableRows(scope, result.rows, 'https://stats.gov.au/'),
  ).toHaveLength(2);
});

it('retries a transient model failure and extracts a requested percentage series from a wide sheet', async () => {
  const { chat, adaptive } = setup();
  const workbook = new ExcelJS.Workbook();
  workbook
    .addWorksheet('Read me')
    .addRows([['Instructions'], ['Population totals, methodology and notes']]);
  workbook.addWorksheet('Cities').addRows([
    ['Population share (percent)', 'ISO3', '1950', '2020'],
    ['United States', 'USA', 64.2, 82.7],
  ]);
  const document = workbookDataDocument(workbook);
  document.text['source:title'] =
    'Population share by degree of urbanization (percent)';
  chat.planDataDocument
    .mockRejectedValueOnce(new Error('temporary timeout'))
    .mockResolvedValueOnce({
      series: [
        {
          tableId: 'sheet:1',
          axis: 'wide',
          valueIndex: 2,
          start: 3,
          end: 4,
          periodIndex: 1,
          entityCode: 'USA',
          entityRef: 'sheet:1:r2:c2',
          entityIndex: 2,
          metricCode: 'requested_0',
          metricRef: 'source:title',
          unitRef: 'source:title',
          frequency: 'annual',
          frequencyRef: 'sheet:1:r1:c3',
          categoryRef: 'sheet-name:1',
        },
      ],
      linkIds: [],
      reason:
        'Percentage population series matches the requested level indicator',
    });
  const result = await adaptive.analyze(
    document,
    'United States urbanization rate 1950-2020',
    {
      metricCodes: [
        {
          code: 'requested_0',
          label: '城市化率 (%)',
          aliases: ['Urbanization rate', 'population share'],
        },
      ],
      entityCodes: [{ code: 'USA', name: '美国' }],
      periods: ['1950', '2020'],
      terms: ['percentage of population by degree of urbanization'],
    },
    Date.now() + 10_000,
    { calls: 2 },
  );
  expect(result.rows.map(({ year, value }) => [year, value])).toEqual([
    [1950, 64.2],
    [2020, 82.7],
  ]);
  expect(chat.planDataDocument).toHaveBeenCalledTimes(2);
  expect(chat.planDataDocument.mock.calls[0][0].grids[0].id).toBe('sheet:1');
});

it('accepts a valid extraction when the model includes a long layout explanation', async () => {
  const { chat, adaptive } = setup();
  chat.planDataDocument.mockResolvedValue({
    ...annualPlan(),
    reason: '表头和年度范围证据。'.repeat(180),
  });
  const result = await adaptive.analyze(
    annualDocument(),
    'Australia population 2020-2021',
    context,
    Date.now() + 10000,
    { calls: 1 },
  );
  expect(result.rows.map((row) => row.value)).toEqual([25, 26]);
});

function inspectionDocument() {
  const document = annualDocument();
  document.grids[0].rows.push(
    ...Array.from({ length: 30 }, (_, index) => [String(2022 + index), '30']),
  );
  // Only the first two text labels are sampled from an interior row.
  document.grids[0].rows[19] = ['note', 'footnote', 'Population'];
  return document;
}

const inspectionRequest = {
  tableId: 'table:0',
  startRow: 20,
  endRow: 20,
  startColumn: 3,
  endColumn: 3,
};

it('reveals bounded original cells, then accepts only references actually shown', async () => {
  const { chat, adaptive } = setup();
  const document = inspectionDocument();
  const plan = annualPlan();
  plan.series[0].metricRef = 'table:0:r20:c3';
  expect(JSON.stringify(documentPlanningPacket(document))).not.toContain(
    plan.series[0].metricRef,
  );
  chat.planDataDocument
    .mockResolvedValueOnce({
      series: [],
      linkIds: [],
      reason: '需要查看表头',
      inspect: [inspectionRequest],
    })
    .mockResolvedValueOnce(plan);
  const budget = { calls: 2 };
  const result = await adaptive.analyze(
    document,
    'Australia population 2020-2021',
    context,
    Date.now() + 10000,
    budget,
  );
  expect(result.rows.map((row) => row.value)).toEqual([25, 26]);
  expect(
    chat.planDataDocument.mock.calls[1][0].inspectedEvidence,
  ).toMatchObject({
    'table:0:r20:c3': 'Population',
  });
  expect(budget.calls).toBe(0);
});

it('does not allow a plan to reference cells that were never exposed', async () => {
  const { chat, adaptive } = setup();
  const plan = annualPlan();
  plan.series[0].metricRef = 'table:0:r20:c3';
  const document = inspectionDocument();
  expect(JSON.stringify(documentPlanningPacket(document))).not.toContain(
    plan.series[0].metricRef,
  );
  chat.planDataDocument.mockResolvedValue(plan);
  const result = await adaptive.analyze(
    document,
    'population',
    context,
    Date.now() + 10000,
    { calls: 1 },
  );
  expect(result.rows).toEqual([]);
  expect(result.diagnostic.status).toBe('partial');
});

it('rejects oversized inspection regions and reports the validation feedback', async () => {
  const { chat, adaptive } = setup();
  chat.planDataDocument
    .mockResolvedValueOnce({
      series: [],
      linkIds: [],
      reason: '需要大范围查看',
      inspect: [
        {
          tableId: 'table:0',
          startRow: 1,
          endRow: 40,
          startColumn: 1,
          endColumn: 2,
        },
      ],
    })
    .mockResolvedValueOnce({ ...annualPlan(), inspect: undefined });
  const result = await adaptive.analyze(
    annualDocument(),
    'population',
    context,
    Date.now() + 10000,
    { calls: 2 },
  );
  expect(result.rows).toHaveLength(2);
  expect(chat.planDataDocument.mock.calls[1][4]).toContainEqual(
    expect.stringContaining('超出原表边界或预算'),
  );
});

it('repairs a layout after inspecting evidence within the shared call budget', async () => {
  const { chat, adaptive } = setup();
  const wrong = annualPlan();
  wrong.series[0].end = 999;
  chat.planDataDocument
    .mockResolvedValueOnce({
      ...annualPlan(),
      series: [],
      inspect: [inspectionRequest],
    })
    .mockResolvedValueOnce(wrong)
    .mockResolvedValueOnce(annualPlan());
  const budget = { calls: 5 };
  const result = await adaptive.analyze(
    inspectionDocument(),
    'population',
    context,
    Date.now() + 10000,
    budget,
  );
  expect(result.rows.map((row) => row.value)).toEqual([25, 26]);
  expect(result.diagnostic.attempts).toBe(3);
  expect(budget.calls).toBe(2);
  expect(chat.planDataDocument.mock.calls[2][4][0]).toContain('超出原表边界');
});

it.each([
  { ...inspectionRequest, startRow: 999, endRow: 999 },
  { ...inspectionRequest, tableId: 'invented' },
  { ...inspectionRequest, startRow: 21, endRow: 20 },
  {
    ...inspectionRequest,
    startRow: 1,
    endRow: 1,
    startColumn: 1,
    endColumn: 2,
  },
])(
  'reports invalid or already visible inspection regions: %j',
  async (request) => {
    const { chat, adaptive } = setup();
    chat.planDataDocument
      .mockResolvedValueOnce({
        ...annualPlan(),
        series: [],
        inspect: [request],
      })
      .mockResolvedValueOnce(annualPlan());
    const result = await adaptive.analyze(
      inspectionDocument(),
      'population',
      context,
      Date.now() + 10000,
      { calls: 2 },
    );
    expect(result.rows).toHaveLength(2);
    expect(chat.planDataDocument.mock.calls[1][4].length).toBeGreaterThan(0);
    expect(
      chat.planDataDocument.mock.calls[1][0].inspectedEvidence,
    ).toBeUndefined();
  },
);

it('rejects repeated inspections and lets the model finish with existing evidence', async () => {
  const { chat, adaptive } = setup();
  const request = { ...annualPlan(), series: [], inspect: [inspectionRequest] };
  chat.planDataDocument
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce(annualPlan());
  const result = await adaptive.analyze(
    inspectionDocument(),
    'population',
    context,
    Date.now() + 10000,
    { calls: 3 },
  );
  expect(result.rows).toHaveLength(2);
  expect(chat.planDataDocument.mock.calls[2][4][0]).toContain('重复');
});

it.each(['calls', 'deadline'])(
  'stops inspection when the shared %s budget expires',
  async (limit) => {
    const { chat, adaptive } = setup();
    const deadline = Date.now() + 10000;
    chat.planDataDocument.mockImplementationOnce(async () => {
      if (limit === 'deadline')
        jest.spyOn(Date, 'now').mockReturnValue(deadline);
      return { ...annualPlan(), inspect: [inspectionRequest] };
    });
    const budget = { calls: limit === 'calls' ? 1 : 3 };
    const result = await adaptive.analyze(
      inspectionDocument(),
      'population',
      context,
      deadline,
      budget,
    );
    expect(result.rows).toEqual([]);
    expect(result.diagnostic.status).toBe('budget_exhausted');
    expect(chat.planDataDocument).toHaveBeenCalledTimes(1);
    expect(budget.calls).toBe(limit === 'calls' ? 0 : 2);
  },
);

it('does not execute a final-round inspection as though the model had seen its response', async () => {
  const { chat, adaptive } = setup();
  chat.planDataDocument
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ ...annualPlan(), inspect: [inspectionRequest] });
  const result = await adaptive.analyze(
    inspectionDocument(),
    'population',
    context,
    Date.now() + 10000,
    { calls: 5 },
  );
  expect(result.rows).toEqual([]);
  expect(result.diagnostic.status).toBe('invalid_plan');
  expect(chat.planDataDocument).toHaveBeenCalledTimes(3);
});

it.each(['characters', 'cells'])(
  'bounds inspection output by %s',
  async (limit) => {
    const { chat, adaptive } = setup();
    const document = inspectionDocument();
    document.grids[0].rows = Array.from({ length: 100 }, () =>
      Array.from({ length: 30 }, (_, column) =>
        limit === 'characters' ? 'x'.repeat(2000) : column === 0 ? '1' : '',
      ),
    );
    const requests =
      limit === 'characters'
        ? [
            {
              tableId: 'table:0',
              startRow: 50,
              endRow: 79,
              startColumn: 1,
              endColumn: 20,
            },
          ]
        : [
            {
              tableId: 'table:0',
              startRow: 50,
              endRow: 79,
              startColumn: 1,
              endColumn: 20,
            },
            {
              tableId: 'table:0',
              startRow: 80,
              endRow: 99,
              startColumn: 1,
              endColumn: 20,
            },
          ];
    chat.planDataDocument
      .mockResolvedValueOnce({
        series: [],
        linkIds: [],
        reason: '查看',
        inspect: requests,
      })
      .mockResolvedValueOnce({ series: [], linkIds: [], reason: '证据不足' });
    await adaptive.analyze(
      document,
      'population',
      context,
      Date.now() + 10000,
      { calls: 2 },
    );
    const evidence = chat.planDataDocument.mock.calls[1][0]
      .inspectedEvidence as Record<string, string>;
    expect(Object.keys(evidence).length).toBeLessThanOrEqual(600);
    expect(JSON.stringify(evidence).length).toBeLessThanOrEqual(12000);
    expect(Object.values(evidence).every((text) => text.length <= 500)).toBe(
      true,
    );
    expect(chat.planDataDocument.mock.calls[1][4]).toContainEqual(
      expect.stringContaining(
        limit === 'characters' ? '字符预算' : '单元格预算',
      ),
    );
  },
);

it('lets the model repair an out-of-range layout once using validation feedback', async () => {
  const { chat, adaptive } = setup();
  const wrong = annualPlan();
  wrong.series[0].end = 999;
  chat.planDataDocument
    .mockResolvedValueOnce(wrong)
    .mockResolvedValueOnce(annualPlan());
  const result = await adaptive.analyze(
    annualDocument(),
    'population',
    context,
    Date.now() + 10000,
    { calls: 2 },
  );
  expect(result.rows).toHaveLength(2);
  expect(result.diagnostic.attempts).toBe(2);
  expect(chat.planDataDocument.mock.calls[1][4][0]).toContain('超出原表边界');
});

it('rejects invented references, unrequested metrics and invalid response schemas', async () => {
  const { chat, adaptive } = setup();
  const wrong = annualPlan();
  wrong.series[0].metricRef = 'invented';
  chat.planDataDocument.mockResolvedValue(wrong);
  expect(
    (
      await adaptive.analyze(
        annualDocument(),
        'population',
        context,
        Date.now() + 10000,
        { calls: 2 },
      )
    ).rows,
  ).toEqual([]);
  const metric = annualPlan();
  metric.series[0].metricCode = 'unasked';
  chat.planDataDocument.mockResolvedValue(metric);
  expect(
    (
      await adaptive.analyze(
        annualDocument(),
        'population',
        context,
        Date.now() + 10000,
        { calls: 1 },
      )
    ).rows,
  ).toEqual([]);
  chat.planDataDocument.mockResolvedValue({ code: 'run arbitrary code' });
  expect(
    (
      await adaptive.analyze(
        annualDocument(),
        'population',
        context,
        Date.now() + 10000,
        { calls: 2 },
      )
    ).diagnostic.status,
  ).toBe('invalid_plan');
});

it('includes requested entity rows in the workbook planning packet', () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('F02');
  sheet.addRow(['Location', 'ISO3_Code', '1950', '1951']);
  for (let i = 0; i < 20; i++) sheet.addRow([`Region ${i}`, `R${i}`, 1, 2]);
  sheet.addRow(['China', 'CHN', 35.4, 35.5]);
  const packet = documentPlanningPacket(
    workbookDataDocument(workbook),
    ['1950', '2020'],
    ['CHN', '中国'],
  );
  const samples = packet.grids[0].samples;
  expect(
    samples.some(({ cells }) => cells.some(({ text }) => text === 'China')),
  ).toBe(true);
});

it('extracts a wide workbook without guessing its header and preserves quarterly frequency', async () => {
  const { chat, adaptive } = setup();
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Series');
  sheet.addRows([
    ['', 'Hospital beds'],
    ['Unit', 'beds'],
    ['Frequency', 'Quarter'],
    ['Series ID', 'X123'],
    ['2020-Q4', 100],
    ['2021-Q4', 110],
  ]);
  const document = workbookDataDocument(workbook);
  document.text['source:title'] = 'Australia hospital beds';
  chat.planDataDocument.mockResolvedValue({
    series: [
      {
        tableId: 'sheet:0',
        axis: 'column',
        valueIndex: 2,
        start: 5,
        end: 6,
        periodIndex: 1,
        entityCode: 'AUS',
        entityRef: 'source:title',
        metricCode: 'hospital_beds',
        metricRef: 'sheet:0:r1:c2',
        unitRef: 'sheet:0:r2:c2',
        frequency: 'quarterly',
        frequencyRef: 'sheet:0:r3:c2',
      },
    ],
    linkIds: [],
    reason: '季度床位表',
  });
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const result = await adaptive.fromBuffer(
    buffer,
    'beds.xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'https://stats.gov.au/beds.xlsx',
    '医院床位数',
    { metricCodes: [{ code: 'hospital_beds', label: '医院床位数' }] },
    Date.now() + 10000,
    { calls: 2 },
    'Australia hospital beds',
  );
  expect(result?.rows).toHaveLength(2);
  expect(chat.planDataDocument.mock.calls[0][0].text['source:filename']).toBe(
    'beds.xlsx',
  );
  expect(result?.rows[0]).toMatchObject({
    indicator: '医院床位数',
    value: 100,
    year: '2020-Q4',
    frequency: 'quarterly',
    unit: 'beds',
  });
});

it('extracts a declared wide layout from year columns and preserves category evidence', async () => {
  const { chat, adaptive } = setup();
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Rural');
  sheet.addRows([
    ['Location', 'ISO3_Code', '1950', '1951'],
    ['China', 'CHN', 35.4, 35.5],
  ]);
  const document = workbookDataDocument(workbook);
  document.text['source:title'] =
    'Percentage of Population by Degree of Urbanization (per cent)';
  document.text['text:unit'] = 'per cent';
  chat.planDataDocument.mockResolvedValue({
    series: [
      {
        tableId: 'sheet:0',
        axis: 'wide',
        valueIndex: 2,
        start: 3,
        end: 4,
        periodIndex: 1,
        periodRef: null,
        entityCode: 'CHN',
        entityRef: 'sheet:0:r2:c1',
        metricCode: 'urbanization_degree',
        metricRef: 'source:title',
        unitRef: 'text:unit',
        frequency: 'annual',
        frequencyRef: 'sheet:0:r1:c3',
        entityIndex: 2,
        categoryRef: 'sheet-name:0',
      },
    ],
    linkIds: [],
    reason: '实体行、年份表头和工作表分类均有来源证据',
  });
  const result = await adaptive.analyze(
    document,
    '中国 Degree of Urbanization 1950-1951',
    {
      metricCodes: [{ code: 'urbanization_degree', label: '城市化程度' }],
      entityCodes: [{ code: 'CHN', name: '中国' }],
      periods: ['1950', '1951'],
    },
    Date.now() + 10000,
    { calls: 1 },
  );
  expect(result.rows.map((row) => [row.year, row.value])).toEqual([
    [1950, 35.4],
    [1951, 35.5],
  ]);
  expect(result.rows[0]).toMatchObject({
    category: 'Rural',
    unit: 'percent',
    citation: {
      categoryRef: 'sheet-name:0',
      category: 'Rural',
      valueRef: 'sheet:0:r2:c3',
      periodRef: 'sheet:0:r1:c3',
    },
  });
});

it('retains all wide sheets and requested entity samples in a large workbook', async () => {
  const { chat, adaptive } = setup();
  const workbook = new ExcelJS.Workbook();
  const fixture = process.env.WIDE_WORKBOOK_FIXTURE;
  if (fixture) {
    await workbook.xlsx.readFile(fixture);
  } else {
    workbook.addWorksheet('Definitions').getCell('D10').value =
      'Percentage of Population by Degree of Urbanization (per cent)';
    for (const category of ['Rural', 'Towns', 'Cities', 'Cities and Towns']) {
      const sheet = workbook.addWorksheet(category);
      sheet.addRow([
        'Index',
        'Location',
        'Notes',
        'LocID',
        'ISO3_Code',
        'ISO2_Code',
        'SDMX_Code',
        'LocType',
        'LocTypeName',
        'ParentID',
        ...Array.from({ length: 101 }, (_, i) => String(1950 + i)),
      ]);
      for (let r = 2; r <= 328; r++) {
        const entity =
          r === 136
            ? 'CHN'
            : r === 148
              ? 'IND'
              : r === 300
                ? 'USA'
                : `other-${r}`;
        sheet.addRow([
          r,
          { CHN: 'China', IND: 'India', USA: 'United States of America' }[
            entity
          ] ?? entity,
          '',
          r,
          entity,
          '',
          '',
          '',
          'Country/Area',
          '',
          ...Array.from({ length: 101 }, (_, i) => r + i / 1000),
        ]);
      }
    }
  }
  const document = workbookDataDocument(workbook);
  expect(document.truncated).toBe(false);
  const entities = [
    { code: 'CHN', name: '中国' },
    { code: 'USA', name: '美国' },
    { code: 'IND', name: '印度' },
  ];
  const packet = documentPlanningPacket(
    document,
    [],
    entities.map((e) => e.code),
  );
  const definition = document.grids.flatMap((grid) =>
    grid.rows.flatMap((row, r) =>
      row.flatMap((cell, c) =>
        /Degree of Urbanization.*per cent/.test(cell)
          ? [`${grid.id}:r${r + 1}:c${c + 1}`]
          : [],
      ),
    ),
  )[0];
  expect(definition).toBeDefined();
  const series = document.grids.flatMap((grid, sheetIndex) => {
    const header = grid.rows[0];
    if (!header?.includes('1950')) return [];
    for (const entity of entities) {
      expect(
        packet.grids
          .find((g) => g.id === grid.id)
          ?.samples.some((row) =>
            row.cells.some((cell) => cell.text === entity.code),
          ),
      ).toBe(true);
    }
    return entities.map((entity) => {
      const row =
        grid.rows.findIndex((cells) => cells.includes(entity.code)) + 1;
      const entityIndex = header.indexOf('Location') + 1;
      return {
        tableId: grid.id,
        axis: 'wide',
        valueIndex: row,
        start: header.indexOf('1950') + 1,
        end: header.indexOf('2020') + 1,
        periodIndex: 1,
        entityCode: entity.code,
        entityIndex,
        entityRef: `${grid.id}:r${row}:c${entityIndex}`,
        metricCode: 'degree',
        metricRef: definition,
        unitRef: definition,
        frequency: 'annual',
        frequencyRef: `${grid.id}:r1:c${header.indexOf('1950') + 1}`,
        categoryRef: `sheet-name:${sheetIndex}`,
      };
    });
  });
  chat.planDataDocument.mockResolvedValue({
    series,
    linkIds: [],
    reason: 'declared layout fixture',
  });
  const result = await adaptive.analyze(
    document,
    '城市化程度 1950-2020',
    {
      entityCodes: entities,
      metricCodes: [{ code: 'degree', label: '城市化程度' }],
    },
    Date.now() + 30000,
    { calls: 1 },
  );
  expect(result.rows).toHaveLength(852);
  const scoped = selectScopedRows(result.rows, {
    originalQuery: '城市化程度 1950-2020',
    searchQuery: 'Degree of Urbanization',
    entities: entities.map((entity) => entity.name),
    metrics: ['城市化程度'],
    periods: Array.from({ length: 71 }, (_, i) => String(1950 + i)),
    mustTerms: [],
    preferredIndicatorCodes: [],
    intent: 'metric_query',
    confidence: 1,
  });
  expect(scoped).toHaveLength(852);
  expect(new Set(scoped.map((row) => row.category)).size).toBe(4);
  for (const row of result.rows) {
    const citation = row.citation as { valueRef: string; categoryRef: string };
    const match = /^(sheet:\d+):r(\d+):c(\d+)$/.exec(citation.valueRef)!;
    const grid = document.grids.find((g) => g.id === match[1])!;
    expect(row.value).toBe(
      Number(grid.rows[Number(match[2]) - 1][Number(match[3]) - 1]),
    );
    expect(row.category).toBe(document.text[citation.categoryRef]);
    expect(row.unit).toBe('percent');
    expect(Number(row.year)).toBeGreaterThanOrEqual(1950);
    expect(Number(row.year)).toBeLessThanOrEqual(2020);
  }
});

it('supports transposed year columns for unrelated indicators', async () => {
  const { chat, adaptive } = setup();
  const document = htmlDataDocument(
    '<title>Australia patents</title><p>件</p><table><tr><td>Year</td><td>2020</td><td>2021</td></tr><tr><td>Patents</td><td>12</td><td>15</td></tr></table>',
    'https://stats.gov.au/',
  );
  const p = annualPlan();
  Object.assign(p.series[0], {
    axis: 'row',
    valueIndex: 2,
    start: 2,
    end: 3,
    periodIndex: 1,
    metricCode: 'patents',
    metricRef: 'table:0:r2:c1',
  });
  chat.planDataDocument.mockResolvedValue(p);
  const result = await adaptive.analyze(
    document,
    'patents',
    {},
    Date.now() + 10000,
    { calls: 2 },
  );
  expect(result.rows.map((row) => [row.year, row.value])).toEqual([
    [2020, 12],
    [2021, 15],
  ]);
});

it('refuses to treat quarterly evidence as annual or an ambiguous dollar sign as USD', async () => {
  const { chat, adaptive } = setup();
  const document = htmlDataDocument(
    '<title>Australia population</title><p>$ Millions</p><table><tr><td>Quarter</td><td>Population</td></tr><tr><td>2020</td><td>25</td></tr></table>',
    'https://stats.gov.au/',
  );
  const p = annualPlan();
  p.series[0].end = 2;
  chat.planDataDocument.mockResolvedValue(p);
  expect(
    (
      await adaptive.analyze(
        document,
        'population',
        context,
        Date.now() + 10000,
        { calls: 1 },
      )
    ).rows,
  ).toHaveLength(0);
  p.series[0].frequency = 'quarterly';
  chat.planDataDocument.mockResolvedValue(p);
  const result = await adaptive.analyze(
    document,
    'population',
    context,
    Date.now() + 10000,
    { calls: 1 },
  );
  expect(result.rows[0]).toMatchObject({
    unitAmbiguous: true,
    unit: '未确认币种($ Millions)',
    year: '2020',
  });
});

it('stops on deadline or shared call budget and reports model failures without crashing', async () => {
  const { chat, adaptive } = setup();
  expect(
    (
      await adaptive.analyze(annualDocument(), '', context, Date.now() - 1, {
        calls: 2,
      })
    ).diagnostic.status,
  ).toBe('budget_exhausted');
  expect(
    (
      await adaptive.analyze(annualDocument(), '', context, Date.now() + 1000, {
        calls: 0,
      })
    ).diagnostic.status,
  ).toBe('budget_exhausted');
  expect(chat.planDataDocument).not.toHaveBeenCalled();
  chat.planDataDocument.mockRejectedValue(new Error('timeout'));
  expect(
    (
      await adaptive.analyze(annualDocument(), '', context, Date.now() + 1000, {
        calls: 1,
      })
    ).diagnostic.status,
  ).toBe('model_failed');
});

it('keeps physical cell references and exposes row labels beyond the first sample rows', () => {
  const html =
    '<table>' +
    Array.from(
      { length: 30 },
      (_, i) => `<tr><td>Metric ${i}</td><td>${i}</td></tr>`,
    ).join('') +
    '</table>';
  const packet = documentPlanningPacket(
    htmlDataDocument(html, 'https://stats.gov.au/'),
  );
  expect(
    packet.grids[0].rowLabels.find((row) => row.row === 25)?.labels[0],
  ).toEqual({ ref: 'table:0:r25:c1', text: 'Metric 24' });
});

it('normalizes an explicitly stated USD scale while preserving its original evidence', async () => {
  const { chat, adaptive } = setup();
  const document = htmlDataDocument(
    '<title>Australia external debt</title><p>U.S. Dollars in Millions</p><table><tr><td>Year</td><td>External debt</td></tr><tr><td>2025</td><td>29,448,233</td></tr></table>',
    'https://stats.gov.au/',
  );
  const p = annualPlan();
  p.series[0].end = 2;
  chat.planDataDocument.mockResolvedValue(p);
  const result = await adaptive.analyze(
    document,
    'external debt',
    context,
    Date.now() + 1000,
    { calls: 1 },
  );
  expect(result.rows[0]).toMatchObject({
    value: 29448233,
    unit: '百万美元',
    originalUnit: 'U.S. Dollars in Millions',
    unitAmbiguous: false,
  });
});

it('keeps earlier years visible in a long catalogue and ignores menu links outside main content', () => {
  const html =
    '<nav><a href=/menu>Menu</a></nav><main>' +
    [2025, 2020, 2015]
      .map((year) =>
        Array.from(
          { length: 100 },
          (_, i) => `<a href=/${year}/${i}>table</a>`,
        ).join(''),
      )
      .join('') +
    '</main>';
  const document = htmlDataDocument(html, 'https://stats.gov.au/');
  expect(document.links.some((link) => link.url.endsWith('/menu'))).toBe(false);
  const packet = documentPlanningPacket(document, ['2025', '2020', '2015']);
  expect(packet.links.slice(0, 3).map((link) => link.url)).toEqual([
    'https://stats.gov.au/2025/0',
    'https://stats.gov.au/2020/0',
    'https://stats.gov.au/2015/0',
  ]);
});

it('preserves a readable review source when the configured model fails', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const { chat, adaptive } = setup();
  chat.planDataDocument.mockRejectedValue(new Error('timeout'));
  const service = new SiteDataDiscoveryService(
    {} as DocumentParserService,
    new ConfigService(),
    adaptive,
  );
  mockServiceFetch(service, () =>
    htmlResponse(
      '<title>Data</title><p>Complex presentation awaiting extraction</p>',
    ),
  );
  const files = await service.discover(
    [{ sourceUrl: 'https://stats.gov.au/' }],
    'annual data',
  );
  expect(files[0]).toMatchObject({
    storageType: 'knowledge',
    recordCount: 0,
    metadata: { adaptiveExtraction: { status: 'model_failed' } },
  });
});

it('follows only model-selected sibling-domain links and handles unquoted hrefs', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const root = 'https://home.agency.gov/data';
  const target = 'https://data.agency.gov/table';
  const { chat, adaptive } = setup();
  chat.planDataDocument
    .mockResolvedValueOnce({
      series: [],
      linkIds: ['link:0'],
      reason: '原始表格入口',
    })
    .mockResolvedValueOnce(annualPlan());
  const service = new SiteDataDiscoveryService(
    {} as DocumentParserService,
    new ConfigService(),
    adaptive,
  );
  const fetch = mockServiceFetch(service, (url) =>
    htmlResponse(
      url === root
        ? `<a href=${target}>A</a><a href=https://untrusted.org/data>unknown</a>`
        : '<title>Australia population</title><p>人</p><table><tr><td>Year<td>Population<tr><td>2020<td>25<tr><td>2021<td>26</table>',
    ),
  );
  const result = await service.discover(
    [{ sourceUrl: root }],
    'population 2020-2021',
    { structuredIntent: true, context },
  );
  expect(result.find((file) => file.sourceUrl === target)?.recordCount).toBe(2);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([root, target]);
});

it('honors caller restrictions even when the model selects a real sibling link', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const { chat, adaptive } = setup();
  chat.planDataDocument.mockResolvedValue({
    series: [],
    linkIds: ['link:0'],
    reason: '入口',
  });
  const service = new SiteDataDiscoveryService(
    {} as DocumentParserService,
    new ConfigService(),
    adaptive,
  );
  const fetch = mockServiceFetch(service, () =>
    htmlResponse('<a href=https://data.agency.gov/table>A</a>'),
  );
  await service.discover(
    [{ sourceUrl: 'https://home.agency.gov/data' }],
    'annual data',
    { allowUrl: (url) => new URL(url).hostname === 'home.agency.gov' },
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('does not cross private public-suffix tenants on redirects', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const service = new SiteDataDiscoveryService(
    {} as DocumentParserService,
    new ConfigService(),
  );
  const fetch = mockServiceFetch(service, () =>
    htmlResponse('', 302, { location: 'https://other.github.io/data.csv' }),
  );
  expect(
    await service.discover(
      [{ sourceUrl: 'https://agency.github.io/data.csv' }],
      'annual data',
    ),
  ).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('lets the model select nested JSON fields, blank-ISO fallback and Q4 stock selection across countries', async () => {
  const { chat, adaptive } = setup();
  const payload = [
    { sourceid: '22' },
    [
      {
        countryiso3code: '',
        country: { id: 'AUS' },
        indicator: { value: 'Gross external debt position, USD' },
        date: '2025Q4',
        value: 180,
      },
      {
        countryiso3code: '',
        country: { id: 'USA' },
        indicator: { value: 'Gross external debt position, USD' },
        date: '2025Q4',
        value: 2900,
      },
      {
        countryiso3code: '',
        country: { id: 'USA' },
        indicator: { value: 'Gross external debt position, USD' },
        date: '2025Q3',
        value: 2800,
      },
    ],
  ];
  const document = jsonDataDocument(payload);
  expect(document.grids[0].rows[0]).toEqual([
    'countryiso3code',
    'country.id',
    'indicator.value',
    'date',
    'value',
  ]);
  chat.planDataDocument.mockResolvedValue({
    series: ['AUS', 'USA'].map((code, i) => ({
      tableId: 'json:0',
      axis: 'column',
      valueIndex: 5,
      start: 2,
      end: 4,
      periodIndex: 4,
      entityCode: code,
      entityIndex: 2,
      entityRef: `json:0:r${i + 2}:c2`,
      metricCode: 'external_debt_stocks_usd',
      metricIndex: 3,
      metricRef: 'json:0:r2:c3',
      unitRef: 'json:0:r2:c3',
      frequency: 'quarterly',
      frequencyRef: 'json:0:r2:c4',
      annualSelection: 'year_end_stock',
      measureTypeRef: 'json:0:r2:c3',
    })),
    linkIds: [],
    reason: '从嵌套国家字段读代码，取Q4存量原值',
  });
  const result = await adaptive.fromBuffer(
    Buffer.from(JSON.stringify(payload)),
    'api.json',
    'application/json',
    'https://stats.gov.au/api',
    'external debt 2025',
    {
      allowYearEndStock: true,
      metricCodes: [{ code: 'external_debt_stocks_usd', label: '外债存量' }],
      entityCodes: [
        { code: 'AUS', name: '澳大利亚' },
        { code: 'USA', name: '美国' },
      ],
    },
    Date.now() + 1000,
    { calls: 1 },
  );
  expect(
    result?.rows.map((row) => [row.countryCode, row.year, row.value, row.unit]),
  ).toEqual([
    ['AUS', 2025, 180, '美元'],
    ['USA', 2025, 2900, '美元'],
  ]);
  expect(result?.rows[1]).toMatchObject({
    sourcePeriod: '2025Q4',
    frequency: 'quarterly',
    periodSelection: 'year_end_stock',
    citation: {
      entityRef: 'json:0:r3:c2',
      periodRef: 'json:0:r3:c4',
      valueRef: 'json:0:r3:c5',
    },
  });
  const scope = {
    version: 1 as const,
    entities: [
      { kind: 'country' as const, code: 'AUS', name: '澳大利亚' },
      { kind: 'country' as const, code: 'USA', name: '美国' },
    ],
    years: [2025],
    metrics: ['external_debt_stocks_usd' as const],
    sources: [],
    sourcePolicy: 'prefer' as const,
  };
  expect(
    readAnnualTableRows(scope, result?.rows, 'https://stats.gov.au/api'),
  ).toHaveLength(2);
});

it('uses the same JSON extraction path for unfamiliar field names and refuses year-end flow aggregation', async () => {
  const { chat, adaptive } = setup();
  const document = jsonDataDocument({
    unusualEnvelope: {
      observationsV9: [
        {
          geography: { reportingArea: 'AUS' },
          fiscalStamp: 'Q4 2025',
          measurement: 80,
          definition: 'Hospital beds outstanding',
          unitText: 'beds',
        },
      ],
    },
  });
  const series = {
    tableId: 'json:0',
    axis: 'column',
    valueIndex: 3,
    start: 2,
    end: 2,
    periodIndex: 2,
    entityIndex: 1,
    entityCode: 'AUS',
    entityRef: 'json:0:r2:c1',
    metricCode: 'hospital_beds',
    metricRef: 'json:0:r2:c4',
    unitRef: 'json:0:r2:c5',
    frequency: 'quarterly',
    frequencyRef: 'json:0:r2:c2',
    annualSelection: 'year_end_stock',
    measureTypeRef: 'json:0:r2:c4',
  };
  chat.planDataDocument.mockResolvedValue({
    series: [series],
    linkIds: [],
    reason: '床位存量',
  });
  const result = await adaptive.analyze(
    document,
    'hospital beds 2025',
    { allowYearEndStock: true },
    Date.now() + 1000,
    { calls: 1 },
  );
  expect(result.rows[0]).toMatchObject({ year: 2025, value: 80, unit: 'beds' });
  expect(
    (
      await adaptive.analyze(document, 'hospital beds', {}, Date.now() + 1000, {
        calls: 1,
      })
    ).rows,
  ).toHaveLength(0);
  document.grids[0].rows[1][3] = 'Quarterly revenue flow';
  expect(
    (
      await adaptive.analyze(
        document,
        'revenue',
        { allowYearEndStock: true },
        Date.now() + 1000,
        { calls: 1 },
      )
    ).rows,
  ).toHaveLength(0);
});

it('maps CSV evidence to just the chosen query metric and rejects unknown codes', async () => {
  const { chat, adaptive } = setup();
  const plan = annualPlan();
  Object.assign(plan.series[0], {
    tableId: 'csv:0',
    start: 3,
    end: 3,
    metricCode: 'requested_1',
    entityRef: 'csv:0:r1:c1',
    categoryRef: 'csv:0:r1:c2',
    metricRef: 'csv:0:r2:c2',
    unitRef: 'csv:0:r1:c3',
    frequencyRef: 'csv:0:r2:c1',
  });
  chat.planDataDocument.mockResolvedValue(plan);
  const load = () =>
    adaptive.fromBuffer(
      Buffer.from('Australia,Coastal,%,\nYear,Seabed coverage\n2020,12.5'),
      'survey.csv',
      'text/csv',
      'https://stats.gov.au/survey.csv',
      '海床覆盖率',
      {
        metricCodes: [
          { code: 'requested_0', label: '光纤铺设密度' },
          { code: 'requested_1', label: '海床覆盖率' },
        ],
      },
      Date.now() + 10000,
      { calls: 2 },
    );
  expect((await load())?.rows).toMatchObject([
    {
      indicator: '海床覆盖率',
      category: 'Coastal',
      value: 12.5,
      unit: '%',
      citation: { metric: 'Seabed coverage' },
    },
  ]);
  plan.series[0].metricCode = 'invented';
  expect((await load())?.rows).toEqual([]);
});
