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
    /["']((?:https?:\/\/|\/|\.\/|\.\.\/)[^"'\s<>]+\.(?:csv|json|zip|xlsx?)(?:\?[^"'\s<>]*)?)["']/gi,
  ))
    add(match[1], 'portal data download');
  // Front-end catalogues commonly store relative file paths in JSON `url` fields;
  // allow spaces in those values and resolve them against the script/page URL.
  for (const match of html.matchAll(
    /(?:["']?(?:url|href|file|path)["']?)\s*:\s*["']([^"'<>]+\.(?:csv|json|zip|xlsx?)(?:\?[^"']*)?)["']/gi,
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
  return [...html.matchAll(/<script\b[^>]*src\s*=\s*["']([^"']+)["']/gi)]
    .flatMap((match) => {
      try {
        const url = new URL(match[1], resolvedBase);
        return url.origin === base.origin && /\.js(?:$|\?)/i.test(url.href)
          ? [url.href]
          : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => {
      const directory = new URL('.', base).pathname;
      return (
        Number(new URL(b).pathname.startsWith(directory)) -
        Number(new URL(a).pathname.startsWith(directory))
      );
    });
}

/** Resolve a page module only when the loader explicitly builds it from the page name. */
export function portalPageModule(
  script: string,
  scriptUrl: string,
  pageUrl: string,
): string[] {
  if (
    !/["']modules\/["']\s*\+\s*app\.TEMPLATE/.test(script) ||
    !/window\.location\.pathname/.test(script)
  )
    return [];
  const page = new URL(pageUrl);
  const name = page.pathname.split('/').pop()?.split('.')[0];
  if (!name || !/^[a-z0-9_-]+$/i.test(name)) return [];
  return [new URL(`modules/${name}.js`, scriptUrl).href];
}

/** Literal GET catalogue templates; parameter values must occur in page options. */
export function portalCatalogueRequests(
  script: string,
  pageHtml: string,
  baseUrl: string,
): string[] {
  const urls: string[] = [];
  for (const match of script.matchAll(
    /url\s*:\s*['"]([^'"\r\n]+\?([a-z][\w]*)=)['"]\s*\+\s*([a-z][\w]*)/gi,
  )) {
    if (
      match[2] !== match[3] ||
      /key|token|secret|auth|fileName/i.test(match[2])
    )
      continue;
    const selects = [
      ...pageHtml.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi),
    ];
    for (const select of selects) {
      if (!new RegExp(`(?:id|name)=["']${match[2]}["']`, 'i').test(select[1]))
        continue;
      for (const option of select[2].matchAll(
        /<option\b[^>]*value=["']([\w-]+)["']/gi,
      )) {
        if (option[1].startsWith('-')) continue;
        urls.push(
          new URL(match[1] + encodeURIComponent(option[1]), baseUrl).href,
        );
      }
    }
  }
  return [...new Set(urls)].slice(0, 4);
}

/** Expand only an explicit ZIP URL template with literal catalogue field values. */
export function portalCatalogueFiles(
  script: string,
  payload: unknown,
  baseUrl: string,
) {
  const links: Array<{ url: string; label: string }> = [];
  const templates = [
    ...script.matchAll(
      /(['"])([^'"<>\s]*\/)['"]\s*\+\s*\w+\.(\w+)\s*\+\s*(['"])(\.zip)/gi,
    ),
  ];
  const visit = (value: unknown, depth: number) => {
    if (depth > 5 || links.length >= 150) return;
    if (Array.isArray(value)) {
      value.slice(0, 150).forEach((item) => visit(item, depth + 1));
      return;
    }
    if (!value || typeof value !== 'object') return;
    const row = value as Record<string, unknown>;
    for (const template of templates) {
      const field = row[template[3]];
      if (typeof field !== 'string' || !/^[\w -]{1,100}$/.test(field)) continue;
      links.push({
        url: new URL(
          template[2] + encodeURIComponent(field) + template[5],
          baseUrl,
        ).href,
        label: Object.values(row)
          .filter((item) => typeof item === 'string')
          .join(' ')
          .slice(0, 600),
      });
    }
    Object.values(row).forEach((item) => {
      if (item && typeof item === 'object') visit(item, depth + 1);
    });
  };
  visit(payload, 0);
  return links;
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
    /^(?:csv|json|zip|xlsx?)$/i.test(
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
