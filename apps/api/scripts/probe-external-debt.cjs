/* Read-only live diagnostic. Run from apps/api:
 * node -r ts-node/register/transpile-only scripts/probe-external-debt.cjs
 * Does not write application data or call a paid search provider.
 */
require('reflect-metadata');
const fs = require('node:fs');
const path = require('node:path');
const { ConfigService } = require('@nestjs/config');
const ExcelJS = require('exceljs');
const { DocumentParserService } = require('../src/research/document-parser.service');
const { SiteDataDiscoveryService } = require('../src/research/site-data-discovery.service');
const { portalHtmlRows } = require('../src/research/portal-html-tables');
const { readAnnualTableRows } = require('../src/research/annual-observations');
const abs = 'https://www.abs.gov.au/statistics/economy/international-trade/balance-payments-and-international-investment-position-australia/latest-release';
const treasury = 'https://home.treasury.gov/data/treasury-international-capital-tic-system-home-page/tic-forms-instructions/us-gross-external-debt';
const bank = 'https://api.worldbank.org/v2/country/USA;AUS/indicator/DT.DOD.DECT.CD?format=json&date=2015%3A2025&per_page=100';
const requestFailures = [];
const scope = { version: 1, entities: [{ kind: 'country', code: 'USA', name: '美国' }, { kind: 'country', code: 'AUS', name: '澳大利亚' }], years: Array.from({ length: 11 }, (_, i) => 2015 + i), metrics: ['external_debt_stocks_usd'], sources: [], sourcePolicy: 'prefer' };
async function get(url) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
      return response;
    } catch (e) {
      requestFailures.push({ url, attempt, error: e.message });
      if (attempt === 2) throw e;
    }
  }
}
function links(html, base) {
  return [...html.matchAll(/<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi)]
    .flatMap((m) => { try { return [new URL(m[1] || m[2] || m[3], base).href]; } catch { return []; } });
}
async function main() {
  const report = { measuredAt: new Date().toISOString(), query: '美国、澳大利亚 external debt 2015-2025',
    scope, requestFailures, searchProviderTest: 'Not executed: this probe tests public official sources and the real parser, not the deployed search provider or user session.' };
  const parser = new DocumentParserService({ extract: async () => { throw new Error('PDF outside this diagnostic'); } });
  const discovery = new SiteDataDiscoveryService(parser, new ConfigService({ SITE_DISCOVERY_MAX_PAGES: 3, SITE_DISCOVERY_ROOT_BUDGET_MS: 30000, SITE_DISCOVERY_TIMEOUT_MS: 10000 }));
  const wb = await (await get(bank)).json();
  report.worldbank = { url: bank, status: 200, records: wb[1]?.length, nonNull: wb[1]?.filter((x) => x.value != null).length };
  const usHtml = await (await get(treasury)).text();
  const usLinks = [...new Set(links(usHtml, treasury))].filter((url) => /\/debta20(?:1[5-9]|2[0-5])q4\.html$/i.test(url));
  report.usa = { catalog: treasury, catalogStatus: 200, actualCatalogLinks: usLinks.length, observations: [] };
  // Follow only public links actually present in the official catalogue. Keep redirects in evidence.
  for (let offset = 0; offset < usLinks.length; offset += 3) {
    const batch = await Promise.all(usLinks.slice(offset, offset + 3).map(async (url) => {
      try {
        const r = await get(url); const html = await r.text();
        const plain = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        const total = plain.match(/Gross External Debt Position\s+([\d,]+)/i);
        const parsed = portalHtmlRows(html);
        return { linkedUrl: url, finalUrl: r.url, status: r.status, period: plain.match(/as of December 31, \d{4}/i)?.[0],
          unit: plain.match(/U\.S\. Dollars in Millions/i)?.[0], totalMillionsUsd: total ? Number(total[1].replace(/,/g, '')) : null,
          currentHtmlParserRows: parsed.length, currentAnnualVerified: readAnnualTableRows(scope, parsed, r.url).length };
      } catch (e) { return { linkedUrl: url, error: e.message }; }
    }));
    report.usa.observations.push(...batch);
  }
  report.usa.catalogDiscoveryFiles = (await discovery.discover([{ sourceUrl: treasury }], 'United States gross external debt 2015-2025', { structuredIntent: true })).length;
  const files = await discovery.discover([{ sourceUrl: abs }], 'Australia gross external debt annual data 2015-2025', { structuredIntent: true });
  report.australia = { catalog: abs, files: files.map((f) => ({ url: f.sourceUrl, records: f.recordCount,
    annualVerified: readAnnualTableRows(scope, f.structuredData, f.sourceUrl).length,
    sheets: f.metadata?.sheets })), rawSeries: [] };
  const table = files.find((f) => /\/5302017\.xlsx/.test(f.sourceUrl || ''));
  if (table) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(await (await get(table.sourceUrl)).arrayBuffer()));
    const sheet = workbook.getWorksheet('Data1');
    const headers = sheet.getRow(1).values;
    const column = headers.findIndex((v) => /^GROSS EXTERNAL DEBT\s*;?$/i.test(String(v).trim()));
    report.australia.rawSeriesHeader = { sheet: 'Data1', headerRow: 1, column, label: headers[column], unit: sheet.getRow(2).getCell(column).text, metadataRows: Array.from({ length: 9 }, (_, i) => sheet.getRow(i + 2).values.slice(1, 3)) };
    for (let i = 11; i <= sheet.rowCount; i++) {
      const cells = sheet.getRow(i).values; const date = cells[1];
      if (date instanceof Date && scope.years.includes(date.getUTCFullYear()) && date.getUTCMonth() === 11)
        report.australia.rawSeries.push({ periodLabel: date.toISOString().slice(0, 10), rawValue: cells[column], note: 'Raw ABS quarterly series; no annualization or AUD/USD conversion performed.' });
    }
  }
  const output = path.resolve(__dirname, '../../../docs/diagnostics/external-debt-live-probe.json');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ output, worldbank: report.worldbank,
    usa: { linkedYearEndTables: usLinks.length, totalsFound: report.usa.observations.filter((x) => x.totalMillionsUsd != null).length, htmlRows: report.usa.observations.reduce((n, x) => n + (x.currentHtmlParserRows || 0), 0), catalogDiscoveryFiles: report.usa.catalogDiscoveryFiles },
    australia: { parsedFiles: files.length, annualVerified: report.australia.files.reduce((n, x) => n + x.annualVerified, 0), rawDecemberObservations: report.australia.rawSeries.length } }, null, 2));
}
main().catch((e) => { console.error(e.message); process.exitCode = 1; });
