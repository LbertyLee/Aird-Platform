import {
  externalSearchDomain,
  publicResearchPageUrl,
} from '../common/utils/external-search-domain';

import {
  discoveryRelevance,
  type DataDiscoveryContext,
} from './data-discovery-intent';

type PlannedSite = { websiteUrl?: string | null };

/** A bounded second-pass query for raw files after ordinary web retrieval. */
export function structuredDownloadSearchQuery(
  query: string,
  metrics: string[],
  periods: string[],
  granularityTerms: string[] = [],
  feedback: string[] = [],
): string {
  const scope = [...new Set([...granularityTerms, ...metrics, ...periods])]
    .map((value) => value.normalize('NFKC').trim())
    .filter(Boolean)
    .join(' ');
  return [
    query.normalize('NFKC').trim().slice(0, 500),
    scope.slice(0, 500),
    'official downloadable dataset Excel XLSX CSV JSON time series observations',
    feedback.length
      ? `Previous downloads did not satisfy the request. Find a different dataset or bulk download catalogue. ${feedback.join(' ').slice(0, 350)}`
      : '',
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, 1400);
}

/** Search vocabulary for the requested entity level, in English and Chinese. */
export function entityGranularitySearchTerms(values: string[]): string[] {
  const text = values.join(' ').normalize('NFKC').toLowerCase();
  const terms: string[] = [];
  if (
    /州|省|地级|市级|县级|state(?:s|[- ]level)?|province|subnational|regional/i.test(
      text,
    )
  )
    terms.push(
      '州级',
      '按州',
      '地区级',
      'state-level',
      'by state',
      'state-by-state',
      'regional data',
      'subnational',
    );
  if (/城市|市级|city|cities|municipal|urban area/i.test(text))
    terms.push('城市级', '按城市', 'city-level', 'by city', 'municipal data');
  if (/县|区县|county|counties|district/i.test(text))
    terms.push('县级', '按县', 'county-level', 'by county', 'district data');
  if (/国家|各国|countries|country-level/i.test(text))
    terms.push('国家级', 'country-level', 'by country', 'national data');
  return [...new Set(terms)];
}

/** Search each planned source that has not already returned its own data file. */
export function structuredDownloadSearchDomains(
  plannedUrls: string[],
  observedFileUrls: string[],
  alreadySearched: Set<string>,
  retryKey?: string,
): string[] {
  const fileDomains = new Set(
    observedFileUrls.flatMap((url) => {
      const domain = externalSearchDomain(url).domain;
      return domain ? [domain] : [];
    }),
  );
  const domains = new Set<string>();
  for (const url of plannedUrls) {
    const domain = externalSearchDomain(url).domain;
    if (
      !domain ||
      (!retryKey && fileDomains.has(domain)) ||
      alreadySearched.has(retryKey ? `${domain}\n${retryKey}` : domain) ||
      domains.has(domain)
    )
      continue;
    domains.add(domain);
    alreadySearched.add(retryKey ? `${domain}\n${retryKey}` : domain);
  }
  return [...domains];
}

const DOWNLOAD_EXTENSION = /\.(?:csv|json|zip|xlsx?|tsv)(?:$|[?#])/i;
const DOCUMENT_EXTENSION = /\.(?:pdf|docx?|pptx?)(?:$|[?#])/i;
const GENERIC_PATH_SEGMENTS = new Set([
  'assets',
  'documents',
  'download',
  'downloads',
  'files',
  'media',
  'pdf',
  'publication',
  'publications',
  'reports',
  'static',
  'uploads',
]);

/**
 * Build bounded crawl roots from AI-planned pages and search hits. A document
 * hit also contributes its nearest topical directory, since PDFs themselves
 * cannot expose the site's downloadable data catalogue.
 */
export function siteDataDiscoveryTargets(
  plannedSites: PlannedSite[],
  searchResults: Array<string | { url: string; title: string }>,
  allowedDomains: Set<string>,
  visited: Set<string>,
  limit = 4,
  context?: DataDiscoveryContext & { query: string },
): string[] {
  const directDownloads: string[] = [];
  const topics: Array<{ page: string; score: number }> = [];
  const plannedPages: string[] = [];
  const searchPages: string[] = [];
  const documentDirectories: string[] = [];

  for (const site of plannedSites) {
    if (!site.websiteUrl) continue;
    if (DOWNLOAD_EXTENSION.test(site.websiteUrl))
      directDownloads.push(site.websiteUrl);
    else plannedPages.push(site.websiteUrl);
  }
  for (const hit of searchResults) {
    const { url, title } =
      typeof hit === 'string' ? { url: hit, title: '' } : hit;
    const page = publicResearchPageUrl(url);
    if (!page) continue;
    if (DOWNLOAD_EXTENSION.test(page)) {
      directDownloads.push(page);
    } else if (DOCUMENT_EXTENSION.test(page)) {
      const directory = topicalDirectory(page);
      if (directory) documentDirectories.push(directory);
    } else {
      searchPages.push(page);
      if (context) {
        const path = new URL(page).pathname;
        const score = discoveryRelevance(
          context.query,
          title.slice(0, 500),
          path,
          context,
        );
        // A matching year alone is insufficient evidence of the subject.
        if (score > 5) topics.push({ page, score });
      }
    }
  }

  const isCatalogue = (value: string) => {
    try {
      return /\/(?:downloads?|datasets?|catalog(?:ue)?|data)(?:\/|$)/i.test(
        new URL(value).pathname,
      );
    } catch {
      return false;
    }
  };
  const isInterface = (value: string) => {
    try {
      return /\/(?:api|openapi|swagger|developers?|odata)(?:[/.]|$)/i.test(
        new URL(value).pathname,
      );
    } catch {
      return false;
    }
  };
  const observedPages = [...plannedPages, ...searchPages];
  const hasCatalogueUnder = (directory: string) =>
    observedPages.some((page) => isCatalogue(page) && isUnder(page, directory));
  const missingCatalogueDirs = documentDirectories.filter(
    (directory) => !hasCatalogueUnder(directory),
  );
  const unscopedPlannedPages = plannedPages.filter(
    (page) => !isCatalogue(page) && !hasCatalogueUnder(page),
  );
  // Observed URLs are evidence of a real site entry point. Give them the
  // crawl budget before probing conventional routes, because a guessed
  // `/download` page can return HTTP 200 while containing unrelated HTML.
  // Reserve one slot for an observed subject page. Multiple historical file
  // versions and generic API docs can otherwise crowd out the current catalogue.
  const eligible = (url: string) => {
    const domain = externalSearchDomain(url).domain;
    return (
      domain &&
      isAllowedDomain(domain, allowedDomains) &&
      !visited.has(url) &&
      !visited.has(canonicalUrl(url))
    );
  };
  const topic = topics
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(isCatalogue(b.page)) - Number(isCatalogue(a.page)),
    )
    .find(({ page }) => eligible(page));
  const candidates = [
    ...(topic ? [topic.page] : []),
    ...directDownloads,
    ...plannedPages.filter(isInterface),
    ...searchPages.filter(isInterface),
    ...plannedPages.filter(isCatalogue),
    ...searchPages.filter(isCatalogue),
    ...plannedPages,
    ...searchPages,
    ...missingCatalogueDirs.flatMap(conventionalCatalogueRoutes),
    ...unscopedPlannedPages.flatMap(conventionalCatalogueRoutes),
    ...documentDirectories,
  ];
  const targets: string[] = [];
  const seen = new Set<string>();
  const endpointPaths = new Set<string>();
  const deferred: string[] = [];
  for (const value of candidates) {
    const url = publicResearchPageUrl(value);
    if (!url || !eligible(url)) continue;
    const key = canonicalUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);
    // Diversify the small crawl budget before trying parameter variants of
    // the same API. Preserve those variants as fallbacks, not as duplicates.
    if (isInterface(url)) {
      const parsed = new URL(url);
      const endpoint = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
      if (endpointPaths.has(endpoint)) {
        deferred.push(url);
        continue;
      }
      endpointPaths.add(endpoint);
    }
    targets.push(url);
    if (targets.length >= Math.max(1, limit)) break;
  }
  for (const url of deferred) {
    if (targets.length >= Math.max(1, limit)) break;
    targets.push(url);
  }
  return targets;
}

function isUnder(pageValue: string, directoryValue: string): boolean {
  try {
    const page = new URL(pageValue);
    const directory = new URL(directoryValue);
    const prefix = directory.pathname.replace(/\/+$/, '') + '/';
    return page.origin === directory.origin && page.pathname.startsWith(prefix);
  } catch {
    return false;
  }
}

function conventionalCatalogueRoutes(value: string): string[] {
  try {
    const base = new URL(value);
    base.search = '';
    base.hash = '';
    base.pathname = `${base.pathname.replace(/\/+$/, '')}/`;
    return ['downloads', 'download', 'datasets', 'data'].map((segment) => {
      const candidate = new URL(base);
      candidate.pathname = `${base.pathname}${segment}`;
      return candidate.toString();
    });
  } catch {
    return [];
  }
}

function topicalDirectory(value: string): string | undefined {
  try {
    const url = new URL(value);
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length && DOCUMENT_EXTENSION.test(segments.at(-1) ?? ''))
      segments.pop();
    const topicalIndex = segments.findIndex(
      (segment) =>
        !GENERIC_PATH_SEGMENTS.has(decodeURIComponent(segment).toLowerCase()) &&
        !/^\d+$/.test(segment),
    );
    if (topicalIndex < 0) return undefined;
    url.pathname = `/${segments.slice(0, topicalIndex + 1).join('/')}/`;
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return undefined;
  }
}

function isAllowedDomain(domain: string, allowedDomains: Set<string>): boolean {
  if (!allowedDomains.size) return true;
  return [...allowedDomains].some(
    (allowed) => domain === allowed || domain.endsWith(`.${allowed}`),
  );
}

function canonicalUrl(value: string): string {
  const url = new URL(value);
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString();
}
