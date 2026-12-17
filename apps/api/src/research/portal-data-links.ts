/** Discover concrete URLs only. Never evaluate page scripts or guess API parameters. */
export function portalDataLinks(html: string, baseUrl: string) {
  const links: Array<{ url: string; label: string }> = [];
  const add = (value: string, label: string) => {
    try {
      const decoded = value
        .replace(/&amp;/g, '&')
        .replace(/&#(?:0*38|x0*26);/gi, '&')
        .replace(/\\u002[fF]|\\\//g, '/')
        .replace(/\\u0026/g, '&');
      if (/[${}<>]/.test(decoded)) return;
      const url = new URL(decoded, baseUrl);
      if (!['http:', 'https:'].includes(url.protocol)) return;
      url.hash = '';
      links.push({ url: url.toString(), label });
    } catch {
      /* Ignore incomplete URLs and JS expressions. */
    }
  };
  // Download controls often use data attributes instead of anchor hrefs.
  for (const match of html.matchAll(
    /\bdata-(?:download|export|api|data)-url\s*=\s*["']([^"']+)["']/gi,
  ))
    add(match[1], 'portal data download');
  // Inline configuration and literal fetch calls, including external JS bundles.
  for (const match of html.matchAll(
    /(?:["']?(?:dataUrl|downloadUrl|exportUrl|apiUrl)["']?\s*[:=]\s*|\b(?:fetch|axios\.get)\(\s*)["']([^"'\r\n]+)["'](?!\s*\+)/gi,
  ))
    add(match[1], 'portal data endpoint');
  for (const match of html.matchAll(
    /["']((?:https?:\/\/|\/|\.\/|\.\.\/)[^"'\s<>]+\.(?:csv|json|xlsx?)(?:\?[^"'\s<>]*)?)["']/gi,
  ))
    add(match[1], 'portal data download');
  // Front-end catalogues commonly store relative file paths in JSON `url` fields;
  // allow spaces in those values and resolve them against the script/page URL.
  for (const match of html.matchAll(
    /(?:["']?(?:url|href|file|path)["']?)\s*:\s*["']([^"'<>]+\.(?:csv|json|xlsx?)(?:\?[^"']*)?)["']/gi,
  )) {
    const prefix = html.slice(Math.max(0, match.index - 800), match.index);
    const fields = prefix.split(/[{}]/).pop() ?? '';
    const description = /\bdescription["']?\s*:\s*["']([^"']{1,400})["']/i.exec(
      fields,
    );
    add(match[1], description?.[1] ?? 'portal data download');
  }
  return [...new Map(links.map((link) => [link.url, link])).values()];
}

export function portalScriptLinks(html: string, baseUrl: string): string[] {
  const base = new URL(baseUrl);
  const documentBase = html.match(
    /<base\b[^>]*href\s*=\s*["']([^"']+)["']/i,
  )?.[1];
  let resolvedBase = baseUrl;
  try {
    if (documentBase) resolvedBase = new URL(documentBase, base).toString();
  } catch {
    /* Use page URL. */
  }
  return [
    ...html.matchAll(/<script\b[^>]*src\s*=\s*["']([^"']+)["']/gi),
  ].flatMap((match) => {
    try {
      const url = new URL(match[1], resolvedBase);
      return url.origin === base.origin && /\.js(?:$|\?)/i.test(url.href)
        ? [url.href]
        : [];
    } catch {
      return [];
    }
  });
}

/** Official population API uses the same explicit indicator/location/year scope as the portal. */
export function populationPortalEndpoint(value: string): string | undefined {
  const url = new URL(value);
  if (url.origin !== 'https://population.un.org') return undefined;
  const scope = url.pathname.match(
    /^\/dataportal\/data\/(indicators\/[\d,]+\/locations\/[\d,]+\/start\/\d{4}\/end\/\d{4})(?:\/|$)/i,
  )?.[1];
  return scope
    ? `${url.origin}/dataportalapi/api/v1/data/${scope}?pagingInHeader=false`
    : undefined;
}

export function isPortalEndpoint(url: string): boolean {
  const parsed = new URL(url);
  return (
    /\/(?:api(?:\/v\d+)?\/(?:data|observations|series|records)(?:\/|$)|dataportalapi\/api\/v1\/data\/)/i.test(
      parsed.pathname,
    ) ||
    /\/(?:download|export)(?:\/|$)/i.test(parsed.pathname) ||
    /^(?:csv|json|xlsx?)$/i.test(
      parsed.searchParams.get('format') ??
        parsed.searchParams.get('fileType') ??
        '',
    )
  );
}

type Row = Record<string, unknown>;
/** Recognize common data envelopes, not API schemas or catalogue metadata. */
export function portalJsonRows(payload: unknown): Row[] {
  if (Array.isArray(payload))
    return payload.filter(isObservation).map((row) => ({
      ...row,
      // Preserve source fields while exposing common portal fields to existing scope checks.
      ...(row.countryCode == null && typeof row.iso3 === 'string'
        ? { countryCode: row.iso3 }
        : {}),
      ...(row.entity == null && typeof row.location === 'string'
        ? { entity: row.location }
        : {}),
      ...(row.year == null && /^\d{4}$/.test(String(row.timeLabel ?? ''))
        ? { year: String(row.timeLabel) }
        : {}),
      ...(row.unit == null && typeof row.unitLabel === 'string'
        ? { unit: row.unitLabel }
        : {}),
    }));
  if (!payload || typeof payload !== 'object') return [];
  const object = payload as Record<string, unknown>;
  const columns = object.columns ?? object.fields;
  const data = object.data ?? object.rows;
  if (
    Array.isArray(columns) &&
    columns.length >= 2 &&
    columns.every((column) => typeof column === 'string' && column.trim()) &&
    new Set(columns).size === columns.length &&
    Array.isArray(data) &&
    data.every((row) => Array.isArray(row) && row.length === columns.length)
  ) {
    return portalJsonRows(
      data.map((row) =>
        Object.fromEntries(
          columns.map((column, index) => [column, row[index]]),
        ),
      ),
    );
  }
  for (const key of [
    'data',
    'results',
    'records',
    'observations',
    'items',
    'rows',
    'payload',
    'response',
  ]) {
    const rows = portalJsonRows(object[key]);
    if (rows.length) return rows;
  }
  return [];
}

function isObservation(value: unknown): value is Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value).some(
    ([key, item]) =>
      !/(?:^|_)(?:id|code|year|time|timeLabel|date|index|page|count|totalRecords|iso3|location)(?:$|_)/i.test(
        key,
      ) &&
      !/(?:Id|Code|Year|Time|Date)$/.test(key) &&
      ((typeof item === 'number' && Number.isFinite(item)) ||
        (typeof item === 'string' && /^-?\d+(?:\.\d+)?$/.test(item.trim()))),
  );
}

/** A provider advertising more records without a usable next link is incomplete. */
export function portalHasMoreRecords(
  payload: unknown,
  rowCount: number,
): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    return false;
  const object = payload as Record<string, unknown>;
  const pagination = object.pagination as Record<string, unknown> | undefined;
  const total =
    object.totalRecords ??
    object.totalCount ??
    pagination?.totalRecords ??
    pagination?.total;
  return typeof total === 'number' && total > rowCount;
}

export function portalNextPage(
  payload: unknown,
  headers: Headers,
): string | undefined {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const object = payload as Record<string, unknown>;
    const links = object.links as Record<string, unknown> | undefined;
    const pagination = object.pagination as Record<string, unknown> | undefined;
    const next =
      object.nextPage ?? object.next ?? links?.next ?? pagination?.next;
    if (typeof next === 'string' && next.trim()) return next;
    if (
      next &&
      typeof next === 'object' &&
      typeof (next as Record<string, unknown>).href === 'string'
    )
      return (next as { href: string }).href;
  }
  return headers.get('link')?.match(/<([^>]+)>\s*;\s*rel=["']?next\b/i)?.[1];
}
