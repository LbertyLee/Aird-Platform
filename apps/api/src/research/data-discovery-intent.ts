import type { ResearchQueryPlan } from '../modules/search/research-query-plan';

export type DataDiscoveryContext = {
  translations?: ResearchQueryPlan['translations'];
  discovery?: ResearchQueryPlan['discovery'];
  preferredIndicatorCodes?: string[];
  regions?: string[];
  dimensions?: string[];
  metrics?: string[];
  periods?: string[];
  intent?: string;
  /** Equivalent terms already produced by research planning. */
  terms?: string[];
  metricCodes?: Array<{
    code: string;
    label: string;
    /** Other source-language labels the model may use for the same metric. */
    aliases?: string[];
    unit?: string;
  }>;
  entityCodes?: Array<{ code: string; name: string }>;
  allowYearEndStock?: boolean;
};

/** Detect requests for observations using task structure, not a list of subjects. */
export function needsStructuredDiscovery(
  query: string,
  context: DataDiscoveryContext = {},
): boolean {
  const text = query.normalize('NFKC').trim();
  if (!text) return false;
  const explicitData =
    /数据|数据集|统计表|数值|数量|多少|排名|排行|前\s*\d+|下载|\b(?:data|datasets?|databases?|statistics|values?|figures|rankings?|top\s+\d+|how\s+(?:many|much)|download|csv|excel|xlsx|api)\b/i.test(
      text,
    );
  if (explicitData) return true;
  const explanatory =
    /为什么|为何|原因|政策|定义|含义|什么是|解释|\b(?:why|explain|definition|meaning|policy|policies|what\s+is)\b/i.test(
      text,
    );
  if (explanatory) return false;
  if (
    context.metrics?.length &&
    /^(?:metric_query|lookup|analysis)$/.test(context.intent ?? '')
  )
    return true;
  const temporal =
    /(?:19|20|21)\d{2}|近\s*\d+\s*年|过去\s*\d+\s*年|逐年|每年|年度|季度|月度|历年|\b(?:annual|yearly|quarterly|monthly|historical|time[ -]?series|last\s+\d+\s+years)\b/i.test(
      text,
    ) || !!context.periods?.length;
  const lookup =
    /查找|查询|获取|搜集|收集|对比|比较|趋势|变化|\b(?:find|lookup|retrieve|collect|compare|trend|series)\b/i.test(
      text,
    );
  const range =
    /(?:19|20|21)\d{2}\s*(?:年\s*)?(?:[-–—~至到]|to)\s*(?:19|20|21)\d{2}/i.test(
      text,
    );
  const recurring =
    /逐年|每年|年度|季度|月度|历年|\b(?:annual|yearly|quarterly|monthly|time[ -]?series|last\s+\d+\s+years)\b/i.test(
      text,
    );
  return (
    temporal &&
    (lookup ||
      range ||
      recurring ||
      /[\p{L}].*\d{4}|\d{4}.*[\p{L}]/u.test(text))
  );
}

const stopWords = new Set([
  'find',
  'lookup',
  'retrieve',
  'collect',
  'show',
  'compare',
  'data',
  'dataset',
  'download',
  'annual',
  'yearly',
  'monthly',
  'quarterly',
  'year',
  'years',
  'from',
  'the',
  'and',
  'for',
  'of',
  'in',
  'to',
  'by',
  'last',
  'table',
  'statistics',
  'latest',
  '查找',
  '查询',
  '获取',
  '搜集',
  '收集',
  '分别',
  '根据',
  '数据',
  '统计',
  '统计数据',
  '下载',
  '年度',
  '季度',
  '月度',
  '逐年',
  '每年',
  '历年',
  '比较',
  '对比',
  '趋势',
]);
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const normalized = (value: string) =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/(\p{L})(?=\d{4})/gu, '$1 ');
function tokens(value: string): string[] {
  return [...segmenter.segment(normalized(value))]
    .filter(
      (part) =>
        part.isWordLike &&
        part.segment.length >= 2 &&
        !/^\d+$/.test(part.segment) &&
        !stopWords.has(part.segment),
    )
    .map((part) => part.segment);
}

/** Unknown indicators work verbatim; planner translations enrich matching. */
export function discoveryRelevance(
  query: string,
  label: string,
  url: string,
  context: DataDiscoveryContext = {},
): number {
  const metrics = context.metrics ?? [];
  const expanded = [...metrics, ...(context.terms ?? [])];
  const terms = [...new Set([...tokens(query), ...expanded.flatMap(tokens)])];
  const labelTokens = new Set(tokens(label));
  let decodedUrl = url;
  try {
    decodedUrl = decodeURIComponent(url);
  } catch {
    /* Retain the URL if escaping is malformed. */
  }
  const urlTokens = new Set(tokens(decodedUrl));
  const wordScore = terms.reduce(
    (sum, term) =>
      sum + (labelTokens.has(term) ? 20 : urlTokens.has(term) ? 8 : 0),
    0,
  );
  const phrases = [
    ...new Set(
      expanded
        .map(normalized)
        .filter((term) => term.length >= 2 && !stopWords.has(term)),
    ),
  ];
  const phraseScore = phrases.some((term) => normalized(label).includes(term))
    ? 40
    : 0;
  const years = new Set(
    context.periods ?? query.match(/(?:19|20|21)\d{2}/g) ?? [],
  );
  const yearMatch = [...label.matchAll(/(?:19|20|21)\d{2}/g)].some(([year]) =>
    years.has(year),
  );
  return wordScore + phraseScore + (yearMatch ? 5 : 0);
}
