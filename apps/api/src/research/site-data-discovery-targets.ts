import {
  externalSearchDomain,
  publicResearchPageUrl,
} from '../common/utils/external-search-domain';

type PlannedSite = { websiteUrl?: string | null };

const DOWNLOAD_EXTENSION = /\.(?:csv|json|xlsx?|tsv)(?:$|[?#])/i;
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
  searchResultUrls: string[],
  allowedDomains: Set<string>,
  visited: Set<string>,
  limit = 4,
): string[] {
  const directDownloads: string[] = [];
  const plannedPages: string[] = [];
  const searchPages: string[] = [];
  const documentDirectories: string[] = [];

  for (const site of plannedSites) {
    if (site.websiteUrl) plannedPages.push(site.websiteUrl);
  }
  for (const value of searchResultUrls) {
    const page = publicResearchPageUrl(value);
    if (!page) continue;
    if (DOWNLOAD_EXTENSION.test(page)) {
      directDownloads.push(page);
    } else if (DOCUMENT_EXTENSION.test(page)) {
      const directory = topicalDirectory(page);
      if (directory) documentDirectories.push(directory);
    } else {
      searchPages.push(page);
    }
  }

  const isCatalogue = (value: string) => {
    try {
      return /\/(?:downloads?|datasets?|catalog(?:ue)?|data)(?:\/|$)/i.test(new URL(value).pathname);
    } catch { return false; }
  };
  const isTopical = (value: string) => {
    try { return new URL(value).pathname.replace(/\/+$/, '').length > 0; }
    catch { return false; }
  };
  // Use only observed URLs. Download pages and topical roots must not be crowded
  // out by generic search hits when the crawl has only a handful of root slots.
  const candidates = [
    ...directDownloads,
    ...plannedPages.filter(isTopical),
    ...searchPages.filter(isCatalogue),
    ...documentDirectories,
    ...plannedPages,
    ...searchPages,
  ];
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const value of candidates) {
    const url = publicResearchPageUrl(value);
    if (!url) continue;
    const domain = externalSearchDomain(url).domain;
    if (!domain || !isAllowedDomain(domain, allowedDomains)) continue;
    const key = canonicalUrl(url);
    if (seen.has(key) || visited.has(url) || visited.has(key)) continue;
    seen.add(key);
    targets.push(url);
    if (targets.length >= Math.max(1, limit)) break;
  }
  return targets;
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
