import type { ResearchFilters } from '@agent/contracts';
import type { SemanticResolution } from '../semantic/semantic.types';
import {
  checkStructuredCoverage,
  requestedStructuredMetrics,
  selectScopedRows,
} from '../../research/structured-coverage';
import { buildResearchQueryPlan } from './research-query-plan';

const filters: ResearchFilters = {
  entities: [],
  countries: [],
  regions: [],
  indicators: [],
  timeRanges: [],
  sources: [],
};

function planFor(
  resolution: Partial<SemanticResolution>,
  indicators: string[] = [],
) {
  return buildResearchQueryPlan({
    originalQuery: '美国货物出口额与进口额 2020',
    optimizedQuery: 'annual trade',
    filters: { ...filters, indicators },
    resolution: {
      metrics: [],
      entities: [],
      concepts: [],
      dimensions: [],
      time: { type: 'YEAR', value: 2020 },
      confidence: 1,
      intent: 'metric_query',
      ...resolution,
    },
  });
}

it('separates canonical uncatalogued metrics from navigation phrases', () => {
  const plan = planFor({
    sourcePlan: {
      status: 'ready',
      intentSummary: 'Annual trade',
      sources: [],
      dataNeeds: [],
      allowDiscovery: true,
      translations: [{ zh: '货物出口额', en: 'Goods Exports' }],
    },
    discovery: {
      metricMappings: [{ code: 'goods_exports', name: '货物出口额' }],
      metrics: ['trade', 'Exports'],
      entities: [],
      dataNeeds: [],
      websites: [],
    },
  });

  expect(plan.metrics).toEqual(expect.arrayContaining(['trade', 'Exports']));
  expect(requestedStructuredMetrics(plan)).toEqual([
    '货物出口额',
    'Goods Exports',
  ]);
  const rows = ['Goods Exports', 'Exports'].map((indicator) => ({
    entity: '美国',
    indicator,
    year: 2020,
    value: 10,
  }));
  expect(selectScopedRows(rows, plan)).toEqual([rows[0]]);
});

it('keeps mapped uncatalogued indicators alongside catalog and explicit indicators', () => {
  const plan = planFor(
    {
      metrics: [
        { code: 'goods_exports', name: '货物出口额', indicatorId: 'exports' },
      ],
      discovery: {
        metricMappings: [
          { code: 'goods_exports', name: '货物出口额' },
          { code: 'goods_imports', name: '货物进口额' },
        ],
        metrics: ['trade', '货物进口额', '出口总额'],
        entities: [],
        dataNeeds: [],
        websites: [],
      },
    },
    ['出口总额'],
  );

  expect(requestedStructuredMetrics(plan)).toEqual([
    '货物出口额',
    '货物进口额',
    '出口总额',
  ]);
});

it.each([
  { code: 'gdp_current_usd', name: 'GDP' },
  { code: 'gdp_current_usd', name: 'Gross domestic product' },
  { code: 'provider_gdp', name: 'GDP' },
])('uses one catalog requirement for $code / $name', (mapping) => {
  const name = '国内生产总值(现价美元)';
  const resolution = {
    metrics: [
      { code: 'gdp_current_usd', name, aliases: ['GDP'], indicatorId: 'gdp' },
    ],
    discovery: {
      metricMappings: [mapping],
      metrics: ['national accounts', mapping.name],
      entities: [],
      dataNeeds: [],
      websites: [],
    },
  };
  const plan = planFor(resolution);
  const filtered = planFor(resolution, [mapping.name]);
  expect(requestedStructuredMetrics(filtered)).toEqual([name]);
  expect(plan.metrics).toEqual(
    expect.arrayContaining(['national accounts', mapping.name, name]),
  );
  expect(requestedStructuredMetrics(plan)).toEqual([name]);
  for (const indicator of [name, mapping.name, mapping.code]) {
    const row = { entity: '美国', year: 2020, indicator, value: 10 };
    expect(
      checkStructuredCoverage(
        [{ storageType: 'structured', structuredData: [row] }],
        plan,
      ),
    ).toEqual({ complete: true, gaps: [] });
  }
});

it('does not use an ambiguous alias to choose between catalog series', () => {
  const metrics = [
    { code: 'output_usd', name: '产值(美元)' },
    { code: 'output_cny', name: '产值(人民币)' },
  ];
  const plan = planFor({
    metrics: metrics.map((metric) => ({
      ...metric,
      indicatorId: metric.code,
      aliases: ['产值'],
    })),
    discovery: {
      metricMappings: metrics.map(({ code }) => ({ code, name: '产值' })),
      metrics: ['产值'],
      entities: [],
      dataNeeds: [],
      websites: [],
    },
  });
  const row = { entity: '美国', year: 2020, indicator: '产值', value: 10 };
  expect(requestedStructuredMetrics(plan)).toEqual([
    '产值(美元)',
    '产值(人民币)',
  ]);
  expect(selectScopedRows([row], plan)).toEqual([]);
});

it('keeps distinct currency series required alongside a catalog alias', () => {
  const usd = '国内生产总值(现价美元)';
  const cny = '国内生产总值(现价人民币)';
  const plan = planFor(
    {
      metrics: [
        {
          code: 'gdp_current_usd',
          name: usd,
          indicatorId: 'gdp',
          aliases: ['GDP'],
        },
      ],
      discovery: {
        metricMappings: [
          { code: 'gdp_current_usd', name: 'GDP' },
          { code: 'gdp_current_cny', name: cny },
        ],
        metrics: ['national accounts'],
        entities: [],
        dataNeeds: [],
        websites: [],
      },
    },
    ['GDP'],
  );

  expect(requestedStructuredMetrics(plan)).toEqual([usd, cny]);
  const row = {
    entity: '美国',
    year: 2020,
    indicator: 'gdp_current_usd',
    value: 10,
  };
  expect(
    checkStructuredCoverage(
      [{ storageType: 'structured', structuredData: [row] }],
      plan,
    ),
  ).toEqual({ complete: false, gaps: [`美国 ${cny} 2020 年`] });
});

it('preserves legacy discovery-only indicators when canonical mappings are unavailable', () => {
  const plan = planFor({
    metrics: [
      { code: 'goods_exports', name: '货物出口额', indicatorId: 'exports' },
    ],
    discovery: {
      metrics: ['货物进口额'],
      entities: [],
      dataNeeds: [],
      websites: [],
    },
  });

  expect(requestedStructuredMetrics(plan)).toEqual([
    '货物进口额',
    '货物出口额',
  ]);
});
