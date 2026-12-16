import {
  annualMetricLabels,
  annualRequirementsSchema,
  type AnnualMetric,
  type AnnualRequirements,
  type ResearchFilters,
} from '@agent/contracts';
import {
  countryCode,
  countryChineseName,
  inferQueryCountries,
} from '../common/utils/query-countries';
import { inferQueryRegions } from '../common/utils/query-regions';
import {
  explicitYearRangePeriods,
  periodsFromRecentYearPhrase,
} from '../common/utils/recent-years';
import { metricAliases } from '../modules/search/research-metric-aliases';
import {
  entityGroupName,
  officialCountryGroup,
} from '../modules/semantic/entity-group-resolution';
import type { SemanticResolution } from '../modules/semantic/semantic.types';
import {
  WORLD_BANK_INDICATORS,
  worldBankAnnualIndicator,
} from './world-bank-indicators';

const nationalStatistics = 'https://www.stats.gov.cn';
const worldBank = 'https://data.worldbank.org';
const statisticsName = /(?:中国|国家)统计局|stats\.gov\.cn/i;
const bankName = /世界银行|world\s*bank|worldbank\.org/i;
const onlySource =
  /仅限|仅用|只用|只查|只能用|只从|仅从|仅使用|只使用|only\s+from|use\s+only/i;
const alternativeSource =
  /\b(?:IMF|OECD|Eurostat|UN\s*Data|ABS)\b|国际货币基金组织|经合组织|联合国|统计局|统计署|统计年鉴|\b(?:statistics bureau|bureau of statistics|national statistical office)\b/i;
export const annualRelationshipQuery =
  /变化关系|变化.{0,6}关系|相关性|联动|走势对比|共同变化|correlat|relationship|co.?mov/i;

const regionalAliases: Array<[AnnualMetric, RegExp]> = [
  [
    'regional_resident_population',
    /(?:年末|年底|年终)(?:的)?常住人口(?:总数|总量|数量|数)?/i,
  ],
  [
    'regional_goods_trade_total',
    /(?:货物)?进出口(?:贸易)?(?:总值|贸易值|总额|额)|货物贸易总额|货物进口与出口合计/i,
  ],
  [
    'regional_gdp_current_cny',
    /\bGDP\b|(?:地区|国内)生产总值|gross domestic product/i,
  ],
];

// Match the most specific series first so the shorter name does not claim it.
const countryAliases = WORLD_BANK_INDICATORS.flatMap<[AnnualMetric, RegExp]>(
  (item) => {
    switch (item.catalogCode) {
      case 'official_exchange_rate':
        return [];
      case 'cpi_inflation':
        return [
          [
            item.catalogCode,
            /(?:CPI|居民消费价格)(?:年度)?(?:涨幅|上涨率)|通胀率|通货膨胀(?:率)?|inflation/i,
          ],
        ];
      case 'population_total':
        return [
          [
            item.catalogCode,
            /人口(?:总数|总量|数量|规模|数)|总人口|(?:total )?population(?:, total)?/i,
          ],
        ];
      case 'gdp_real_growth':
        return [
          [
            item.catalogCode,
            /(?:实际)?(?:gdp|国内生产总值)\s*(?:实际)?(?:增长率|增速|growth(?: rate)?)|(?:real )?gdp growth/i,
          ],
        ];
      default:
        return [[item.catalogCode, item.pattern]];
    }
  },
);

function matchMetrics(text: string, regional: boolean): AnnualMetric[] {
  const aliases = regional ? regionalAliases : countryAliases;
  const normalized = text.normalize('NFKC').trim();
  const exact = aliases.find(([metric]) =>
    [
      metric,
      annualMetricLabels[metric],
      ...(!regional ? [worldBankAnnualIndicator(metric)?.code] : []),
    ].some((label) => label?.toLowerCase() === normalized.toLowerCase()),
  );
  if (exact) return [exact[0]];

  let remaining = normalized;
  const metrics: AnnualMetric[] = [];
  for (const [metric, pattern] of aliases) {
    const code = !regional ? worldBankAnnualIndicator(metric)?.code : undefined;
    const aliasesWithCode = code
      ? new RegExp(
          '\\b' + code.replaceAll('.', '\\.') + '\\b|' + pattern.source,
          'gi',
        )
      : new RegExp(pattern.source, 'gi');
    const unmatched = remaining.replace(aliasesWithCode, ' ');
    if (unmatched === remaining) continue;
    metrics.push(metric);
    remaining = unmatched;
  }
  return metrics;
}

function yearsIn(text: string): string[] {
  const normalized = text.normalize('NFKC');
  return (
    explicitYearRangePeriods(normalized) ??
    periodsFromRecentYearPhrase(normalized) ??
    normalized.match(/(?<!\d)(?:19|20|21)\d{2}(?!\d)/g) ??
    []
  );
}

export function inferAnnualRequirements(
  rawQuery: string,
  filters?: Partial<ResearchFilters>,
  resolution?: SemanticResolution,
): AnnualRequirements | undefined {
  const query = rawQuery.normalize('NFKC');
  if (
    filters?.libraryIds?.length ||
    /预测|排名|政策|原因|影响|因果|驱动|季度|月度|按月|分季度|forecast|ranking|quarterly|monthly|causality|\bwhy\b/i.test(
      query,
    ) ||
    /(?:自|从)?[12]\d{3}\s*年?\s*(?:以来|至今|起至今|起每年)|\bsince\s+[12]\d{3}\b/i.test(
      query,
    )
  )
    return;

  const selectedSources = filters?.sources ?? [];
  const sourceTexts = selectedSources.length ? selectedSources : [query];
  const sources = [
    ...new Set(
      sourceTexts.flatMap((text) => [
        ...(statisticsName.test(text) ? [nationalStatistics] : []),
        ...(bankName.test(text) ? [worldBank] : []),
      ]),
    ),
  ];
  // Other source names and URL paths are resolved by the general planner.
  const only = selectedSources.length > 0 || onlySource.test(query);
  if (
    selectedSources.some(
      (source) =>
        !/^(?:世界银行|world\s*bank|国家统计局|中国统计局)$/i.test(source),
    ) ||
    /https?:\/\//i.test(query) ||
    (only && sources.length !== 1) ||
    sources.length > 1 ||
    (bankName.test(query) &&
      selectedSources.length &&
      !sources.includes(worldBank)) ||
    (statisticsName.test(query) &&
      selectedSources.length &&
      !sources.includes(nationalStatistics))
  )
    return;

  const officialGroup = officialCountryGroup(query);
  if (
    !officialGroup &&
    (entityGroupName(query) || resolution?.entityGroups?.length)
  )
    return;

  const queryWithoutSource = (officialGroup?.remaining ?? query).replace(
    /(?:中国|国家)统计局|世界银行|world\s*bank/gi,
    '',
  );
  const sourceRegions = inferQueryRegions(queryWithoutSource);
  const regionTerms = filters?.regions?.length
    ? filters.regions
    : sourceRegions.length
      ? sourceRegions
      : [
          ...(resolution?.dimensions ?? [])
            .filter((item) => /^(region|province|city|area)$/.test(item.type))
            .map((item) => item.name),
          ...(resolution?.entities ?? []).map((item) => item.name),
          ...(resolution?.discovery?.entities ?? []),
        ];
  const regions = [...new Set(regionTerms.flatMap(inferQueryRegions))];
  if (officialGroup && regions.length) return;
  if (filters?.regions?.some((name) => inferQueryRegions(name).length !== 1))
    return;
  if (sourceRegions.some((name) => !regions.includes(name))) return;
  const regional = regions.length > 0;

  const queryCountries = inferQueryCountries(queryWithoutSource);
  const countryTerms =
    (filters?.countries?.length ? filters.countries : officialGroup?.countryCodes) ??
    (queryCountries.length
      ? queryCountries
      : [
          ...(resolution?.entities ?? []).map((item) => item.name),
          ...(resolution?.discovery?.entities ?? []),
        ]);
  const countries = [
    ...new Set(
      countryTerms.map(countryCode).filter((code): code is string => !!code),
    ),
  ];
  if (
    filters?.countries?.some((name) => !countryCode(name)) ||
    queryCountries.some((name) => !countries.includes(countryCode(name)!)) ||
    officialGroup?.countryCodes.some((code) => !countries.includes(code)) ||
    (officialGroup && countries.length !== officialGroup.countryCodes.length)
  )
    return;
  if (regional && countries.some((code) => code !== 'CHN')) return;
  if (
    regional
      ? sources.includes(worldBank)
      : sources.includes(nationalStatistics) || alternativeSource.test(queryWithoutSource)
  )
    return;

  const entities: AnnualRequirements['entities'] = regional
    ? regions.map((name) => ({ kind: 'region', code: name, name }))
    : countries.map((code) => ({
        kind: 'country',
        code,
        name: countryChineseName(code),
      }));
  if (
    !entities.length ||
    filters?.entities?.some(
      (name) =>
        !entities.some(
          (entity) =>
            entity.code === (countryCode(name) ?? inferQueryRegions(name)[0]),
        ),
    )
  )
    return;
  if (
    (resolution?.intent === 'analysis' &&
      !annualRelationshipQuery.test(query) &&
      !/比值|比重|占比|依存度|对比|比较|趋势|走势|compare|trend/i.test(query))
  )
    return;
  const semanticEntities = [
    ...(resolution?.entities ?? []).map((item) => item.name),
    ...(resolution?.discovery?.entities ?? []),
  ];
  if (
    !officialGroup &&
    semanticEntities.some((name) => {
      const code = countryCode(name);
      return code
        ? regional
          ? code !== 'CHN'
          : !countries.includes(code)
        : !inferQueryRegions(name).some((region) => regions.includes(region));
    })
  )
    return;

  const requestedYears = yearsIn(query);
  const filteredYears = filters?.timeRanges?.flatMap(yearsIn) ?? [];
  if (
    filters?.timeRanges?.some(
      (range) => !yearsIn(range).length || /季度|月|quarter/i.test(range),
    )
  )
    return;
  const time = resolution?.time;
  const semanticYears =
    time?.type === 'YEAR'
      ? [String(time.value)]
      : time?.type === 'RANGE' && time.start && time.end
        ? yearsIn(`${time.start}-${time.end}`)
        : [];
  const years = [
    ...new Set(
      (filteredYears.length
        ? filteredYears.filter(
            (year) => !requestedYears.length || requestedYears.includes(year),
          )
        : requestedYears.length
          ? requestedYears
          : semanticYears
      ).map(Number),
    ),
  ].sort((a, b) => a - b);
  if (!years.length) return;

  const asksRatio =
    /比值|比重|占比|依存度|占.{0,8}(?:GDP|生产总值)|(?:trade|exports?).{0,20}(?:share of|% of|to)[ -]GDP/i.test(
      query,
    );
  const queryMetrics = matchMetrics(query, regional);
  const isTradeRatio =
    regional &&
    asksRatio &&
    queryMetrics.includes('regional_goods_trade_total') &&
    queryMetrics.includes('regional_gdp_current_cny') &&
    !/人均|per.capita|增速|增长率|同比|不变价|constant|按经营单位|海关关区|服务贸易/i.test(
      query,
    );
  if (asksRatio && !isTradeRatio) return;
  if (
    regional &&
    /人均|per.capita|增速|增长率|同比|不变价|constant|实际GDP|美元.{0,6}GDP|GDP.{0,6}美元|按经营单位|海关关区|服务贸易|进口额与出口额/i.test(
      query,
    )
  )
    return;
  if (
    !regional &&
    /不变价|constant|名义增长|同比|购买力平价|\bPPP\b|人民币|澳元|日元|欧元|英镑|本币|本国货币|local currency|\b(?:AUD|EUR|JPY|GBP)\b|实际\s*GDP(?!\s*(?:增长率|增速))|外债.*(?:偿债|GNI)|(?:居民消费价格指数|消费物价指数|\bCPI\b)(?!\s*(?:年度)?(?:涨幅|上涨率))/i.test(
      query,
    )
  )
    return;

  const resolveTerm = (term: string) => {
    const code = term.trim().toLowerCase();
    if (Object.hasOwn(annualMetricLabels, code))
      return [code as AnnualMetric];
    const matched = matchMetrics(term, regional);
    return matched.length
      ? matched
      : metricAliases(term).flatMap((alias) => matchMetrics(alias, regional));
  };
  const selectedMetrics = (filters?.indicators ?? []).map(resolveTerm);
  if (
    selectedMetrics.some((metrics) => !metrics.length) ||
    (selectedMetrics.length &&
      queryMetrics.some((metric) => !selectedMetrics.flat().includes(metric)))
  )
    return;
  const discoveryMetricGroups = resolution?.discovery?.metricMappings?.length
    ? resolution.discovery.metricMappings.map(({ code, name }) => [code, name])
    : (resolution?.discovery?.metrics ?? []).map((metric) => [metric]);
  const semanticMetrics = [
    ...(resolution?.metrics ?? []).map((metric) => [metric.code, metric.name]),
    ...discoveryMetricGroups,
  ].map((terms) => {
    if (
      isTradeRatio &&
      terms.some((term) => /比值|比重|占比|依存度|% of GDP/i.test(term))
    )
      return ['regional_goods_trade_to_gdp' as const];
    return terms.map(resolveTerm).find((metrics) => metrics.length) ?? [];
  });
  if (semanticMetrics.some((metrics) => !metrics.length)) return;

  // Prefer the explicit wording for closely related series, even if semantic matching is broader.
  const metrics = [
    ...new Set<AnnualMetric>([
      ...queryMetrics,
      ...(selectedMetrics.length
        ? selectedMetrics.flat()
        : queryMetrics.length
          ? []
          : semanticMetrics.flat()),
      ...(isTradeRatio ? ['regional_goods_trade_to_gdp' as const] : []),
    ]),
  ];
  if (
    semanticMetrics.some((group) =>
      group.every((metric) => !metrics.includes(metric)),
    )
  )
    return;
  if (annualRelationshipQuery.test(query) && (regional || metrics.length !== 2)) return;
  if (!regional && !sources.includes(worldBank)) {
    const explicitSeries = metrics.every(
      (metric) =>
        metric === 'external_debt_stocks_usd' ||
        query
          .toUpperCase()
          .includes(worldBankAnnualIndicator(metric)?.code ?? '\0'),
    );
    // A grounded query can default to the known official provider when no source was specified.
    const canUseDefault = resolution && queryMetrics.length > 0 &&
      metrics.every((metric) => queryMetrics.includes(metric));
    if (!explicitSeries && !canUseDefault) return;
    sources.push(worldBank);
  }
  const result = annualRequirementsSchema.safeParse({
    version: 1,
    entities,
    years,
    metrics,
    sources,
    sourcePolicy: only ? 'only' : 'prefer',
  });
  return result.success ? result.data : undefined;
}
