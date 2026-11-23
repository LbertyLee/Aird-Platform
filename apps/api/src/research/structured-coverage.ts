import type { ResearchQueryPlan } from '../modules/search/research-query-plan';
import { metricTranslationKey } from '../modules/search/research-metric-aliases';
import { QUERY_COUNTRIES } from '../common/utils/query-countries';
import type { SourceEntity } from './research.types';

function regionKey(value: string): string {
  const normalized = value.trim().toLowerCase();
  const country = QUERY_COUNTRIES.find((aliases) =>
    aliases.some((alias) => alias.toLowerCase() === normalized),
  );
  return country?.[0] ?? normalized.replace(/(省|市)$/, '');
}

/** Only proven annual observations can suppress external retrieval. */
export function structuredCoverageComplete(
  sources: SourceEntity[],
  plan: ResearchQueryPlan,
): boolean {
  const regions = [
    ...new Set(
      (plan.regions?.length ? plan.regions : (plan.entities ?? [])).map(
        regionKey,
      ),
    ),
  ];
  const metrics = [...new Set((plan.metrics ?? []).map(metricTranslationKey))];
  const periods = plan.periods ?? [];
  if (
    !regions.length ||
    !metrics.length ||
    !periods.length ||
    plan.dimensions?.length
  )
    return false;
  const rows = sources
    .flatMap((source) =>
      Array.isArray(source.structuredData) ? source.structuredData : [],
    )
    .filter(
      (row): row is Record<string, unknown> =>
        !!row && typeof row === 'object' && !Array.isArray(row),
    );
  return regions.every((region) =>
    metrics.every((metric) =>
      periods.every((period) =>
        rows.some((row) => {
          const start = String(row.startTime ?? row.year ?? row.period ?? '');
          const end = String(row.endTime ?? start);
          const value = row.dataValue ?? row.value;
          return (
            regionKey(String(row.region ?? row.entity ?? row.country ?? '')) ===
              region &&
            [
              row.indicatorEnglish,
              row.indicatorChinese,
              row.indicatorCode,
              row.indicatorName,
              row.indicator,
            ].some(
              (name) =>
                typeof name === 'string' &&
                metricTranslationKey(name) === metric,
            ) &&
            start === period &&
            end === period &&
            value !== null &&
            value !== undefined &&
            value !== ''
          );
        }),
      ),
    ),
  );
}
