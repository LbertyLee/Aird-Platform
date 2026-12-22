import { ConfigService } from '@nestjs/config';
import ExcelJS from 'exceljs';
import type { DeepSeekChatService } from '../infrastructure/ai/deepseek-chat.service';
import {
  AdaptiveDataExtractionService,
  executeDataPlan,
} from './adaptive-data-extraction.service';
import { workbookDataDocument } from './adaptive-data-document';
import { DocumentParserService } from './document-parser.service';
import { SiteDataDiscoveryService } from './site-data-discovery.service';
import { selectScopedRows } from './structured-coverage';

const periods = Array.from({ length: 46 }, (_, i) => String(1980 + i));
const context = {
  periods,
  entityCodes: [{ code: 'USA', name: '美国' }],
  metricCodes: [
    { code: 'exports', label: 'Exports' },
    { code: 'imports', label: 'Imports' },
  ],
};
const scope = {
  originalQuery: 'United States exports and imports 1980-2025',
  searchQuery: 'United States exports and imports 1980-2025',
  entities: ['美国'],
  metrics: ['Exports', 'Imports'],
  periods,
  mustTerms: [],
  preferredIndicatorCodes: [],
  intent: 'metric_query' as const,
  confidence: 1,
};

async function workbookFixture() {
  const workbook = new ExcelJS.Workbook();
  // Optional local public-file check. The regular suite needs no network.
  if (process.env.TRADE_WORKBOOK_FIXTURE) {
    await workbook.xlsx.readFile(process.env.TRADE_WORKBOOK_FIXTURE);
    return workbook;
  }
  workbook.addWorksheet('Readme').getCell('A1').value = 'Data documentation';
  const sheet = workbook.addWorksheet('Table 1');
  sheet.getCell('A2').value =
    'Table 1. U.S. International Trade in Goods and Services';
  sheet.getCell('A4').value =
    '[Millions of dollars, months seasonally adjusted]';
  sheet.getRow(7).values = [
    'Period',
    '',
    'Balance',
    '',
    '',
    'Exports',
    '',
    '',
    'Imports',
  ];
  sheet.getRow(8).values = [
    'Period',
    'Total',
    'Goods 1',
    'Services',
    'Total',
    'Goods 1',
    'Services',
    'Total',
    'Goods 1',
    'Services',
  ];
  sheet.getCell('A9').value = 'Annual';
  for (let year = 1960; year <= 2025; year++) {
    sheet.getRow(year - 1950).values = [
      year,
      ...Array.from({ length: 9 }, (_, i) => year * 10 + i),
    ];
  }
  sheet.getCell('A76').value = 'Monthly';
  sheet.getRow(77).values = ['1992 Jan', 1, 2, 3, 4, 5, 6, 7, 8, 9];
  sheet.getRow(78).values = ['1992 Feb', 11, 12, 13, 14, 15, 16, 17, 18, 19];
  return workbook;
}

function layout() {
  return {
    reason: 'Use annual total columns and the country in the workbook title',
    linkIds: [],
    series: [
      { code: 'exports', column: 5, parent: 6 },
      { code: 'imports', column: 8, parent: 9 },
    ].map(({ code, column, parent }) => ({
      tableId: 'sheet:1',
      axis: 'column',
      valueIndex: column,
      start: 30,
      end: 75,
      periodIndex: 1,
      entityCode: 'USA',
      entityRef: 'sheet:1:r2:c1',
      metricCode: code,
      metricRef: `sheet:1:r7:c${parent}`,
      metricRefs: [`sheet:1:r7:c${parent}`, `sheet:1:r8:c${column}`],
      unitRef: 'sheet:1:r4:c1',
      frequency: 'annual',
      frequencyRef: 'sheet:1:r9:c1',
    })),
  };
}

function setup() {
  const chat = {
    isReady: () => true,
    planDataDocument: jest.fn<
      ReturnType<DeepSeekChatService['planDataDocument']>,
      Parameters<DeepSeekChatService['planDataDocument']>
    >(),
  };
  const adaptive = new AdaptiveDataExtractionService(
    chat as unknown as DeepSeekChatService,
  );
  return { chat, adaptive };
}

it('follows an observed workbook link, repairs its layout and retains 92 scoped original observations', async () => {
  const workbook = await workbookFixture();
  const document = workbookDataDocument(workbook);
  const { chat, adaptive } = setup();
  const wrong = layout();
  wrong.series[0].valueIndex = 6;
  chat.planDataDocument
    .mockResolvedValueOnce(wrong)
    .mockResolvedValueOnce(layout());
  const parser = new DocumentParserService({} as never);
  const parse = jest.spyOn(parser, 'parseBuffer');
  const service = new SiteDataDiscoveryService(
    parser,
    new ConfigService({ SITE_DISCOVERY_MAX_PAGES: 1 }),
    adaptive,
  );
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const root = 'https://stats.example.org/data/trade';
  const url = 'https://stats.example.org/files/observed.xlsx';
  const fetch = jest
    .spyOn(
      service as unknown as {
        fetchBytes(url: string): Promise<{ buffer: Buffer; headers: Headers }>;
      },
      'fetchBytes',
    )
    .mockImplementation((value) =>
      Promise.resolve({
        buffer:
          value === root
            ? Buffer.from(
                '<title>International trade</title><a href="/files/observed.xlsx">Trade in goods and services, 1960-present</a>',
              )
            : buffer,
        headers: new Headers({
          'content-type':
            value === root
              ? 'text/html'
              : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }),
      }),
    );
  const files = await service.discover(
    [{ sourceUrl: root }],
    scope.originalQuery,
    { structuredIntent: true, context, adaptiveBudget: { calls: 3 } },
  );
  expect(fetch.mock.calls.map(([value]) => value)).toEqual([root, url]);
  expect(chat.planDataDocument).toHaveBeenCalledTimes(2);
  expect(parse).not.toHaveBeenCalled();
  const rows = selectScopedRows(files[0].structuredData, scope);
  expect(rows).toHaveLength(92);
  expect(new Set(rows.map((row) => row.year)).size).toBe(46);
  for (const row of rows) {
    const citation = row.citation as {
      valueRef: string;
      rawValue: string;
      metricRefs: string[];
      metricPath: string[];
    };
    const match = /^(sheet:\d+):r(\d+):c(\d+)$/.exec(citation.valueRef)!;
    const grid = document.grids.find(({ id }) => id === match[1])!;
    const original = grid.rows[Number(match[2]) - 1][Number(match[3]) - 1];
    expect(row.value).toBe(Number(original.replace(/,/g, '')));
    expect(citation.rawValue).toBe(original);
    expect(citation.metricPath).toEqual(
      citation.metricRefs.map((ref) => {
        const cell = /^(sheet:\d+):r(\d+):c(\d+)$/.exec(ref)!;
        return document.grids.find(({ id }) => id === cell[1])!.rows[
          Number(cell[2]) - 1
        ][Number(cell[3]) - 1];
      }),
    );
    expect(citation.metricPath.map((text) => text.trim())).toEqual([
      row.indicator,
      'Total',
    ]);
    expect(citation.metricRefs).toHaveLength(2);
    expect(row.frequency).toBe('annual');
    expect(row.originalUnit).toBe(
      '[Millions of dollars, months seasonally adjusted]',
    );
    expect(row.unit).toBe(row.originalUnit);
    expect(Number(row.year)).toBeGreaterThanOrEqual(1980);
    expect(Number(row.year)).toBeLessThanOrEqual(2025);
  }
});

it.each([
  'missing',
  'invented',
  'unseen',
  'wrong-column',
  'wrong-sheet',
  'wrong-parent',
  'false-total',
  'legacy-parent',
])(
  'rejects %s metric-path evidence instead of accepting a different component',
  async (kind) => {
    const workbook = await workbookFixture();
    const document = workbookDataDocument(workbook);
    const plan = layout();
    plan.series = plan.series.slice(0, 1);
    if (kind === 'missing') plan.series[0].metricRefs = [];
    if (kind === 'invented') plan.series[0].metricRefs[1] = 'invented';
    if (kind === 'unseen') {
      document.grids[1].rows[19] = [...document.grids[1].rows[7]];
      plan.series[0].metricRefs[1] = 'sheet:1:r20:c5';
    }
    if (kind === 'wrong-column') plan.series[0].valueIndex = 6;
    if (kind === 'wrong-parent')
      plan.series[0].metricRefs[0] = plan.series[0].metricRef = 'sheet:1:r7:c9';
    if (kind === 'false-total') {
      plan.series[0].valueIndex = 6;
      plan.series[0].metricRefs[1] = 'sheet:1:r8:c6';
    }
    if (kind === 'legacy-parent')
      delete (plan.series[0] as { metricRefs?: string[] }).metricRefs;
    if (kind === 'wrong-sheet') plan.series[0].metricRefs[1] = 'sheet:0:r1:c1';
    const { chat, adaptive } = setup();
    chat.planDataDocument.mockResolvedValue(plan);
    const result = await adaptive.analyze(
      document,
      scope.originalQuery,
      context,
      Date.now() + 10_000,
      { calls: 1 },
    );
    expect(result.rows).toEqual([]);
    expect(result.diagnostic.rejected).toBeGreaterThan(0);
  },
);

it.each(['sheet:1:r8:c5', 'sheet:0:r1:c1'])(
  'rejects a title-based entity assignment unsupported by %s',
  async (entityRef) => {
    const document = workbookDataDocument(await workbookFixture());
    document.grids[0].rows[0][0] = 'Canada trade';
    const plan = layout();
    plan.series.forEach((series) => {
      series.entityRef = entityRef;
    });
    const { chat, adaptive } = setup();
    chat.planDataDocument.mockResolvedValue(plan);
    const result = await adaptive.analyze(
      document,
      scope.originalQuery,
      context,
      Date.now() + 10_000,
      { calls: 1 },
    );
    expect(result.rows).toEqual([]);
    expect(result.diagnostic.rejected).toBeGreaterThan(0);
  },
);

it('rejects monthly cells inside an annual range and repairs its boundaries', async () => {
  const document = workbookDataDocument(await workbookFixture());
  const wrong = layout();
  wrong.series.forEach((series) => {
    series.end = 78;
  });
  const { chat, adaptive } = setup();
  chat.planDataDocument
    .mockResolvedValueOnce(wrong)
    .mockResolvedValueOnce(layout());
  const result = await adaptive.analyze(
    document,
    scope.originalQuery,
    context,
    Date.now() + 10_000,
    { calls: 2 },
  );
  expect(result.rows).toHaveLength(92);
  expect(result.diagnostic.attempts).toBe(2);
  expect(chat.planDataDocument.mock.calls[1][4]!.join(' ')).toContain(
    '非年度期间',
  );
  expect(result.rows.every((row) => /^\d{4}$/.test(String(row.year)))).toBe(
    true,
  );
});

it.each(['model-failure', 'invalid-plan', 'empty-plan'])(
  'preserves previously verified observations if a repair returns %s',
  async (kind) => {
    const document = workbookDataDocument(await workbookFixture());
    const wrong = layout();
    wrong.series[0].valueIndex = 6;
    const { chat, adaptive } = setup();
    chat.planDataDocument.mockResolvedValueOnce(wrong);
    if (kind === 'model-failure')
      chat.planDataDocument.mockRejectedValueOnce(new Error('timeout'));
    else
      chat.planDataDocument.mockResolvedValueOnce(
        kind === 'invalid-plan'
          ? {}
          : { series: [], linkIds: [], reason: 'No layout' },
      );
    const budget = { calls: 2 };
    const result = await adaptive.analyze(
      document,
      scope.originalQuery,
      context,
      Date.now() + 10_000,
      budget,
    );
    expect(result.rows).toHaveLength(46);
    expect(result.rows.every((row) => row.indicatorCode === 'imports')).toBe(
      true,
    );
    expect(result.diagnostic).toMatchObject({
      status: 'partial',
      attempts: 2,
      accepted: 46,
      rejected: 1,
    });
    expect(budget.calls).toBe(0);
  },
);

it('validates grouped headers in a transposed worksheet', async () => {
  const original = workbookDataDocument(await workbookFixture());
  const rows = original.grids[1].rows;
  const document = {
    ...original,
    grids: [
      {
        id: 'sheet:1',
        rows: Array.from({ length: 10 }, (_, column) =>
          rows.map((row) => row[column] ?? ''),
        ),
      },
    ],
  };
  const plan = layout();
  plan.series.forEach((series) => {
    series.axis = 'row';
    for (const field of [
      'entityRef',
      'metricRef',
      'unitRef',
      'frequencyRef',
    ] as const) {
      series[field] = series[field].replace(/:r(\d+):c(\d+)$/, ':r$2:c$1');
    }
    series.metricRefs = series.metricRefs.map((ref) =>
      ref.replace(/:r(\d+):c(\d+)$/, ':r$2:c$1'),
    );
  });
  const { chat, adaptive } = setup();
  chat.planDataDocument
    .mockResolvedValueOnce({
      series: [],
      linkIds: [],
      reason: 'Inspect grouped headers before submitting the transposed layout',
      inspect: [
        {
          tableId: 'sheet:1',
          startRow: 5,
          endRow: 10,
          startColumn: 7,
          endColumn: 8,
        },
      ],
    })
    .mockResolvedValueOnce(plan);
  const result = await adaptive.analyze(
    document,
    scope.originalQuery,
    context,
    Date.now() + 10_000,
    { calls: 2 },
  );
  expect(chat.planDataDocument).toHaveBeenCalledTimes(2);
  expect(result.diagnostic.reason).toBe(plan.reason);
  expect(result.rows).toHaveLength(92);
  expect(result.rows[0].citation).toMatchObject({
    valueRef: 'sheet:1:r5:c30',
    metricRefs: ['sheet:1:r6:c7', 'sheet:1:r5:c8'],
  });
});

it('retains a correctly identified goods component and excludes periods outside the request', async () => {
  const document = workbookDataDocument(await workbookFixture());
  const plan = layout();
  const series = plan.series[0];
  plan.series = [series];
  series.valueIndex = 6;
  series.metricRefs[1] = 'sheet:1:r8:c6';
  series.start = 10;
  const { chat, adaptive } = setup();
  chat.planDataDocument.mockResolvedValue(plan);
  const result = await adaptive.analyze(
    document,
    'Goods exports 1980-2025',
    {
      ...context,
      metricCodes: [{ code: 'exports', label: 'Goods exports' }],
    },
    Date.now() + 10_000,
    { calls: 1 },
  );
  expect(result.rows).toHaveLength(46);
  expect(result.rows[0]).toMatchObject({
    year: 1980,
    indicator: 'Goods exports',
    citation: {
      valueRef: 'sheet:1:r30:c6',
      metricPath: ['Exports', 'Goods 1'],
    },
  });
});

it.each([
  { zh: '货物出口额', en: 'Goods Exports', column: 6, opposite: 9 },
  { zh: '货物进口额', en: 'Goods Imports', column: 9, opposite: 6 },
])(
  'keeps only the cited $en component across languages',
  async ({ zh, en, column, opposite }) => {
    const document = workbookDataDocument(await workbookFixture());
    for (const label of [zh, en]) {
      const request = {
        ...context,
        metricCodes: [{ code: 'requested_0', label }],
        translations: [{ zh, en }],
      };
      const analyze = (column: number, parent: number) => {
        const plan = layout();
        plan.series = [
          {
            ...plan.series[0],
            metricCode: 'requested_0',
            valueIndex: column,
            metricRef: `sheet:1:r7:c${parent}`,
            metricRefs: [`sheet:1:r7:c${parent}`, `sheet:1:r8:c${column}`],
          },
        ];
        const { chat, adaptive } = setup();
        chat.planDataDocument.mockResolvedValue(plan);
        return adaptive.analyze(
          document,
          `${zh} 1980-2025`,
          request,
          Date.now() + 10_000,
          { calls: 1 },
        );
      };
      const result = await analyze(column, column);
      const lite = { ...scope, metrics: [zh] };
      expect(selectScopedRows(result.rows, lite)).toHaveLength(46);
      expect(result.rows[0].citation).toMatchObject({
        valueRef: `sheet:1:r30:c${column}`,
      });
      expect(
        selectScopedRows(result.rows, {
          ...lite,
          metrics: [opposite === 9 ? '货物进口额' : '货物出口额'],
        }),
      ).toHaveLength(0);
      expect((await analyze(column - 1, column)).rows).toHaveLength(0);
      expect((await analyze(column + 1, column)).rows).toHaveLength(0);
      expect((await analyze(opposite, opposite)).rows).toHaveLength(0);
    }
  },
);

const smallContext = {
  periods: ['2020', '2021', '2022', '2023'],
  entityCodes: [{ code: 'USA', name: 'United States' }],
  metricCodes: [{ code: 'population', label: 'Population' }],
};

function smallDocument(
  rows: Array<Array<string | number>>,
  title = 'USA population',
) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Data');
  rows.forEach((row) => sheet.addRow(row));
  const document = workbookDataDocument(workbook);
  document.text['source:title'] = title;
  return document;
}

function smallPlan(start = 3, end = 4) {
  return {
    reason: 'Use the cited source headers and original values',
    linkIds: [] as string[],
    series: [
      {
        tableId: 'sheet:0',
        axis: 'column' as const,
        valueIndex: 2,
        start,
        end,
        periodIndex: 1,
        entityCode: 'USA',
        entityRef: 'source:title',
        metricCode: 'population',
        metricRef: 'sheet:0:r2:c2',
        unitRef: 'sheet:0:r1:c2',
        frequency: 'annual' as const,
        frequencyRef: 'sheet:0:r2:c1',
        annualSelection: 'none' as const,
      },
    ],
  };
}

it.each(['smaller-complete-plan', 'observed-link'])(
  'honors a successful repair returning %s over an earlier partial result',
  async (kind) => {
    const document = smallDocument([
      ['', 'Persons'],
      ['Year', 'Population'],
      [2020, 100],
      [2021, 110],
      [2022, 120],
      [2023, 130],
    ]);
    document.links = [
      {
        id: 'next',
        url: 'https://stats.example.org/observed.xlsx',
        label: 'Observed source',
      },
    ];
    const first = smallPlan(3, 6);
    first.series.push({ ...first.series[0], unitRef: 'missing' });
    const repaired =
      kind === 'observed-link'
        ? {
            reason: 'Follow the observed source',
            series: [],
            linkIds: ['next'],
          }
        : smallPlan(5, 6);
    const { chat, adaptive } = setup();
    chat.planDataDocument
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(repaired);
    const result = await adaptive.analyze(
      document,
      'USA population 2020-2023',
      smallContext,
      Date.now() + 10_000,
      { calls: 2 },
    );
    expect(result.diagnostic.rejected).toBe(0);
    if (kind === 'observed-link') {
      expect(result.rows).toEqual([]);
      expect(result.links).toEqual([
        { url: document.links[0].url, label: 'Observed source' },
      ]);
    } else {
      expect(result.rows.map((row) => row.year)).toEqual([2022, 2023]);
    }
  },
);

it.each(['IRL', '爱尔兰'])(
  'validates a cross-language entity outside the static catalogue using %s',
  (code) => {
    const document = smallDocument(
      [
        ['', 'Persons'],
        ['Year', 'Population'],
        [2020, 100],
        [2021, 110],
      ],
      'Ireland population',
    );
    const plan = smallPlan();
    plan.series[0].entityCode = code;
    const request = {
      ...smallContext,
      entityCodes: [{ code, name: '爱尔兰' }],
    };
    expect(
      executeDataPlan(document, plan, request).rows.map((row) => row.value),
    ).toEqual([100, 110]);
    document.text['source:title'] = 'Canada population';
    expect(executeDataPlan(document, plan, request).rows).toEqual([]);
  },
);

it('keeps an earlier grouped table outside a later simple table header region', () => {
  const document = smallDocument([
    ['', 'Persons'],
    ['Year', 'Total', 'Goods', 'Services', 'Total', 'Goods', 'Services'],
    [2010, 1, 2, 3, 4, 5, 6],
    [],
    ['', 'Persons'],
    ['Year', 'Population'],
    [2020, 100],
    [2021, 110],
  ]);
  const plan = smallPlan(7, 8);
  Object.assign(plan.series[0], {
    metricRef: 'sheet:0:r6:c2',
    unitRef: 'sheet:0:r5:c2',
    frequencyRef: 'sheet:0:r6:c1',
  });
  const result = executeDataPlan(document, plan, smallContext);
  expect(result.errors).toEqual([]);
  expect(result.rows.map((row) => row.value)).toEqual([100, 110]);
});

it('validates sparse parent headings above unequal-width groups', () => {
  const document = smallDocument(
    [
      ['', 'Millions'],
      ['Year', '', 'Exports', '', '', 'Imports'],
      ['Year', 'Total', 'Goods', 'Services', 'Total', 'Goods'],
      [2020, 100, 101, 102, 200, 201],
      [2021, 110, 111, 112, 210, 211],
    ],
    'USA trade',
  );
  const plan = smallPlan(4, 5);
  const series = [
    {
      ...plan.series[0],
      metricCode: 'exports',
      metricRef: 'sheet:0:r2:c3',
      metricRefs: ['sheet:0:r2:c3', 'sheet:0:r3:c2'],
    },
    {
      ...plan.series[0],
      metricCode: 'imports',
      valueIndex: 5,
      metricRef: 'sheet:0:r2:c6',
      metricRefs: ['sheet:0:r2:c6', 'sheet:0:r3:c5'],
    },
  ];
  const request = {
    ...smallContext,
    metricCodes: [
      { code: 'exports', label: 'Exports' },
      { code: 'imports', label: 'Imports' },
    ],
  };
  const result = executeDataPlan(document, { ...plan, series }, request);
  expect(result.errors).toEqual([]);
  expect(result.rows.map((row) => row.value)).toEqual([100, 110, 200, 210]);
  const wrong = {
    ...series[0],
    metricRef: 'sheet:0:r2:c6',
    metricRefs: ['sheet:0:r2:c6', 'sheet:0:r3:c2'],
  };
  expect(
    executeDataPlan(document, { ...plan, series: [wrong] }, request).rows,
  ).toEqual([]);
});

it.each(['valid-path', 'wrong-ancestor', 'component-instead-of-total'])(
  'validates every level of a three-level metric path for %s',
  (kind) => {
    const document = smallDocument(
      [
        ['', 'USD'],
        ['Year', '', 'Exports', '', 'Imports'],
        ['Year', 'Total', 'Goods', 'Total', 'Goods'],
        ['Year', 'USD', 'USD', 'USD', 'USD'],
        [2020, 100, 101, 200, 201],
        [2021, 110, 111, 210, 211],
      ],
      'USA trade',
    );
    const plan = smallPlan(5, 6);
    const series = [
      {
        ...plan.series[0],
        metricCode: 'exports',
        metricRef: 'sheet:0:r2:c3',
        metricRefs: ['sheet:0:r2:c3', 'sheet:0:r3:c2', 'sheet:0:r4:c2'],
      },
    ];
    if (kind === 'wrong-ancestor') {
      series[0].metricRef = series[0].metricRefs[0] = 'sheet:0:r2:c5';
    }
    if (kind === 'component-instead-of-total') {
      series[0].valueIndex = 3;
      series[0].metricRefs[1] = 'sheet:0:r3:c3';
      series[0].metricRefs[2] = 'sheet:0:r4:c3';
    }
    const result = executeDataPlan(
      document,
      { ...plan, series },
      {
        ...smallContext,
        metricCodes: [{ code: 'exports', label: 'Exports' }],
      },
    );
    if (kind === 'valid-path') {
      expect(result.errors).toEqual([]);
      expect(result.rows.map((row) => row.value)).toEqual([100, 110]);
    } else {
      expect(result.rows).toEqual([]);
      expect(result.errors).not.toHaveLength(0);
    }
  },
);

it.each([
  { label: 'Goods Exports', column: 2, expected: [100, 110] },
  { label: 'Exports of Goods', column: 2, expected: [100, 110] },
  { label: 'Goods Imports', column: 4, expected: [200, 210] },
  { label: 'Exports Goods Machinery', column: 3, expected: [101, 111] },
  { label: 'Exports Goods Machinery', column: 5, expected: [] },
  { label: 'Goods Exports', column: 4, expected: [] },
  { label: 'Goods Exports', column: 3, expected: [] },
  { label: 'Exports', column: 2, expected: [] },
  { label: 'Goods', column: 2, expected: [] },
  { label: 'Goods Machinery', column: 3, expected: [] },
  { label: 'Exports', column: 2, omit: 1, expected: [] },
  { label: 'Goods Exports', column: 2, omit: 2, expected: [] },
])(
  'checks the whole cited hierarchy for $label at column $column (case $#)',
  ({ label, column, expected, omit }) => {
    const document = smallDocument(
      [
        ['', 'USD'],
        ['Year', 'Exports', '', 'Imports'],
        ['Year', 'Goods', '', 'Goods'],
        ['Year', 'Total', 'Machinery', 'Total', 'Machinery'],
        [2020, 100, 101, 200, 201],
        [2021, 110, 111, 210, 211],
      ],
      'USA trade',
    );
    const plan = smallPlan(5, 6);
    const parent = column < 4 ? 2 : 4;
    const series = {
      ...plan.series[0],
      metricCode: 'trade',
      valueIndex: column,
      metricRef: `sheet:0:r2:c${parent}`,
      metricRefs: [
        `sheet:0:r2:c${parent}`,
        `sheet:0:r3:c${parent}`,
        `sheet:0:r4:c${column}`,
      ].filter((_, index) => index !== omit),
    };
    const result = executeDataPlan(
      document,
      { ...plan, series: [series] },
      { ...smallContext, metricCodes: [{ code: 'trade', label }] },
    );
    expect(result.rows.map((row) => row.value)).toEqual(expected);
    if (expected.length) {
      expect(result.errors).toEqual([]);
      expect(result.rows[0].citation).toMatchObject({
        metricRefs: series.metricRefs,
        metricPath: [
          parent === 2 ? 'Exports' : 'Imports',
          'Goods',
          column === parent ? 'Total' : 'Machinery',
        ],
        valueRef: `sheet:0:r5:c${column}`,
      });
    } else {
      expect(result.errors).not.toHaveLength(0);
    }
  },
);

it.each([
  { unit: 'USD', ref: 'sheet:0:r3:c2', accepted: true },
  { unit: 'USD', ref: 'sheet:0:r3:c4', accepted: false },
  { unit: 'USD', ref: 'sheet:0:r1:c2', accepted: false },
  { unit: 'Goods', ref: 'sheet:0:r3:c2', accepted: false },
])(
  'distinguishes separately cited units from skipped group headings ($unit, $ref)',
  ({ unit, ref, accepted }) => {
    const document = smallDocument(
      [
        ['', 'USD'],
        ['Year', 'Exports', '', 'Imports'],
        ['Year', unit, unit, 'USD', 'USD'],
        ['Year', 'Total', 'Goods', 'Total', 'Goods'],
        [2020, 100, 101, 200, 201],
      ],
      'USA trade',
    );
    const plan = smallPlan(5, 5);
    const series = {
      ...plan.series[0],
      metricCode: 'exports',
      metricRefs: ['sheet:0:r2:c2', 'sheet:0:r4:c2'],
      unitRef: ref,
    };
    const result = executeDataPlan(
      document,
      { ...plan, series: [series] },
      { ...smallContext, metricCodes: [{ code: 'exports', label: 'Exports' }] },
    );
    expect(result.rows.map((row) => row.value)).toEqual(accepted ? [100] : []);
    if (accepted)
      expect(result.rows[0].citation).toMatchObject({ unitRef: ref });
  },
);

it.each(['%', '2015=100'])(
  'retains a source-backed metric path with the leaf %s',
  (leaf) => {
    const document = smallDocument([
      ['', leaf],
      ['Year', 'Population'],
      ['Year', leaf],
      [2020, 100],
      [2021, 110],
    ]);
    const plan = smallPlan(4, 5);
    const series = [
      { ...plan.series[0], metricRefs: ['sheet:0:r2:c2', 'sheet:0:r3:c2'] },
    ];
    const result = executeDataPlan(document, { ...plan, series }, smallContext);
    expect(result.errors).toEqual([]);
    expect(result.rows.map((row) => row.value)).toEqual([100, 110]);
  },
);

it.each([
  ['monthly', '2020-01', 'China monthly solar generation 2020'],
  ['quarterly', '2020Q1', '中国季度太阳能发电量2020'],
])(
  'preserves %s observations for an explicit subannual request',
  (frequency, period, query) => {
    const request = {
      ...scope,
      originalQuery: query,
      searchQuery: query,
      entities: ['China'],
      metrics: ['Solar generation'],
      periods: ['2020'],
    };
    for (const year of [2020, period]) {
      const row = {
        entity: 'China',
        indicator: 'Solar generation',
        year,
        period,
        frequency,
        value: 12,
        unit: 'kWh',
      };
      expect(selectScopedRows([row], request)).toEqual([row]);
      expect(
        selectScopedRows([row], {
          ...request,
          originalQuery: 'China annual solar generation 2020',
          searchQuery: query,
        }),
      ).toEqual([]);
    }
  },
);

it('keeps explicitly selected year-end stocks with full-width source periods', () => {
  const row = {
    entity: 'USA',
    indicator: 'Population',
    year: 2025,
    period: '２０２５Ｑ４',
    sourcePeriod: '２０２５Ｑ４',
    periodSelection: 'year_end_stock',
    frequency: 'quarterly',
    value: 100,
    unit: 'Persons',
  };
  const request = {
    ...scope,
    originalQuery: 'USA population year-end stock 2025',
    searchQuery: 'USA population 2025',
    entities: ['USA'],
    metrics: ['Population'],
    periods: ['2025'],
  };
  expect(selectScopedRows([row], request)).toEqual([row]);
  expect(
    selectScopedRows([{ ...row, sourcePeriod: '２０２４Ｑ４' }], request),
  ).toEqual([]);
});
