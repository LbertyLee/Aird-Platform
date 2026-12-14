import { ConfigService } from '@nestjs/config';
import type { AnnualRequirements } from '@agent/contracts';
import { AnnualResearchService } from './annual-research.service';

const scope: AnnualRequirements = {
  version: 1, entities: [{ kind: 'country', code: 'USA', name: '美国' }, { kind: 'country', code: 'AUS', name: '澳大利亚' }],
  years: [2020], metrics: ['external_debt_stocks_usd'], sources: ['https://data.worldbank.org'], sourcePolicy: 'prefer',
};
const url = 'https://www.abs.gov.au/data/external-debt.csv';
function setup() {
  const repository = { findCachedStructuredSources: jest.fn().mockResolvedValue([]),
    createSource: jest.fn().mockImplementation(async (input) => ({ id: 'table', ...input })) };
  const bank = { fetch: jest.fn().mockResolvedValue([]) };
  const discovery = { discover: jest.fn().mockResolvedValue([]) };
  const summary = { attempted: 1, succeeded: 1, failed: 0, skipped: 0, results: [{ sourceId: '', sourceName: '', results: [{ title: 'External debt', url }] }] };
  const exa = { configured: true, isConfigured: jest.fn().mockReturnValue(false),
    discoverSources: jest.fn().mockResolvedValue(summary), searchSources: jest.fn().mockResolvedValue(summary) };
  const service = new AnnualResearchService(repository as never, bank as never, {} as never,
    new ConfigService(), discovery as never, exa as never);
  return { service, repository, bank, discovery, exa };
}
function file(data: unknown) {
  return { title: 'External debt', origin: 'exa', storageType: 'structured', sourceUrl: url,
    textContent: JSON.stringify(data), searchText: '', structuredData: data, recordCount: 1 };
}

it('continues from an empty preferred API to site discovery, preserves raw tables and validates annual observations', async () => {
  const { service, discovery, exa } = setup();
  discovery.discover.mockResolvedValue([file([{ countryCode: 'AUS', year: 2020, indicatorCode: 'external_debt_stocks_usd', value: 100, unit: '美元' }])]);
  const result = await service.retrieve('owner', scope);
  expect(exa.discoverSources).toHaveBeenNthCalledWith(1, expect.stringContaining('United States Australia'), scope.sources, 'exa');
  expect(discovery.discover).toHaveBeenCalledWith([{ sourceUrl: url }], expect.any(String), expect.objectContaining({ structuredIntent: true }));
  expect(result.coverage).toMatchObject({ status: 'partial', verified: 1, expected: 2 });
  expect(result.sources).toHaveLength(1);
  expect(result.trace.rounds).toHaveLength(5);
  expect(exa.discoverSources.mock.calls[1][0]).not.toContain('Australia');
  expect(exa.discoverSources.mock.calls[1][1]).toEqual([]);
});

it('keeps quarterly or incompatible-currency data for review without counting it as annual USD data', async () => {
  const { service, discovery } = setup();
  discovery.discover.mockResolvedValue([file([
    { countryCode: 'AUS', year: '2020-Q4', indicatorCode: 'external_debt_stocks_usd', value: 100, unit: '美元' },
    { countryCode: 'AUS', year: 2020, indicatorCode: 'external_debt_stocks_usd', value: 100, unit: 'AUD million' },
  ])]);
  const result = await service.retrieve('owner', scope);
  expect(result.coverage.verified).toBe(0);
  expect(result.sources[0].metadata).toMatchObject({ annualReview: true, annualVerifiedRows: 0 });
  expect(result.trace.stopReason).toBe('review_required');
});

it('respects only-source restrictions and never starts unrestricted discovery', async () => {
  const { service, discovery, exa } = setup();
  await service.retrieve('owner', { ...scope, sourcePolicy: 'only' });
  expect(exa.searchSources).toHaveBeenCalled();
  expect(exa.discoverSources).not.toHaveBeenCalled();
  expect(discovery.discover).not.toHaveBeenCalled(); // ABS result is outside World Bank scope.
});

it('reports the missing web provider explicitly', async () => {
  const { service, exa } = setup();
  exa.configured = false;
  const result = await service.retrieve('owner', scope);
  expect(result.trace.rounds.at(-1)?.actions?.[0].status).toContain('未配置可用联网搜索服务');
  expect(exa.discoverSources).not.toHaveBeenCalled();
});

it('can use the DeepSeek provider when Exa is unavailable', async () => {
  const { service, exa } = setup();
  exa.configured = false;
  exa.isConfigured.mockReturnValue(true);
  await service.retrieve('owner', scope);
  expect(exa.discoverSources).toHaveBeenCalledWith(expect.any(String), scope.sources, 'deepseek');
});

it('does not search when the annual coverage is already complete', async () => {
  const { service, bank, exa } = setup();
  bank.fetch.mockResolvedValue([{ sourceUrl: 'https://api.worldbank.org/v2/', structuredData:
    scope.entities.map((entity) => ({ countryCode: entity.code, year: 2020, indicatorCode: 'DT.DOD.DECT.CD', value: 100, unit: '美元' })) }]);
  const result = await service.retrieve('owner', scope);
  expect(result.coverage.status).toBe('complete');
  expect(exa.discoverSources).not.toHaveBeenCalled();
});

it('records failed searches without claiming there are no data anywhere', async () => {
  const { service, exa } = setup();
  exa.discoverSources.mockRejectedValue(new Error('search unavailable'));
  const result = await service.retrieve('owner', scope);
  expect(result.trace.rounds.at(-1)).toMatchObject({ attempted: 1, failed: 1, hits: 0 });
});

it.each(['external_debt_stocks_usd', 'population_total', 'unemployment_rate'] as const)
('fills missing observations from a second site for %s', async (metric) => {
  const { service, discovery, exa } = setup();
  const unit = metric === 'population_total' ? '人' : metric === 'unemployment_rate' ? '%' : '美元';
  const firstUrl = 'https://www.abs.gov.au/first.csv';
  const secondUrl = 'https://www.treasury.gov/second.csv';
  exa.discoverSources.mockImplementation(async (_query, sites) => ({
    attempted: 1, succeeded: 1, failed: 0, skipped: 0,
    results: [{ sourceId: '', sourceName: '', results: [{ title: 'Annual table', url: sites.length ? firstUrl : secondUrl }] }],
  }));
  discovery.discover.mockImplementation(async (roots) => {
    const first = roots[0].sourceUrl === firstUrl;
    return [{ ...file([{ countryCode: first ? 'AUS' : 'USA', year: 2020, indicatorCode: metric, value: 100, unit }]),
      sourceUrl: first ? firstUrl : secondUrl }];
  });
  const result = await service.retrieve('owner', { ...scope, metrics: [metric] });
  expect(result.coverage).toMatchObject({ status: 'complete', verified: 2, expected: 2 });
  expect(exa.discoverSources).toHaveBeenCalledTimes(2);
  expect(exa.discoverSources.mock.calls[1][0]).not.toContain('Australia');
  expect(exa.discoverSources.mock.calls[1][1]).toEqual([]);
  expect(result.observations.map((row) => row.sourceUrl)).toEqual(expect.arrayContaining([firstUrl, secondUrl]));
});

it('switches sites when the preferred site returns an irrelevant page and never downloads the same page twice', async () => {
  const { service, discovery, exa } = setup();
  await service.retrieve('owner', scope);
  expect(exa.discoverSources).toHaveBeenCalledTimes(3);
  expect(exa.discoverSources.mock.calls[0][1]).toEqual(scope.sources);
  expect(exa.discoverSources.mock.calls[1][1]).toEqual([]);
  expect(discovery.discover).toHaveBeenCalledTimes(1);
});

it('continues across search failures and stops once the next source fills all cells', async () => {
  const { service, discovery, exa } = setup();
  exa.discoverSources.mockRejectedValueOnce(new Error('provider timeout'));
  discovery.discover.mockResolvedValue([file(scope.entities.map((entity) => ({
    countryCode: entity.code, year: 2020, indicatorCode: 'external_debt_stocks_usd', value: 100, unit: '美元',
  })))]);
  const result = await service.retrieve('owner', scope);
  expect(result.coverage.status).toBe('complete');
  expect(exa.discoverSources).toHaveBeenCalledTimes(2);
  expect(result.trace.rounds[2].failed).toBe(1);
});

it('queries only the remaining years and keeps conflicting source values visible', async () => {
  const { service, bank, discovery } = setup();
  const originalUrl = 'https://api.worldbank.org/v2/';
  bank.fetch.mockResolvedValue([{ sourceUrl: originalUrl, structuredData: [
    { countryCode: 'USA', year: 2020, indicatorCode: 'DT.DOD.DECT.CD', value: 100, unit: '美元' },
  ] }]);
  discovery.discover.mockResolvedValueOnce([file([
    { countryCode: 'USA', year: 2021, indicatorCode: 'external_debt_stocks_usd', value: 150, unit: '美元' },
    { countryCode: 'USA', year: 2020, indicatorCode: 'external_debt_stocks_usd', value: 200, unit: '美元' },
  ])]);
  const result = await service.retrieve('owner', { ...scope, entities: [scope.entities[0]], years: [2020, 2021] });
  expect(result.coverage.cells.find((cell) => cell.year === 2020)?.status).toBe('conflict');
  expect(result.coverage.cells.find((cell) => cell.year === 2021)?.status).toBe('verified');
});

it('attempts every requested metric instead of permanently keeping only the first three', async () => {
  const { service, exa } = setup();
  const metrics = ['gdp_current_usd', 'gdp_per_capita', 'gdp_real_growth', 'population_total', 'population_growth', 'crude_birth_rate', 'unemployment_rate', 'cpi_inflation', 'external_debt_stocks_usd'] as const;
  await service.retrieve('owner', { ...scope, metrics: [...metrics] });
  const queries = exa.discoverSources.mock.calls.map(([query]) => query).join('\n');
  expect(queries).toContain('External debt stocks');
  expect(queries).toContain('GDP per capita');
  expect(queries).toContain('Unemployment');
  expect(exa.discoverSources.mock.calls).toHaveLength(9);
});
