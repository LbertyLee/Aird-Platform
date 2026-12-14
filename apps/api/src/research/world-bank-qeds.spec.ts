import { WorldBankDataService, worldBankYearEndDebtUrl } from './world-bank-data.service';
import { AnnualResearchService } from './annual-research.service';
import { ConfigService } from '@nestjs/config';
import { QEDS_EXTERNAL_DEBT } from './world-bank-indicators';

const plan = { countries: ['USA', 'AUS'], regions: [], entities: [], indicators: ['DT.DOD.DECT.CD'],
  timeRanges: ['2020', '2021'], sources: ['World Bank'], intent: 'lookup' as const, confidence: 1, explanation: '' };
function data(country: string, period: string, value: number | null, code: string = QEDS_EXTERNAL_DEBT.code) {
  return { country: { id: country, value: country === 'USA' ? 'United States' : 'Australia' },
    countryiso3code: code === QEDS_EXTERNAL_DEBT.code ? '' : country,
    indicator: { id: code, value: code }, date: period, value };
}
function mockApi(qeds: unknown[], annual: unknown[] = [], qedsStatus = 200) {
  return jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
    const quarterly = String(url).includes(QEDS_EXTERNAL_DEBT.code);
    return new Response(JSON.stringify([{ pages: 1, total: quarterly ? qeds.length : annual.length,
      sourceid: quarterly ? '22' : '6', lastupdated: '2026-10-30' }, quarterly ? qeds : annual]), {
      status: quarterly ? qedsStatus : 200, headers: { 'content-type': 'application/json' },
    });
  });
}
afterEach(() => jest.restoreAllMocks());

it('uses source 22, quarterly date range and enough page capacity', () => {
  const url = worldBankYearEndDebtUrl(['USA', 'AUS'], 2015, 2025);
  expect(url.searchParams.get('source')).toBe('22');
  expect(url.searchParams.get('date')).toBe('2015Q4:2025Q4');
  expect(Number(url.searchParams.get('per_page'))).toBeGreaterThanOrEqual(82);
});

it('fills empty IDS results using only finite Q4 values and the real country.id field', async () => {
  const fetch = mockApi([data('USA', '2020Q4', 10), data('AUS', '2021Q4', 20),
    data('USA', '2021Q3', 30), data('USA', '2021Q4', null), data('GBR', '2020Q4', 99),
    data('AUS', '2019Q4', 40), data('AUS', '2020Q4', 50, 'wrong.code')]);
  const datasets = await new WorldBankDataService().fetch(plan, '');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(datasets).toHaveLength(1);
  expect(datasets[0].structuredData).toHaveLength(2);
  expect(datasets[0].structuredData[0]).toMatchObject({ countryCode: 'USA', year: 2020, value: 10,
    sourcePeriod: '2020Q4', sourceFrequency: 'quarterly', periodSelection: 'Q4_year_end', sourceDatabase: '22', sourceLastUpdated: '2026-10-30' });
});

it('keeps existing IDS cells and supplements only their missing country/year cells', async () => {
  mockApi([data('USA', '2020Q4', 999), data('AUS', '2020Q4', 20)], [data('USA', '2020', 10, 'DT.DOD.DECT.CD')]);
  const datasets = await new WorldBankDataService().fetch({ ...plan, timeRanges: ['2020'] }, '');
  expect(datasets.flatMap((d) => d.structuredData).map((row) => row.value)).toEqual([10, 20]);
});

it('does not query QEDS when IDS coverage is complete or for another metric', async () => {
  const fetch = mockApi([], [data('USA', '2020', 10, 'DT.DOD.DECT.CD'), data('AUS', '2020', 20, 'DT.DOD.DECT.CD')]);
  await new WorldBankDataService().fetch({ ...plan, timeRanges: ['2020'] }, '');
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockClear();
  await new WorldBankDataService().fetch({ ...plan, indicators: ['SP.POP.TOTL'] }, '');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('honors source restrictions and keeps Q4 missing when the QEDS endpoint fails', async () => {
  const fetch = mockApi([], [], 403);
  const datasets = await new WorldBankDataService().fetch(plan, '', (url) => !url.includes(QEDS_EXTERNAL_DEBT.code));
  expect(datasets).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockClear();
  expect(await new WorldBankDataService().fetch(plan, '')).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('passes QEDS through real annual coverage with original quarter and code in citations', async () => {
  mockApi(['USA', 'AUS'].flatMap((country) => [data(country, '2020Q4', 10), data(country, '2021Q4', 20)]));
  const discovery = { discover: jest.fn() };
  const annual = new AnnualResearchService({ findCachedStructuredSources: async () => [] } as never,
    new WorldBankDataService(), {} as never, new ConfigService(), discovery as never, { configured: false } as never);
  const result = await annual.retrieve('test', { version: 1, entities: [
    { kind: 'country', code: 'USA', name: '美国' }, { kind: 'country', code: 'AUS', name: '澳大利亚' }],
    years: [2020, 2021], metrics: ['external_debt_stocks_usd'], sources: ['https://data.worldbank.org'], sourcePolicy: 'prefer' });
  expect(result.coverage).toMatchObject({ status: 'complete', verified: 4, expected: 4 });
  expect(result.observations[0].citation).toMatchObject({ indicator: QEDS_EXTERNAL_DEBT.code, sourcePeriod: '2020Q4', periodSelection: 'Q4_year_end' });
  expect(discovery.discover).not.toHaveBeenCalled();
  expect(result.trace.rounds[1].actions?.[0].status).toContain('Q4 年末余额');
});
