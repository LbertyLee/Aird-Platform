import type { ResearchQueryPlan } from '../modules/search/research-query-plan';
import { metricTranslationKey } from '../modules/search/research-metric-aliases';
import {
  countryChineseName,
  countryCode,
} from '../common/utils/query-countries';
import type { SourceEntity } from './research.types';
import { canonicalQueryRegion } from '../common/utils/query-regions';
import {
  normalizeUnit,
  unitDimension,
} from '../modules/analysis/unit-normalize';

export function researchEntityKey(value: string): string {
  const normalized = value.normalize('NFKC').trim().toLowerCase();
  return (
    countryCode(normalized) ?? canonicalQueryRegion(normalized) ?? normalized
  );
}

const entityFields = [
  'region',
  'entity',
  'country',
  'province',
  'city',
  'entityCode',
  'countryCode',
  'GeoFips',
  'GeoName',
  '地区',
  '国家',
  '省份',
  '城市',
  'Country Name',
  'Location',
  'Country or Area',
  'Country/Area',
  'ISO3_Code',
  'ISO3 Code',
];
const metricFields = [
  'indicator',
  'indicatorCode',
  'catalogIndicatorCode',
  'indicatorName',
  'indicatorEnglish',
  'indicatorChinese',
  'Series Name',
  'LineDescription',
  '指标',
];
const periodFields = [
  'year',
  'period',
  'startTime',
  'TimePeriod',
  '年份',
  '年度',
  'Year',
];
const valueFields = [
  'value',
  'metric_value',
  'dataValue',
  'DataValue',
  '数值',
];
const text = (row: Record<string, unknown>, key: string) =>
  String(row[key] ?? '').trim();
const numeric = (value: unknown) =>
  typeof value === 'number'
    ? Number.isFinite(value)
    : typeof value === 'string' &&
      /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?%?$/.test(
        value.normalize('NFKC').trim(),
      );
const unitIsAmbiguous = (row: Record<string, unknown>) =>
  row.unitAmbiguous === true ||
  text(row, 'unitAmbiguous').toLowerCase() === 'true';
const metricKey = (
  term: string,
  translations?: Array<{ zh: string; en: string }>,
) => {
  const normalized = metricTranslationKey(term);
  const pair = translations?.find(
    (item) =>
      metricTranslationKey(item.zh) === normalized ||
      metricTranslationKey(item.en) === normalized,
  );
  return pair ? metricTranslationKey(pair.zh) : normalized;
};

/** Resolve one requested metric set for filtering and coverage checks. */
export function requestedStructuredMetrics(plan: ResearchQueryPlan): string[] {
  if (plan.requestedMetrics?.length) return [...plan.requestedMetrics];
  const mappings = plan.discovery?.metricMappings ?? [];
  const mapped = new Set(
    mappings.map(({ name }) => metricKey(name, plan.translations)),
  );
  const requested = new Set(
    plan.metrics.map((label) => metricKey(label, plan.translations)),
  );
  const useMappings =
    mapped.size > 0 &&
    [...mapped].every((key) => key && requested.has(key)) &&
    plan.preferredIndicatorCodes.every((code) =>
      mappings.some((mapping) => mapping.code === code),
    );
  if (!useMappings) return [...plan.metrics];
  const phrases = new Set(
    (plan.discovery?.metrics ?? []).map((term) =>
      metricKey(term, plan.translations),
    ),
  );
  return plan.metrics.filter((label) => {
    const key = metricKey(label, plan.translations);
    return !phrases.has(key) || mapped.has(key);
  });
}

function structuredMetricScope(plan: ResearchQueryPlan) {
  const metrics = new Map<string, string>();
  for (const metric of requestedStructuredMetrics(plan)) {
    const key = metricKey(metric, plan.translations);
    if (key && !metrics.has(key)) metrics.set(key, metric);
  }
  const identities: ResearchQueryPlan['metricIdentities'] =
    plan.metricIdentities ?? plan.discovery?.metricMappings ?? [];
  const aliases = new Map<string, string | undefined>();
  const fallbackCodes = new Set(
    plan.preferredIndicatorCodes.map((code) =>
      metricKey(code, plan.translations),
    ),
  );
  for (const { code, name, aliases: labels = [] } of identities) {
    const key = metricKey(name, plan.translations);
    // A known code must respect an explicitly narrowed request.
    if (plan.requestedMetrics?.length || metrics.has(key))
      fallbackCodes.delete(metricKey(code, plan.translations));
    if (!metrics.has(key)) continue;
    for (const term of [code, ...labels]) {
      const alias = metricKey(term, plan.translations);
      if (!alias || metrics.has(alias)) continue;
      // A label shared by two requested indicators cannot prove either one.
      if (!aliases.has(alias)) aliases.set(alias, key);
      else if (aliases.get(alias) !== key) aliases.set(alias, undefined);
    }
  }
  const keyFor = (term: string) => {
    const key = metricKey(term, plan.translations);
    return aliases.get(key) ?? key;
  };
  const keyForRow = (label: string, row: Record<string, unknown>) => {
    const direct = keyFor(label);
    if (metrics.has(direct) || fallbackCodes.has(direct)) return direct;
    const parts = /^(.*?)\s*\(([^()]+)\)$/.exec(label.normalize('NFKC'));
    if (!parts) return direct;
    const unit = normalizeUnit(parts[2]);
    const units = ['unit', '单位']
      .map((field) => normalizeUnit(text(row, field)))
      .filter(Boolean);
    // A literal requested label can carry its unit in the header alone.
    // Resolving a code or alias also requires independent unit evidence.
    if (
      (unitDimension(unit) === 'count' ||
        /^(?:亿|万|百万)?(?:吨|千瓦时|度|户|辆)$/.test(unit)) &&
      (units.length > 0 || metrics.has(metricTranslationKey(parts[1]))) &&
      units.every((value) => value === unit)
    )
      return keyFor(parts[1]);
    return direct;
  };
  return { metrics, keyForRow, fallbackCodes };
}

/** Scope downloaded tables and cached observations before they enter evidence. */
export function selectScopedRows(
  data: unknown,
  plan: ResearchQueryPlan,
): Record<string, unknown>[] {
  if (!Array.isArray(data)) return [];
  const regionTerms = plan.regions?.length ? plan.regions : plan.entities;
  const regions = new Set(regionTerms.map(researchEntityKey));
  const {
    metrics: requested,
    keyForRow,
    fallbackCodes,
  } = structuredMetricScope(plan);
  const metrics = new Set([...requested.keys(), ...fallbackCodes]);
  const periods = new Set(
    plan.periods.map((period) => period.normalize('NFKC').trim()),
  );
  const subannualScope =
    /\b(?:monthly|quarterly|daily|weekly|subannual)\b|月度|季度|每月|逐月|按月|每季|逐季|按季|每日|逐日|按日|日度|周度|每周/i.test(
      [plan.originalQuery || plan.searchQuery, ...(plan.dimensions ?? [])]
        .filter(Boolean)
        .join(' '),
    );
  const annualScope =
    !subannualScope &&
    periods.size > 0 &&
    [...periods].every((period) => /^\d{4}$/.test(period));
  const year = (value: unknown) => {
    const normalized =
      typeof value === 'string' || typeof value === 'number'
        ? String(value).normalize('NFKC').trim()
        : '';
    return (
      /^((?:19|20|21)\d{2})年?$/.exec(normalized)?.[1] ??
      (subannualScope
        ? /(?:^|\D)((?:19|20|21)\d{2})(?!\d)/.exec(normalized)?.[1]
        : undefined)
    );
  };
  return data.flatMap((row: unknown) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
    const values = row as Record<string, unknown>;
    if (
      values.verification === 'pending_review' ||
      values.verification === 'conflict' ||
      unitIsAmbiguous(values)
    )
      return [];
    const frequency = text(values, 'frequency').toLowerCase();
    const sourcePeriod = text(values, 'sourcePeriod').normalize('NFKC');
    const selectedYearEnd =
      values.periodSelection === 'year_end_stock' &&
      typeof values.year === 'number' &&
      (values.period == null ||
        sourcePeriod === text(values, 'period').normalize('NFKC')) &&
      sourcePeriod.match(/\d{4}/)?.[0] === String(values.year) &&
      /^(?:\d{4}\s*[- /]?\s*Q4|Q4\s*[- /]?\s*\d{4}|\d{4}年?\s*第?4季度|\d{4}-12-(?:01|31)(?:T.*)?)$/i.test(
        sourcePeriod,
      );
    if (annualScope && frequency && frequency !== 'annual' && !selectedYearEnd)
      return [];
    if (!regions.size && !metrics.size && !periods.size) return [values];
    const locations = entityFields
      .map((key) => text(values, key))
      .filter(Boolean);
    const matched = locations.some((value) =>
      regions.has(researchEntityKey(value)),
    );
    if (regions.size && !matched) return [];
    // A province field cannot make a row for a different city eligible.
    const localNames = locations.map(canonicalQueryRegion).filter(Boolean);
    if (
      plan.regions?.length &&
      localNames.some((name) => !regions.has(researchEntityKey(name!)))
    )
      return [];

    const matchesMetric = (label: string) =>
      metrics.has(keyForRow(label, values));
    const labels = metricFields.map((key) => text(values, key)).filter(Boolean);
    const metricMatches = labels.some(matchesMetric);
    const explicitPeriod = periodFields
      .map((key) => year(values[key]))
      .find(Boolean);
    const end = text(values, 'endTime');
    if (
      explicitPeriod &&
      ((end && end !== explicitPeriod) ||
        (periods.size && !periods.has(explicitPeriod)))
    )
      return [];
    const scalar = valueFields.find((key) => numeric(values[key]));
    if (
      scalar &&
      !unitIsAmbiguous(values) &&
      (!metrics.size || metricMatches) &&
      (!periods.size || explicitPeriod)
    ) {
      const keys = [
        ...entityFields,
        ...metricFields,
        ...periodFields,
        scalar,
        'endTime',
        'unit',
        '单位',
        'sourceUrl',
        'citation',
        'sourceColumn',
        'sourceArchiveEntry',
        'sourceValue',
        'sourceFileUnit',
        'revision',
        'variant',
        'estimateType',
        'verification',
        'datasetVersionId',
        'category',
        'extractionMethod',
        'frequency',
        'originalUnit',
        'unitAmbiguous',
        'periodSelection',
        'sourcePeriod',
        '__sheet',
        '__originalRow',
        '__originalField',
      ];
      return [
        Object.fromEntries(
          keys
            .filter((key) => Object.hasOwn(values, key))
            .map((key) => [key, values[key]]),
        ),
      ];
    }

    const base = Object.fromEntries(
      [...entityFields, ...periodFields, 'unit', '单位', '__sheet']
        .filter((key) => Object.hasOwn(values, key))
        .map((key) => [key, values[key]]),
    );
    return Object.entries(values).flatMap(([field, value]) => {
      if (!numeric(value)) return [];
      const columnYear = year(field);
      if (
        columnYear &&
        !explicitPeriod &&
        metricMatches &&
        (!periods.size || periods.has(columnYear))
      ) {
        return [
          {
            ...base,
            indicator: labels.find(matchesMetric),
            ...(values.category != null ? { category: values.category } : {}),
            ...(values.unit != null ? { unit: values.unit } : {}),
            year: columnYear,
            value,
            __originalField: field,
          },
        ];
      }
      if ((!periods.size || explicitPeriod) && matchesMetric(field)) {
        return [{ ...base, [field]: value, __originalField: field }];
      }
      return [];
    });
  });
}

export function scopeStructuredSource(
  source: SourceEntity,
  plan: ResearchQueryPlan,
): SourceEntity[] {
  if (source.storageType !== 'structured') return [source];
  const rows = selectScopedRows(source.structuredData, plan);
  if (!rows.length) return [];
  const content = JSON.stringify(rows);
  return [
    {
      ...source,
      structuredData: rows,
      recordCount: rows.length,
      textContent: content,
      excerpt: content.slice(0, 500),
      metadata: { ...source.metadata, structuredData: rows },
    },
  ];
}

/** Check each requested entity, year and metric against scoped numeric rows. */
export function checkStructuredCoverage(
  sources: Pick<SourceEntity, 'storageType' | 'structuredData'>[],
  plan: ResearchQueryPlan,
) {
  const entities = new Map<string, string>();
  for (const entity of plan.regions?.length ? plan.regions : plan.entities) {
    const key = researchEntityKey(entity);
    if (key && !entities.has(key))
      entities.set(key, countryCode(entity) ? countryChineseName(key) : entity);
  }
  const { metrics, keyForRow } = structuredMetricScope(plan);
  const periods = [...new Set(plan.periods)].sort();
  const seenEntities = new Set<string>();
  const observed = new Set<string>();
  const observationKey = (entity: string, metric: string, period: string) =>
    JSON.stringify([entity, metric, period]);

  for (const source of sources) {
    if (
      source.storageType !== 'structured' ||
      !Array.isArray(source.structuredData)
    )
      continue;
    for (const row of selectScopedRows(source.structuredData, plan)) {
      const entity = entityFields
        .map((field) => researchEntityKey(text(row, field)))
        .find((key) => entities.has(key));
      if (!entity) continue;
      seenEntities.add(entity);
      const start =
        text(row, 'startTime') ||
        periodFields.map((field) => text(row, field)).find(Boolean);
      const end = text(row, 'endTime') || start;
      if (!start || start !== end) continue;
      // Scoped wide rows retain the requested metric as the original column name.
      // The initial scoping pass already validated the complete source row,
      // including endTime and unit constraints; do not re-project it here.
      const field = text(row, '__originalField');
      if (field && numeric(row[field])) {
        const metric = keyForRow(field, row);
        if (metrics.has(metric))
          observed.add(
            observationKey(entity, metric, start.replace(/年$/, '')),
          );
      }
      if (!valueFields.some((field) => numeric(row[field]))) continue;
      for (const field of metricFields) {
        const metric = keyForRow(text(row, field), row);
        if (metrics.has(metric))
          observed.add(
            observationKey(entity, metric, start.replace(/年$/, '')),
          );
      }
    }
  }

  const hasAnnualScope =
    entities.size > 0 && metrics.size > 0 && periods.length > 0;
  const gaps: string[] = [];
  for (const [entityKey, entity] of entities) {
    if (!hasAnnualScope) {
      if (!seenEntities.has(entityKey))
        gaps.push(`${entity}在原问题所需范围内的数据`);
      continue;
    }
    for (const [metricKey, metric] of metrics) {
      const missing = periods.filter(
        (period) => !observed.has(observationKey(entityKey, metricKey, period)),
      );
      if (!missing.length) continue;
      const yearRanges: string[] = [];
      for (let index = 0; index < missing.length; index += 1) {
        const first = missing[index];
        let last = first;
        while (Number(missing[index + 1]) === Number(last) + 1) {
          index += 1;
          last = missing[index];
        }
        yearRanges.push(first === last ? first : `${first}–${last}`);
      }
      gaps.push(`${entity} ${metric} ${yearRanges.join('、')} 年`);
    }
  }
  return {
    complete:
      hasAnnualScope &&
      !gaps.length &&
      !plan.dimensions?.length &&
      !plan.entityGroups?.some((group) => !group.sourceUrl),
    gaps,
  };
}
