import { ConfigService } from '@nestjs/config';
import ExcelJS from 'exceljs';
import { lookup } from 'node:dns/promises';
import { AdaptiveDataExtractionService } from './adaptive-data-extraction.service';
import { htmlDataDocument, workbookDataDocument, documentPlanningPacket } from './adaptive-data-document';
import { SiteDataDiscoveryService } from './site-data-discovery.service';
import { DocumentParserService } from './document-parser.service';
import type { DeepSeekChatService } from '../infrastructure/ai/deepseek-chat.service';
import { readAnnualTableRows } from './annual-observations';

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
afterEach(() => jest.restoreAllMocks());
const context = { metricCodes: [{ code: 'population_total', label: '人口', unit: '人' }], entityCodes: [{ code: 'AUS', name: '澳大利亚' }] };
function setup() {
  const chat = { isReady: jest.fn().mockReturnValue(true), planDataDocument: jest.fn() };
  return { chat, adaptive: new AdaptiveDataExtractionService(chat as unknown as DeepSeekChatService) };
}
function annualDocument() {
  return htmlDataDocument('<title>Australia population</title><p>人</p><table><tr><td>Year<td>Population<tr><td>2020<td>25<tr><td>2021<td>26</table>', 'https://stats.gov.au/');
}
function annualPlan() {
  return { series: [{ tableId: 'table:0', axis: 'column', valueIndex: 2, start: 2, end: 3,
    periodIndex: 1, periodRef: null, entityCode: 'AUS', entityRef: 'text:0', metricCode: 'population_total',
    metricRef: 'table:0:r1:c2', unitRef: 'text:1', frequency: 'annual', frequencyRef: 'table:0:r1:c1' }], linkIds: [], reason: '年度人口表' };
}

it('interprets irregular valid HTML through a model plan and reads values from original cells', async () => {
  const { chat, adaptive } = setup();
  chat.planDataDocument.mockResolvedValue({ ...annualPlan(), value: 999999 });
  const result = await adaptive.analyze(annualDocument(), 'Australia population 2020-2021', context, Date.now() + 10000, { calls: 2 });
  expect(result.rows.map((row) => row.value)).toEqual([25, 26]);
  expect(result.rows[0]).toMatchObject({ year: 2020, unit: '人', citation: { valueRef: 'table:0:r2:c2', rawValue: '25' } });
  const scope = { version: 1 as const, entities: [{ kind: 'country' as const, code: 'AUS', name: '澳大利亚' }],
    years: [2020, 2021], metrics: ['population_total' as const], sources: [], sourcePolicy: 'prefer' as const };
  expect(readAnnualTableRows(scope, result.rows, 'https://stats.gov.au/')).toHaveLength(2);
});

it('lets the model repair an out-of-range layout once using validation feedback', async () => {
  const { chat, adaptive } = setup();
  const wrong = annualPlan(); wrong.series[0].end = 999;
  chat.planDataDocument.mockResolvedValueOnce(wrong).mockResolvedValueOnce(annualPlan());
  const result = await adaptive.analyze(annualDocument(), 'population', context, Date.now() + 10000, { calls: 2 });
  expect(result.rows).toHaveLength(2);
  expect(result.diagnostic.attempts).toBe(2);
  expect(chat.planDataDocument.mock.calls[1][4][0]).toContain('超出原表边界');
});

it('rejects invented references, unrequested metrics and invalid response schemas', async () => {
  const { chat, adaptive } = setup();
  const wrong = annualPlan(); wrong.series[0].metricRef = 'invented';
  chat.planDataDocument.mockResolvedValue(wrong);
  expect((await adaptive.analyze(annualDocument(), 'population', context, Date.now() + 10000, { calls: 2 })).rows).toEqual([]);
  const metric = annualPlan(); metric.series[0].metricCode = 'unasked';
  chat.planDataDocument.mockResolvedValue(metric);
  expect((await adaptive.analyze(annualDocument(), 'population', context, Date.now() + 10000, { calls: 1 })).rows).toEqual([]);
  chat.planDataDocument.mockResolvedValue({ code: 'run arbitrary code' });
  expect((await adaptive.analyze(annualDocument(), 'population', context, Date.now() + 10000, { calls: 2 })).diagnostic.status).toBe('invalid_plan');
});

it('extracts a wide workbook without guessing its header and preserves quarterly frequency', async () => {
  const { chat, adaptive } = setup();
  const workbook = new ExcelJS.Workbook(); const sheet = workbook.addWorksheet('Series');
  sheet.addRows([['', 'Hospital beds'], ['Unit', 'beds'], ['Frequency', 'Quarter'], ['Series ID', 'X123'],
    ['2020-Q4', 100], ['2021-Q4', 110]]);
  const document = workbookDataDocument(workbook); document.text['source:title'] = 'Australia hospital beds';
  chat.planDataDocument.mockResolvedValue({ series: [{ tableId: 'sheet:0', axis: 'column', valueIndex: 2,
    start: 5, end: 6, periodIndex: 1, entityCode: 'AUS', entityRef: 'source:title', metricCode: 'hospital_beds',
    metricRef: 'sheet:0:r1:c2', unitRef: 'sheet:0:r2:c2', frequency: 'quarterly', frequencyRef: 'sheet:0:r3:c2' }], linkIds: [], reason: '季度床位表' });
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const result = await adaptive.fromBuffer(buffer, 'beds.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'https://stats.gov.au/beds.xlsx', 'hospital beds', {}, Date.now() + 10000, { calls: 2 }, 'Australia hospital beds');
  expect(result?.rows).toHaveLength(2);
  expect(result?.rows[0]).toMatchObject({ value: 100, year: '2020-Q4', frequency: 'quarterly', unit: 'beds' });
});

it('supports transposed year columns for unrelated indicators', async () => {
  const { chat, adaptive } = setup();
  const document = htmlDataDocument('<title>Australia patents</title><p>件</p><table><tr><td>Year</td><td>2020</td><td>2021</td></tr><tr><td>Patents</td><td>12</td><td>15</td></tr></table>', 'https://stats.gov.au/');
  const p = annualPlan();
  Object.assign(p.series[0], { axis: 'row', valueIndex: 2, start: 2, end: 3, periodIndex: 1, metricCode: 'patents', metricRef: 'table:0:r2:c1' });
  chat.planDataDocument.mockResolvedValue(p);
  const result = await adaptive.analyze(document, 'patents', {}, Date.now() + 10000, { calls: 2 });
  expect(result.rows.map((row) => [row.year, row.value])).toEqual([[2020, 12], [2021, 15]]);
});

it('refuses to treat quarterly evidence as annual or an ambiguous dollar sign as USD', async () => {
  const { chat, adaptive } = setup();
  const document = htmlDataDocument('<title>Australia population</title><p>$ Millions</p><table><tr><td>Quarter</td><td>Population</td></tr><tr><td>2020</td><td>25</td></tr></table>', 'https://stats.gov.au/');
  const p = annualPlan(); p.series[0].end = 2;
  chat.planDataDocument.mockResolvedValue(p);
  expect((await adaptive.analyze(document, 'population', context, Date.now() + 10000, { calls: 1 })).rows).toHaveLength(0);
  p.series[0].frequency = 'quarterly';
  chat.planDataDocument.mockResolvedValue(p);
  const result = await adaptive.analyze(document, 'population', context, Date.now() + 10000, { calls: 1 });
  expect(result.rows[0]).toMatchObject({ unitAmbiguous: true, unit: '未确认币种($ Millions)', year: '2020' });
});

it('stops on deadline or shared call budget and reports model failures without crashing', async () => {
  const { chat, adaptive } = setup();
  expect((await adaptive.analyze(annualDocument(), '', context, Date.now() - 1, { calls: 2 })).diagnostic.status).toBe('budget_exhausted');
  expect((await adaptive.analyze(annualDocument(), '', context, Date.now() + 1000, { calls: 0 })).diagnostic.status).toBe('budget_exhausted');
  expect(chat.planDataDocument).not.toHaveBeenCalled();
  chat.planDataDocument.mockRejectedValue(new Error('timeout'));
  expect((await adaptive.analyze(annualDocument(), '', context, Date.now() + 1000, { calls: 1 })).diagnostic.status).toBe('model_failed');
});

it('keeps physical cell references and exposes row labels beyond the first sample rows', () => {
  const html = '<table>' + Array.from({ length: 30 }, (_, i) => `<tr><td>Metric ${i}</td><td>${i}</td></tr>`).join('') + '</table>';
  const packet = documentPlanningPacket(htmlDataDocument(html, 'https://stats.gov.au/'));
  expect(packet.grids[0].rowLabels.find((row) => row.row === 25)?.labels[0]).toEqual({ ref: 'table:0:r25:c1', text: 'Metric 24' });
});

it('normalizes an explicitly stated USD scale while preserving its original evidence', async () => {
  const { chat, adaptive } = setup();
  const document = htmlDataDocument('<title>Australia external debt</title><p>U.S. Dollars in Millions</p><table><tr><td>Year</td><td>External debt</td></tr><tr><td>2025</td><td>29,448,233</td></tr></table>', 'https://stats.gov.au/');
  const p = annualPlan(); p.series[0].end = 2;
  chat.planDataDocument.mockResolvedValue(p);
  const result = await adaptive.analyze(document, 'external debt', context, Date.now() + 1000, { calls: 1 });
  expect(result.rows[0]).toMatchObject({ value: 29448233, unit: '百万美元', originalUnit: 'U.S. Dollars in Millions', unitAmbiguous: false });
});

it('keeps earlier years visible in a long catalogue and ignores menu links outside main content', () => {
  const html = '<nav><a href=/menu>Menu</a></nav><main>' + [2025, 2020, 2015].map((year) =>
    Array.from({ length: 100 }, (_, i) => `<a href=/${year}/${i}>table</a>`).join('')).join('') + '</main>';
  const document = htmlDataDocument(html, 'https://stats.gov.au/');
  expect(document.links.some((link) => link.url.endsWith('/menu'))).toBe(false);
  const packet = documentPlanningPacket(document, ['2025', '2020', '2015']);
  expect(packet.links.slice(0, 3).map((link) => link.url)).toEqual([
    'https://stats.gov.au/2025/0', 'https://stats.gov.au/2020/0', 'https://stats.gov.au/2015/0',
  ]);
});

it('preserves a readable review source when the configured model fails', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const { chat, adaptive } = setup(); chat.planDataDocument.mockRejectedValue(new Error('timeout'));
  jest.spyOn(global, 'fetch').mockResolvedValue(new Response('<title>Data</title><p>Complex presentation awaiting extraction</p>', { headers: { 'content-type': 'text/html' } }));
  const service = new SiteDataDiscoveryService({} as DocumentParserService, new ConfigService(), adaptive);
  const files = await service.discover([{ sourceUrl: 'https://stats.gov.au/' }], 'annual data');
  expect(files[0]).toMatchObject({ storageType: 'knowledge', recordCount: 0,
    metadata: { adaptiveExtraction: { status: 'model_failed' } } });
});

it('follows only model-selected sibling-domain links and handles unquoted hrefs', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const root = 'https://home.agency.gov/data'; const target = 'https://data.agency.gov/table';
  const { chat, adaptive } = setup();
  chat.planDataDocument.mockResolvedValueOnce({ series: [], linkIds: ['link:0'], reason: '原始表格入口' })
    .mockResolvedValueOnce(annualPlan());
  const fetch = jest.spyOn(global, 'fetch').mockImplementation(async (url) => new Response(String(url) === root
    ? `<a href=${target}>A</a><a href=https://untrusted.org/data>unknown</a>`
    : '<title>Australia population</title><p>人</p><table><tr><td>Year<td>Population<tr><td>2020<td>25<tr><td>2021<td>26</table>',
  { headers: { 'content-type': 'text/html' } }));
  const service = new SiteDataDiscoveryService({} as DocumentParserService, new ConfigService(), adaptive);
  const result = await service.discover([{ sourceUrl: root }], 'population 2020-2021', { structuredIntent: true, context });
  expect(result.find((file) => file.sourceUrl === target)?.recordCount).toBe(2);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([root, target]);
});

it('honors caller restrictions even when the model selects a real sibling link', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const { chat, adaptive } = setup();
  chat.planDataDocument.mockResolvedValue({ series: [], linkIds: ['link:0'], reason: '入口' });
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('<a href=https://data.agency.gov/table>A</a>', { headers: { 'content-type': 'text/html' } }));
  const service = new SiteDataDiscoveryService({} as DocumentParserService, new ConfigService(), adaptive);
  await service.discover([{ sourceUrl: 'https://home.agency.gov/data' }], 'annual data', { allowUrl: (url) => new URL(url).hostname === 'home.agency.gov' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('does not cross private public-suffix tenants on redirects', async () => {
  (lookup as jest.Mock).mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://other.github.io/data.csv' } }));
  const service = new SiteDataDiscoveryService({} as DocumentParserService, new ConfigService());
  expect(await service.discover([{ sourceUrl: 'https://agency.github.io/data.csv' }], 'annual data')).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
});
