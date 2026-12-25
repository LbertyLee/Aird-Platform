import type { ResearchSource } from '@agent/contracts';

/** Summarize the observations available in a structured source. */
export function sourceDataSummary(source: ResearchSource): string {
  if (source.storageType !== 'structured' || !Array.isArray(source.structuredData))
    return '';
  const rows = source.structuredData.filter(
    (row): row is Record<string, unknown> =>
      !!row && typeof row === 'object' && !Array.isArray(row) &&
      typeof row.value === 'number' && Number.isFinite(row.value),
  );
  if (!rows.length) return '';
  const entities = new Set(rows.map((row) => row.entity).filter(Boolean));
  const years = [...new Set(rows.map((row) => String(row.year ?? '')))]
    .filter((year) => /^(19|20|21)\d{2}$/.test(year)).sort();
  return [
    entities.size ? `${entities.size} 个实体` : '',
    years.length ? `${years[0]}—${years[years.length - 1]} 年` : '',
    `${rows.length} 条数值记录`,
  ].filter(Boolean).join(' · ');
}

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
  const text = (template.content.textContent || '').replace(/\s+/g, ' ').trim();
  const json = readableJsonText(text);
  if (json !== null) return json;
  // Search providers may serialize a table row using LaTeX separators.
  if ((text.match(/\b\d+(?:\.\d+)?\b/g)?.length ?? 0) >= 5 && /[&\\|]/.test(text)) {
    return text
      .replace(/\^\{\(?\d+\)?\}/g, '')
      .replace(/\\{2,}/g, ' ')
      .replace(/\s*[&|]\s*/g, ' · ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return text;
}

/** Replace search-provider titles that are clearly copied from a data-table row. */
export function sourceCardTitle(
  value: string | null | undefined,
  sourceUrl?: string | null,
): string {
  const title = sourceDisplayText(value);
  if (looksLikeJson(value) || looksLikeJson(title)) return sourceSiteLabel(sourceUrl) || '数据来源';
  const years = title.match(/\b(?:19|20)\d{2}\b/g) ?? [];
  const numericTokens = title.match(/\b\d+(?:\.\d+)?\b/g) ?? [];
  const looksLikeTableRow =
    years.length >= 3 ||
    (numericTokens.length >= 5 && /[&\\|·]/.test(title));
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

function looksLikeJson(value: string | null | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Boolean(parsed && typeof parsed === 'object');
  } catch {
    return /^\{\s*"[^"\n]+"\s*:/.test(trimmed) ||
      /^\[\s*(?:\{\s*"[^"\n]+"\s*:|"|\[)/.test(trimmed);
  }
}

function readableJsonText(value: string): string | null {
  if (!looksLikeJson(value)) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    const preferred: string[] = [];
    const visit = (item: unknown, key = ''): void => {
      if (Array.isArray(item)) {
        item.forEach((child) => visit(child, key));
      } else if (item && typeof item === 'object') {
        Object.entries(item).forEach(([childKey, child]) => visit(child, childKey));
      } else if (typeof item === 'string') {
        const text = item.replace(/\s+/g, ' ').trim();
        if (!text || /^https?:\/\//i.test(text)) return;
        if (/^(?:name|label|title|explain|description|indicatorName)$/i.test(key)) {
          preferred.push(text);
        }
      }
    };
    visit(parsed);
    const values = [...new Set(preferred)];
    return values.slice(0, 4).join(' · ') || '结构化数据接口返回内容';
  } catch {
    return '结构化数据接口返回内容（片段不完整，请查看原始来源）';
  }
}

/** Make raw JSON API payloads readable while preserving normal article markup. */
export function sourceBodyText(value: string | null | undefined): string {
  if (!value) return '';
  return readableJsonText(value) ?? value;
}
