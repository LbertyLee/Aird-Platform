/** Convert scraped markup to plain text for compact source cards. */
export function sourceDisplayText(value: string | null | undefined): string {
  if (!value) return '';
  const jsonText = readableJsonText(value);
  if (jsonText !== null) return jsonText;
  const template = document.createElement('template');
  template.innerHTML = value;
  // Some providers return entity-escaped HTML instead of literal tags.
  if (!template.content.querySelector('*')) {
    template.innerHTML = template.content.textContent || '';
  }
  template.content.querySelectorAll('script, style, noscript').forEach((node) => node.remove());
  template.content.querySelectorAll('br, td, th, tr, p, div, li').forEach((node) => {
    node.before(' ');
    node.after(' ');
  });
  return (template.content.textContent || '').replace(/\s+/g, ' ').trim();
}

/** Replace search-provider titles that are clearly copied from a data-table row. */
export function sourceCardTitle(
  value: string | null | undefined,
  sourceUrl: string | null | undefined,
): string {
  if (isJsonObject(value)) return sourceSiteLabel(sourceUrl) || '数据来源';
  const title = sourceDisplayText(value);
  const years = title.match(/\b(?:19|20)\d{2}\b/g) ?? [];
  const numericTokens = title.match(/\b\d+(?:\.\d+)?\b/g) ?? [];
  const looksLikeTableRow =
    title.length > 72 ||
    years.length >= 3 ||
    (numericTokens.length >= 5 && /[&\\|]/.test(title));
  if (!looksLikeTableRow) return title;
  return sourceSiteLabel(sourceUrl) || '数据来源';
}

function sourceSiteLabel(sourceUrl: string | null | undefined): string {
  if (!sourceUrl) return '';
  try {
    const host = new URL(sourceUrl).hostname.replace(/^www\./, '');
    if (/^(?:data\.)?stats\.gov\.cn$/i.test(host)) return '国家数据';
    return host;
  } catch {
    return '';
  }
}

function isJsonObject(value: string | null | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Boolean(parsed && typeof parsed === 'object');
  } catch {
    return false;
  }
}

function readableJsonText(value: string): string | null {
  if (!isJsonObject(value)) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    const preferred: string[] = [];
    const fallback: string[] = [];
    const visit = (item: unknown, key = ''): void => {
      if (Array.isArray(item)) {
        item.forEach((child) => visit(child, key));
      } else if (item && typeof item === 'object') {
        Object.entries(item).forEach(([childKey, child]) => visit(child, childKey));
      } else if (typeof item === 'string') {
        const text = item.replace(/\s+/g, ' ').trim();
        if (!text || /^https?:\/\//i.test(text)) return;
        fallback.push(text);
        if (/^(?:name|label|title|explain|description|indicatorName)$/i.test(key)) {
          preferred.push(text);
        }
      }
    };
    visit(parsed);
    const values = [...new Set(preferred.length ? preferred : fallback)];
    return values.slice(0, 4).join(' · ') || '结构化数据接口返回内容';
  } catch {
    return null;
  }
}
