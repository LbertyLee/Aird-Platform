import { inferQueryRegions } from '../../common/utils/query-regions';
import {
  explicitYearRangePeriods,
  periodsFromRecentYearPhrase,
} from '../../common/utils/recent-years';
import type {
  ResearchSourcePlan,
  SemanticResolution,
} from '../semantic/semantic.types';
import { metricTranslationKey } from './research-metric-aliases';

export const chinaStatisticsSites = [
  'https://www.stats.gov.cn',
  'https://data.stats.gov.cn',
];

export function planChinaRegionalSeries(
  query: string,
  resolution?: SemanticResolution,
  filters?: {
    regions: string[];
    indicators: string[];
    timeRanges: string[];
    sources: string[];
  },
): { needs: string[]; sources: ResearchSourcePlan['sources'] } | null {
  if (
    filters?.sources.length ||
    (/仅限|仅用|只用|只查|只能用|只从|仅从|仅使用|只使用|only\s+from|use\s+only/i.test(
      query,
    ) &&
      !/(?:国家|中国)统计局|stats\.gov\.cn/i.test(query))
  )
    return null;
  const regions = [
    ...new Set([
      ...inferQueryRegions(query.replace(/中国统计局|国家统计局/g, '')),
      ...(filters?.regions ?? []).flatMap(inferQueryRegions),
      ...(resolution?.dimensions ?? [])
        .filter((item) => /^(region|province|city|area)$/.test(item.type))
        .flatMap((item) => inferQueryRegions(item.name)),
    ]),
  ];
  const years = explicitYearRangePeriods(query) ??
    periodsFromRecentYearPhrase(query) ?? [
      ...(query.match(/(?<!\d)(?:19|20|21)\d{2}(?!\d)/g) ?? []),
      ...(filters?.timeRanges ?? []),
    ];
  if (
    !regions.length ||
    !years.length ||
    /月度|季度|预测|原因|影响|排名|monthly|quarterly|forecast|ranking|\bwhy\b/i.test(
      query,
    )
  )
    return null;

  const metrics = [
    ...(filters?.indicators ?? []),
    ...(resolution?.metrics ?? []).map((item) => item.name),
    ...(resolution?.discovery?.metrics ?? []),
  ];
  const distinctMetrics = [
    ...new Map(
      metrics.map((metric) => [metricTranslationKey(metric), metric]),
    ).values(),
  ];
  const period = years.length > 1 ? years[0] + '—' + years.at(-1) : years[0];
  const scope = regions.join(' ') + ' ' + period;
  const terms = distinctMetrics.length ? distinctMetrics.join(' ') : query;
  const needs = regions.flatMap((region) =>
    (distinctMetrics.length ? distinctMetrics : [query]).map(
      (metric) => region + ' ' + period + ' 年度 ' + metric,
    ),
  );

  return {
    needs,
    sources: [
      {
        websiteUrl: chinaStatisticsSites[0],
        query: scope + ' 中国统计年鉴 历年 ' + terms + ' 原始数据表',
        reason: '查找统计年鉴中的年度原表',
      },
      {
        websiteUrl: chinaStatisticsSites[1],
        query: scope + ' 国家数据 分省年度数据 ' + terms,
        reason: '查找分省年度序列入口',
      },
    ],
  };
}
