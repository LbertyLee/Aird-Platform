/** Normalization only; cross-language and semantic equivalence is resolved by the model/catalog. */
export function normalizeMetricWording(term: string): string {
  return term
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^(?:国家|全国|年度|每年)+/u, '')
    .replace(/(?:统计数据|数据|指标|数值)+$/u, '');
}

export function metricTranslationKey(term: string): string {
  return normalizeMetricWording(term);
}
