import { annualMetricLabels } from '@agent/contracts';
import type {
  AnnualCoverage,
  AnnualMetric,
  AnnualRequirements,
} from '@agent/contracts';
import { countryCode } from '../common/utils/query-countries';
import { pearsonCorrelation } from '../common/utils/pearson-correlation';
import {
  canonicalQueryRegion,
  isProvinceLevelRegion,
} from '../common/utils/query-regions';
import {
  normalizeUnit,
  unitDimension,
  unitFactor,
} from '../modules/analysis/unit-normalize';
import { worldBankAnnualIndicator } from './world-bank-indicators';

export function annualSourceAllowed(
  scope: AnnualRequirements,
  sourceUrl: string,
): boolean {
  try {
    const candidate = new URL(sourceUrl);
    if (
      !['http:', 'https:'].includes(candidate.protocol) ||
      candidate.username ||
      candidate.password
    )
      return false;
    if (scope.sourcePolicy === 'prefer') return true;
    return scope.sources.some((source) => {
      const allowed = new URL(source);
      const host = allowed.hostname.replace(/^www\./, '');
      const domain = host === 'data.worldbank.org' ? 'worldbank.org' : host;
      const basePath = allowed.pathname.replace(/\/$/, '');
      return (
        (candidate.hostname === domain ||
          candidate.hostname.endsWith(`.${domain}`)) &&
        (!basePath ||
          candidate.pathname === basePath ||
          candidate.pathname.startsWith(`${basePath}/`)) &&
        (!allowed.search || candidate.search === allowed.search)
      );
    });
  } catch {
    return false;
  }
}

export type AnnualRow = {
  indicatorCode: AnnualMetric;
  indicator: string;
  entity: string;
  entityCode: string;
  year: number;
  value: number;
  unit: string;
  sourceUrl: string;
  verification: 'verified' | 'pending_review';
  citation?: object;
  originalValue?: number;
  originalUnit?: string;
  inputs?: AnnualRow[];
  exchangeRate?: AnnualExchangeRate;
};

export type AnnualExchangeRate = {
  year: number;
  cnyPerUsd: number;
  sourceUrl: string;
  indicatorCode: 'PA.NUS.FCRF';
};

const tableMetricLabels = new Map<string, AnnualMetric>([
  ['粗出生率', 'crude_birth_rate'],
  ['地区生产总值', 'regional_gdp_current_cny'],
  ['地区生产总值(现价)', 'regional_gdp_current_cny'],
  ['年底常住人口', 'regional_resident_population'],
]);
for (const [metric, label] of Object.entries(annualMetricLabels)) {
  tableMetricLabels.set(label.normalize('NFKC'), metric as AnnualMetric);
}

export function readAnnualTableRows(
  scope: AnnualRequirements,
  data: unknown,
  sourceUrl: string,
): AnnualRow[] {
  if (!Array.isArray(data) || !annualSourceAllowed(scope, sourceUrl)) return [];
  return data.flatMap((value, rowIndex) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const row = value as Record<string, unknown>;
    // A model may understand a date, but it may not silently turn a quarterly or
    // point-in-time series into an annual observation to close a coverage gap.
    if (row.extractionMethod === 'model_layout' && ((row.frequency !== 'annual' &&
        !(row.periodSelection === 'year_end_stock' && typeof row.year === 'number' && row.sourcePeriod === row.period)) || row.unitAmbiguous === true)) return [];
    const entityName = String(
      row.entity ??
        row.region ??
        row.country ??
        row['地区'] ??
        row['省份'] ??
        row['城市'] ??
        row['国家'] ??
        '',
    )
      .trim()
      .normalize('NFKC');
    const entity = scope.entities.find(
      (item) =>
        item.code === (row.entityCode ?? row.countryCode) ||
        (row.entityCode == null &&
          row.countryCode == null &&
          (item.name === entityName ||
            (item.kind === 'region' &&
              canonicalQueryRegion(entityName) === item.code) ||
            (item.kind === 'country' &&
              countryCode(entityName) === item.code))),
    );
    if (!entity) return [];
    const year = Number(
      String(row.year ?? row['年份'] ?? row['年度'] ?? row['年份(年)'] ?? '')
        .trim()
        .normalize('NFKC')
        .replace(/年$/, ''),
    );
    const label = String(row.indicator ?? row['指标'] ?? '')
      .normalize('NFKC')
      .trim();
    const lookup = (text: string) =>
      tableMetricLabels.get(text) ??
      scope.metrics.find((metric) => {
        const indicator = worldBankAnnualIndicator(metric);
        return indicator?.label === text || indicator?.code === text;
      });
    const parse = (
      code: unknown,
      field: string,
      unit: unknown,
      observationYear = year,
    ) => {
      const metric = scope.metrics.find((item) => item === code);
      if (!metric || !scope.years.includes(observationYear)) return [];
      const observation = annualRow(
        metric,
        entity,
        observationYear,
        row[field],
        unit,
        sourceUrl,
        { rowIndex, field, ...(row.citation && typeof row.citation === 'object' ? { evidence: row.citation } : {}) },
      );
      return observation ? [observation] : [];
    };
    const unit = row.unit ?? row['单位'];
    if (label || row.indicatorCode != null) {
      const code = row.indicatorCode ?? lookup(label);
      const metric = typeof code === 'string' ? (lookup(code) ?? code) : code;
      if (row.value != null || row['数值'] != null)
        return parse(metric, row.value != null ? 'value' : '数值', unit);
      return Object.keys(row).flatMap((field) => {
        const header = /^((?:19|20|21)\d{2})年?$/.exec(
          field.normalize('NFKC').trim(),
        );
        return header ? parse(metric, field, unit, Number(header[1])) : [];
      });
    }
    return Object.keys(row).flatMap((field) => {
      const header = field.normalize('NFKC').trim();
      const suffix = header.match(/^(.*?)\s*\(([^()]+)\)$/);
      const code = lookup(header) ?? (suffix ? lookup(suffix[1]) : undefined);
      return code
        ? parse(code, field, lookup(header) ? unit : (suffix?.[2] ?? unit))
        : [];
    });
  });
}

export function annualRow(
  metric: AnnualMetric,
  entity: AnnualRequirements['entities'][number],
  year: number,
  value: unknown,
  rawUnit: unknown,
  sourceUrl: string,
  citation?: object,
): AnnualRow | undefined {
  const text = typeof value === 'string' ? value.normalize('NFKC').trim() : '';
  const numeric =
    typeof value === 'number'
      ? value
      : /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(text)
        ? Number(text.replace(/,/g, ''))
        : NaN;
  if (!Number.isFinite(numeric) || typeof rawUnit !== 'string' || !sourceUrl)
    return;
  const raw = normalizeUnit(rawUnit);
  const dimension = unitDimension(raw);
  const expectedUnit =
    worldBankAnnualIndicator(metric)?.unit ??
    (metric === 'regional_resident_population' ? '人' : undefined);
  const unit = expectedUnit ?? (dimension === 'currency-usd' ? '美元' : '元');
  const targetFactor = unit === '人' ? 1 : unitFactor(unit);
  const rawFactor =
    unit === '人' && !/^(?:万|百万)人$/.test(raw) ? null : unitFactor(raw);
  const factor =
    raw === unit
      ? 1
      : unitDimension(unit) === dimension &&
          targetFactor !== null &&
          rawFactor !== null
        ? rawFactor / targetFactor
        : null;
  if (
    factor == null ||
    (numeric < 0 &&
      !['gdp_real_growth', 'population_growth', 'cpi_inflation'].includes(
        metric,
      )) ||
    (metric === 'regional_gdp_current_cny' && dimension !== 'currency-cny') ||
    (metric === 'regional_goods_trade_total' &&
      !['currency-cny', 'currency-usd'].includes(dimension)) ||
    metric === 'regional_goods_trade_to_gdp'
  )
    return;
  const normalized = numeric * factor;
  if (!Number.isFinite(normalized)) return;
  return {
    indicatorCode: metric,
    indicator: annualMetricLabels[metric],
    entity: entity.name,
    entityCode: entity.code,
    year,
    value: normalized,
    unit,
    sourceUrl,
    originalValue: numeric,
    originalUnit: rawUnit,
    verification: 'verified',
    citation,
  };
}

export function assessAnnualCoverage(
  scope: AnnualRequirements,
  rows: AnnualRow[],
  reviewTables: Array<{
    metric: AnnualMetric;
    year: number;
    sourceUrl: string;
  }> = [],
  exchangeRates: AnnualExchangeRate[] = [],
) {
  const cells: AnnualCoverage['cells'] = [];
  const observations: AnnualRow[] = [];
  for (const entity of scope.entities) {
    for (const year of scope.years) {
      const inputs = new Map<AnnualMetric, AnnualRow>();
      for (const metric of scope.metrics.filter(
        (code) => code !== 'regional_goods_trade_to_gdp',
      )) {
        const matching = rows.filter(
          (row) =>
            row.indicatorCode === metric &&
            row.entityCode === entity.code &&
            row.year === year &&
            annualSourceAllowed(scope, row.sourceUrl),
        );
        const usable = matching.filter(
          (row) => row.verification === 'verified',
        );
        const first = usable[0];
        const conflict =
          first &&
          usable.some(
            (row) =>
              row.unit !== first.unit ||
              row.value.toPrecision(12) !== first.value.toPrecision(12),
          );
        const reviewUrls =
          entity.kind === 'region' && isProvinceLevelRegion(entity.code)
            ? reviewTables
                .filter(
                  (item) =>
                    item.year === year &&
                    item.metric === metric &&
                    annualSourceAllowed(scope, item.sourceUrl),
                )
                .map((item) => item.sourceUrl)
            : [];
        const sourceUrls = [...new Set(matching.map((row) => row.sourceUrl))];
        if (conflict)
          cells.push({
            entity: entity.name,
            year,
            metric,
            status: 'conflict',
            sourceUrls,
          });
        else if (first) {
          inputs.set(metric, first);
          observations.push(first);
          cells.push({
            entity: entity.name,
            year,
            metric,
            status: 'verified',
            sourceUrls,
            value: first.value,
            unit: first.unit,
          });
        } else
          cells.push({
            entity: entity.name,
            year,
            metric,
            status:
              matching.length || reviewUrls.length
                ? 'pending_review'
                : 'missing',
            sourceUrls: [...new Set([...sourceUrls, ...reviewUrls])],
          });
      }
      if (!scope.metrics.includes('regional_goods_trade_to_gdp')) continue;
      const gdp = inputs.get('regional_gdp_current_cny');
      const trade = inputs.get('regional_goods_trade_total');
      const metric = 'regional_goods_trade_to_gdp';
      const rate =
        trade?.unit === '美元' && gdp?.unit === '元'
          ? exchangeRates.find(
              (item) =>
                item.year === year &&
                Number.isFinite(item.cnyPerUsd) &&
                item.cnyPerUsd > 0 &&
                annualSourceAllowed(scope, item.sourceUrl),
            )
          : undefined;
      const sourceUrls = [
        ...new Set(
          [gdp?.sourceUrl, trade?.sourceUrl, rate?.sourceUrl].filter(
            (url): url is string => !!url,
          ),
        ),
      ];
      const tradeInGdpCurrency =
        trade?.unit === gdp?.unit
          ? trade?.value
          : trade && rate
            ? trade.value * rate.cnyPerUsd
            : undefined;
      const ratio =
        gdp && gdp.value > 0 && tradeInGdpCurrency !== undefined
          ? (tradeInGdpCurrency / gdp.value) * 100
          : undefined;
      if (ratio === undefined || !Number.isFinite(ratio) || !gdp || !trade) {
        cells.push({
          entity: entity.name,
          year,
          metric,
          status: 'insufficient_inputs',
          sourceUrls,
        });
        continue;
      }
      observations.push({
        ...trade,
        indicatorCode: metric,
        indicator: annualMetricLabels[metric],
        value: ratio,
        unit: '%',
        originalValue: ratio,
        originalUnit: '%',
        inputs: [trade, gdp],
        citation: { formula: 'goods-trade-over-gdp-v1' },
        ...(rate ? { exchangeRate: rate } : {}),
      });
      cells.push({
        entity: entity.name,
        year,
        metric,
        status: 'verified',
        sourceUrls,
        value: ratio,
        unit: '%',
      });
    }
  }
  const verified = observations.length;
  const coverage: AnnualCoverage = {
    status:
      verified === cells.length
        ? 'complete'
        : verified
          ? 'partial'
          : 'unavailable',
    verified,
    expected: cells.length,
    cells,
  };
  return { coverage, observations };
}

export function describeAnnualRelationship(scope: AnnualRequirements, observations: AnnualRow[]): string[] {
  if (scope.metrics.length !== 2) return [];
  const [left, right] = scope.metrics;
  const canCompareGrowth = scope.metrics.every((metric) =>
    ['gdp_current_usd', 'gdp_per_capita', 'population_total', 'external_debt_stocks_usd'].includes(metric),
  );
  const findings: string[] = [];
  for (const entity of scope.entities) {
    const byYear = (metric: AnnualMetric) => new Map(
      observations
        .filter((row) => row.entityCode === entity.code && row.indicatorCode === metric)
        .map((row) => [row.year, row.value]),
    );
    const xs = byYear(left);
    const ys = byYear(right);
    const paired = scope.years.flatMap((year) => {
      const x = xs.get(year);
      const y = ys.get(year);
      return x === undefined || y === undefined ? [] : [{ year, x, y }];
    });
    const level = pearsonCorrelation(paired);
    const growth = canCompareGrowth ? paired.flatMap(({ year, x, y }) => {
      const previousX = xs.get(year - 1);
      const previousY = ys.get(year - 1);
      return previousX && previousY && previousX > 0 && previousY > 0
        ? [{ x: x / previousX - 1, y: y / previousY - 1 }]
        : [];
    }) : [];
    const yearOnYear = pearsonCorrelation(growth);
    const label = entity.name + '的' + annualMetricLabels[left] + '与' + annualMetricLabels[right];
    findings.push(`${label}共有 ${paired.length} 个共同核验年份。${
      level === null ? '有效配对不足或序列没有变化，无法计算水平相关性。' : `水平值的皮尔逊相关系数为 ${level.toFixed(3)}。`
    }${
      yearOnYear === null ? '' : `连续年份的同比增速相关系数为 ${yearOnYear.toFixed(3)}（${growth.length} 对）。`
    }`);
  }
  return findings;
}
