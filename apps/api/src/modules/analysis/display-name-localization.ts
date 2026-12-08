/** Translate display labels only; identifiers, units, values and citations remain stable. */
const LABEL_FIELDS = new Set([
  'title',
  'name',
  'indicatorName',
  'indicator',
  'indicator_name',
  'metric',
  'entity',
  'country',
  'countryName',
  'region',
  'regionName',
  'organization',
  'institution',
  'industry',
  'source',
  '__source',
  '国家',
  '地区',
  '机构',
  '行业',
  '指标',
  '指标名称',
]);
const LABEL_ARRAYS = new Set(['entities', 'indicatorNames']);
const STANDARD_DISPLAY_NAMES: Record<string, string> = {
  'United States': '美国',
  'United States of America': '美国',
  USA: '美国',
  China: '中国',
  'China, PRC': '中国',
  'China, Rep.': '中国',
  Japan: '日本',
  Germany: '德国',
  'Korea, Rep.': '韩国',
  'Republic of Korea': '韩国',
  Korea: '韩国',
  Italy: '意大利',
  Spain: '西班牙',
  'Russian Federation': '俄罗斯',
  Russia: '俄罗斯',
  Canada: '加拿大',
  Brazil: '巴西',
  India: '印度',
  France: '法国',
  'United Kingdom': '英国',
  'United Kingdom of Great Britain and Northern Ireland': '英国',
  Mexico: '墨西哥',
  Australia: '澳大利亚',
};

export function collectDisplayNames(value: unknown): string[] {
  const names = new Set<string>();
  visit(value, (text) => {
    if (/[a-z]/i.test(text)) names.add(text);
    return text;
  });
  return [...names];
}

export function localizeDisplayNames<T>(
  value: T,
  translations: Record<string, string>,
): T {
  return visit(value, (text) =>
    translations[text] && translations[text] !== text
      ? translations[text]
      : (STANDARD_DISPLAY_NAMES[text] ?? translations[text] ?? text),
  ) as T;
}

function visit(value: unknown, translate: (text: string) => string): unknown {
  if (Array.isArray(value)) return value.map((item) => visit(item, translate));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      LABEL_FIELDS.has(key) && typeof item === 'string'
        ? translate(item)
        : LABEL_ARRAYS.has(key) && Array.isArray(item)
          ? item.map((label) =>
              typeof label === 'string'
                ? translate(label)
                : visit(label, translate),
            )
          : visit(item, translate),
    ]),
  );
}
