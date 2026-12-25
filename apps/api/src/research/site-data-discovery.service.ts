import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  isBeaStateGdpGrowthQuery,
  parseBeaStateGdpGrowth,
} from './bea-state-gdp';
import { getDomain } from 'tldts';
import {
  isUnWupUrbanizationQuery,
  parseUnWupUrbanization,
  UN_WUP_URBANIZATION_URL as UN_WUP_2025_URBAN_SHARE_URL,
} from './un-wup-urbanization';
import { ConfigService } from '@nestjs/config';
import { DocumentParserService } from './document-parser.service';
import { decodeExternalHtml } from '../common/utils/external-text-quality';
import type { CreateSourceInput, SourceEntity } from './research.types';
import { publicResearchWebsite } from '../common/utils/external-search-domain';
import {
  requestPinned,
  resolvePublicAddresses,
  type PublicAddress,
  type PublicHttpResponse,
} from './public-http-transport';
import {
  isPortalEndpoint,
  populationPortalEndpoint,
  portalDataLinks,
  portalJsonRows,
  portalNextPage,
  portalScriptLinks,
  portalHasMoreRecords,
  portalPageModule,
  portalCatalogueRequests,
  portalCatalogueFiles,
} from './portal-data-links';
import {
  discoveryRelevance,
  needsStructuredDiscovery,
  type DataDiscoveryContext,
} from './data-discovery-intent';
import { portalHtmlRows } from './portal-html-tables';
import {
  checkStructuredCoverage,
  selectScopedRows,
} from './structured-coverage';
import { htmlDataDocument, htmlDocumentBase } from './adaptive-data-document';
import {
  AdaptiveDataExtractionService,
  type AdaptiveBudget,
  type AdaptiveExtraction,
} from './adaptive-data-extraction.service';
export { needsStructuredDiscovery } from './data-discovery-intent';

const BEA_STATE_GDP_ZIP_URL = 'https://apps.bea.gov/regional/zip/SAGDP.zip';
const BEA_DOWNLOAD_CATALOG_URL = 'https://apps.bea.gov/regional/downloadzip.htm';

type CrawlLink = {
  url: string;
  label: string;
  depth: number;
  modelSelected?: boolean;
};
type DiscoveryOptions = {
  deadline?: number;
  allowUrl?: (url: string) => boolean;
  structuredIntent?: boolean;
  context?: DataDiscoveryContext;
  adaptiveBudget?: AdaptiveBudget;
  navigationBudget?: AdaptiveBudget;
};

/**
 * Finds structured downloads hidden behind a site's catalogue pages. Search
 * providers remain responsible for source discovery; this service only follows
 * same-site, high-signal links and returns parsed datasets.
 */
@Injectable()
export class SiteDataDiscoveryService {
  private readonly logger = new Logger(SiteDataDiscoveryService.name);
  private readonly cache = new Map<
    string,
    { expiresAt: number; inputs: CreateSourceInput[] }
  >();
  private readonly maxPages: number;
  private readonly maxDepth: number;
  private readonly maxSubjectDepth: number;
  private readonly timeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly rootBudgetMs: number;
  private readonly maxBytes: number;
  private readonly populationApiToken: string;

  constructor(
    private readonly parser: DocumentParserService,
    config: ConfigService,
    @Optional() private readonly adaptive?: AdaptiveDataExtractionService,
  ) {
    this.maxPages = Math.max(
      1,
      config.get<number>('SITE_DISCOVERY_MAX_PAGES') ?? 8,
    );
    const depth = config.get<number>('SITE_DISCOVERY_MAX_DEPTH');
    this.maxDepth = Math.max(0, depth ?? 2);
    // A catalogue can lead through a topic index and a section before the
    // product page. Keep any operator-specified depth as a hard limit.
    this.maxSubjectDepth = Math.max(0, depth ?? 3);
    this.timeoutMs = Math.max(
      1_000,
      config.get<number>('SITE_DISCOVERY_TIMEOUT_MS') ?? 7_000,
    );
    this.downloadTimeoutMs = Math.max(
      1_000,
      config.get<number>('SITE_DISCOVERY_DOWNLOAD_TIMEOUT_MS') ??
        config.get<number>('SITE_DISCOVERY_TIMEOUT_MS') ??
        120_000,
    );
    this.rootBudgetMs = Math.max(
      5_000,
      config.get<number>('SITE_DISCOVERY_ROOT_BUDGET_MS') ?? 180_000,
    );
    this.maxBytes = Math.max(
      256_000,
      config.get<number>('SITE_DISCOVERY_MAX_BYTES') ?? 16_000_000,
    );
    this.populationApiToken =
      config.get<string>('UN_POPULATION_API_TOKEN')?.trim() ?? '';
    this.adaptiveEnabled =
      config.get('SITE_DISCOVERY_MODEL_ENABLED') !== 'false';
  }
  private readonly adaptiveEnabled: boolean;

  async discover(
    sources: Array<Pick<SourceEntity, 'sourceUrl'>>,
    query: string,
    options: DiscoveryOptions = {},
  ): Promise<CreateSourceInput[]> {
    if (
      !options.structuredIntent &&
      !needsStructuredDiscovery(query, options.context)
    )
      return [];
    const roots = [
      ...new Map(
        sources
          .map((source) => source.sourceUrl)
          .filter(
            (url): url is string => !!url && (options.allowUrl?.(url) ?? true),
          )
          .map((url) => [this.normalizeUrl(url), url]),
      ).values(),
    ];
    if (
      /\b(?:BEA|Bureau of Economic Analysis)\b|经济分析局|GDP.{0,10}(?:州|state)|(?:州|state).{0,10}GDP/i.test(
        query,
      ) &&
      !roots.includes(BEA_STATE_GDP_ZIP_URL)
    )
      roots.unshift(BEA_DOWNLOAD_CATALOG_URL, BEA_STATE_GDP_ZIP_URL);
    if (
      /城市化程度|degree of urbanization|urbanization by category|城市人口占比/i.test(
        query,
      )
    ) {
      const supplementalRoots = roots.filter((root) => {
        try {
          return new URL(root).hostname !== 'population.un.org';
        } catch {
          return true;
        }
      });
      roots.splice(0, roots.length, UN_WUP_2025_URBAN_SHARE_URL, ...supplementalRoots);
    }
    const adaptiveBudget = options.adaptiveBudget ?? { calls: 8 };
    // Reserve model capacity for downloaded workbooks, rather than spending all
    // calls interpreting directory pages before a file can be examined.
    const navigationBudget = {
      calls: Math.min(4, Math.max(0, adaptiveBudget.calls - 1)),
    };
    const sharedDownloads = new Map<
      string,
      Promise<CreateSourceInput | undefined>
    >();
    const discoverTarget = async (root: string) => {
      const cacheKey = `${root}|${query.trim().toLowerCase()}|${JSON.stringify(options.context ?? {})}`;
      const cached = this.cache.get(cacheKey);
      if (!options.allowUrl && cached && cached.expiresAt > Date.now())
        return cached.inputs;
      const inputs = await this.discoverRoot(
        root,
        query,
        {
          ...options,
          adaptiveBudget,
          navigationBudget,
        },
        sharedDownloads,
      );
      if (
        !options.allowUrl &&
        inputs.length &&
        inputs.every((input) => input.metadata?.paginationComplete !== false)
      )
        this.cache.set(cacheKey, {
          expiresAt: Date.now() + 60 * 60_000,
          inputs,
        });
      return inputs;
    };
    const officialFiles =
      isBeaStateGdpGrowthQuery(query) &&
      roots.includes(BEA_STATE_GDP_ZIP_URL) &&
      (options.allowUrl?.(BEA_STATE_GDP_ZIP_URL) ?? true)
        ? await discoverTarget(BEA_STATE_GDP_ZIP_URL)
        : [];
    if (
      officialFiles.length &&
      coversSelection(officialFiles, query, options.context)
    )
      return officialFiles;
    const remainingRoots = officialFiles.length
      ? roots.filter((root) => root !== BEA_STATE_GDP_ZIP_URL)
      : roots;
    const results = [
      ...officialFiles,
      ...(
        await Promise.all(remainingRoots.slice(0, 4).map(discoverTarget))
      ).flat(),
    ];
    return [
      ...new Map(
        results.map((input) => [input.sourceUrl ?? input.title, input]),
      ).values(),
    ];
  }

  private async discoverRoot(
    root: string,
    query: string,
    options: DiscoveryOptions,
    sharedDownloads: Map<string, Promise<CreateSourceInput | undefined>>,
  ): Promise<CreateSourceInput[]> {
    const rootUrl = this.safeUrl(root);
    if (!rootUrl) return [];
    const discoveryStartedAt = Date.now();
    const deadline = Math.min(
      Date.now() + this.rootBudgetMs,
      options.deadline ?? Infinity,
    );
    // Leave time to download datasets after discovering them in slow directories.
    const navigationDeadline =
      Date.now() +
      Math.min(35_000, Math.max(0, Math.floor((deadline - Date.now()) * 0.6)));
    const hostname = rootUrl.hostname.toLowerCase();
    const queue: Array<CrawlLink & { preferred: boolean; priority: number }> = [
      {
        url: rootUrl.toString(),
        label: 'search result',
        depth: 0,
        preferred: true,
        priority: 0,
      },
    ];
    const visited = new Set<string>();
    const candidates = new Map<string, CrawlLink>();
    const dataResponses = new Map<
      string,
      { buffer: Buffer; headers: Headers }
    >();
    const scripts = new Map<string, string>();
    const pageHtml = new Map<string, string>();
    const titles = new Map<string, string>();
    const inlineSources: CreateSourceInput[] = [];
    const apiEndpoint = populationPortalEndpoint(root);
    const inspectedScripts = new Set<string>();
    const inspectScripts = async (): Promise<boolean> => {
      if (!scripts.size || apiEndpoint || Date.now() >= navigationDeadline)
        return false;
      const candidatesBeforeInspection = candidates.size;
      const scriptUrls = [...scripts.keys()].filter(
        (url) => !inspectedScripts.has(url),
      );
      if (!scriptUrls.length) return false;
      scriptUrls.forEach((url) => inspectedScripts.add(url));
      const responses = await Promise.all(
        scriptUrls.map((url) =>
          this.fetchBytes(
            url,
            'application/javascript,text/javascript',
            navigationDeadline,
            options.allowUrl,
            'script',
          ),
        ),
      );
      scriptResponses += responses.filter(Boolean).length;
      for (const [index, response] of responses.entries()) {
        if (!response) continue;
        const scriptText = response.buffer.toString('utf8');
        const parent = scripts.get(scriptUrls[index])!;
        for (const moduleUrl of portalPageModule(
          scriptText,
          scriptUrls[index],
          parent,
        )) {
          if (
            !this.sameHost(moduleUrl, hostname) ||
            options.allowUrl?.(moduleUrl) === false
          )
            continue;
          const moduleResponse = await this.fetchBytes(
            moduleUrl,
            'application/javascript',
            navigationDeadline,
            options.allowUrl,
            'script',
          );
          if (!moduleResponse) continue;
          const moduleText = moduleResponse.buffer.toString('utf8');
          for (const catalogueUrl of portalCatalogueRequests(
            moduleText,
            pageHtml.get(parent) ?? '',
            parent,
          )) {
            if (
              !this.sameHost(catalogueUrl, hostname) ||
              options.allowUrl?.(catalogueUrl) === false
            )
              continue;
            const catalogue = await this.fetchBytes(
              catalogueUrl,
              'application/json',
              navigationDeadline,
              options.allowUrl,
              'catalogue',
            );
            if (!catalogue) continue;
            try {
              const payload: unknown = JSON.parse(
                catalogue.buffer
                  .toString('utf8')
                  .replace(/^\s*\/\/[^\r\n{\[]*/, ''),
              );
              for (const link of portalCatalogueFiles(
                moduleText,
                payload,
                parent,
              )) {
                if (
                  this.sameHost(link.url, hostname) &&
                  options.allowUrl?.(link.url) !== false
                )
                  candidates.set(link.url, { ...link, depth: 1 });
              }
            } catch {
              /* A non-JSON catalogue cannot provide verified links. */
            }
          }
        }
        for (const link of portalDataLinks(
          response.buffer.toString('utf8'),
          scripts.get(scriptUrls[index])!,
        )) {
          if (
            this.sameHost(link.url, hostname) &&
            options.allowUrl?.(link.url) !== false &&
            !candidates.has(link.url)
          )
            candidates.set(link.url, { ...link, depth: 1 });
        }
      }
      this.logger.debug(
        `site discovery script catalog processed host=${hostname} scriptResponses=${responses.filter(Boolean).length} candidates=${candidates.size}`,
      );
      return candidates.size > candidatesBeforeInspection;
    };
    if (apiEndpoint && options.allowUrl?.(apiEndpoint) !== false)
      candidates.set(apiEndpoint, {
        url: apiEndpoint,
        label: 'official portal data endpoint',
        depth: 0,
      });
    let pages = 0;
    let pageResponses = 0;
    let scriptResponses = 0;
    let downloadAttempts = 0;
    this.logger.log(
      `site discovery root started host=${hostname} budgetMs=${deadline - Date.now()} pageLimit=${this.maxPages} adaptive=${Boolean(this.adaptive?.configured)}`,
    );
    while (
      queue.length &&
      pages < this.maxPages &&
      Date.now() < navigationDeadline
    ) {
      // Explore subject and data links before generic navigation. Within each
      // group, finish shallow branches before spending pages on descendants.
      queue.sort(
        (a, b) =>
          Number(Boolean(b.modelSelected)) - Number(Boolean(a.modelSelected)) ||
          Number(b.preferred) - Number(a.preferred) ||
          a.depth - b.depth ||
          b.priority - a.priority,
      );
      // Reserve the page budget before starting requests. Process responses in
      // queue order so network timing cannot change the next batch.
      const batch: CrawlLink[] = [];
      while (
        queue.length &&
        batch.length < 3 &&
        pages + batch.length < this.maxPages
      ) {
        const current = queue.shift()!;
        const normalized = this.normalizeUrl(current.url);
        if (visited.has(normalized)) continue;
        visited.add(normalized);
        if (
          !this.relatedHost(normalized, hostname) ||
          options.allowUrl?.(normalized) === false
        )
          continue;
        if (isStructuredUrl(normalized)) {
          candidates.set(normalized, current);
          continue;
        }
        batch.push({ ...current, url: normalized });
      }
      pages += batch.length;
      const responses = await Promise.all(
        batch.map((current) =>
          this.fetchBytes(
            current.url,
            'text/html,application/xhtml+xml,application/json,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            isPortalEndpoint(current.url) ? deadline : navigationDeadline,
            options.allowUrl,
            isPortalEndpoint(current.url) ? 'download' : 'page',
          ),
        ),
      );
      pageResponses += responses.filter(Boolean).length;
      for (const [index, response] of responses.entries()) {
        if (!response) continue;
        const contentType = response.headers.get('content-type') ?? '';
        const current = batch[index];
        // Extensionless API/download responses must be parsed according to MIME.
        if (
          isDataContentType(contentType) ||
          (/octet-stream/i.test(contentType) &&
            isStructuredUrl(downloadFileName(current.url, response.headers)))
        ) {
          candidates.set(current.url, current);
          dataResponses.set(current.url, response);
          continue;
        }
        if (!isHtml(contentType)) continue;
        const html = decodeExternalHtml(
          new Uint8Array(response.buffer).buffer,
          contentType,
        );
        const title = stripHtml(
          html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] ??
            '网页数据表',
        );
        const resolvedBase = htmlDocumentBase(html, current.url);
        const observedLinks = [
          ...extractLinks(html, current.url),
          ...portalDataLinks(html, resolvedBase),
        ];
        if (
          this.adaptiveEnabled &&
          this.adaptive?.configured &&
          options.adaptiveBudget &&
          options.navigationBudget?.calls &&
          Date.now() < navigationDeadline &&
          (isInterfaceDocumentation(current.label, current.url) ||
            isInterfaceDocumentation(title, current.url))
        ) {
          options.navigationBudget.calls--;
          const apiPlan = await this.adaptive
            .planApiRequest(
              html,
              current.url,
              query,
              options.context ?? {},
              navigationDeadline,
              options.adaptiveBudget,
            )
            .catch(() => undefined);
          if (
            apiPlan &&
            this.sameHost(apiPlan.url, hostname) &&
            options.allowUrl?.(apiPlan.url) !== false &&
            !candidates.has(apiPlan.url)
          ) {
            const accepts =
              apiPlan.responseFormat === 'csv'
                ? 'text/csv,application/json'
                : 'application/json,text/csv';
            let apiResponse = await this.fetchBytes(
              apiPlan.url,
              accepts,
              deadline,
              options.allowUrl,
              'download',
            );
            if (
              apiResponse &&
              isDeclaredResponse(apiPlan.responseFormat, apiResponse.headers)
            ) {
              if (apiPlan.pagination && apiPlan.responseFormat === 'json') {
                const firstResponse = apiResponse;
                const allRows: Array<Record<string, unknown>> = [];
                let totalBytes = apiResponse.buffer.length;
                let complete = true;
                for (
                  let pageIndex = 0;
                  pageIndex < apiPlan.pagination.maxPages;
                  pageIndex++
                ) {
                  let payload: unknown;
                  try {
                    payload = JSON.parse(apiResponse.buffer.toString('utf8'));
                  } catch {
                    complete = false;
                    break;
                  }
                  const pageRows = portalJsonRows(payload);
                  if (!pageRows.length) {
                    complete =
                      pageIndex > 0 &&
                      isExplicitEmptyApiPage(payload) &&
                      !portalHasMoreRecords(payload, allRows.length);
                    break;
                  }
                  allRows.push(...pageRows);
                  if (pageIndex + 1 === apiPlan.pagination.maxPages) {
                    complete = false;
                    break;
                  }
                  const pageUrl = new URL(apiPlan.url);
                  pageUrl.searchParams.set(
                    apiPlan.pagination.parameter,
                    String(
                      apiPlan.pagination.start +
                        (pageIndex + 1) * apiPlan.pagination.step,
                    ),
                  );
                  if (
                    !this.sameHost(pageUrl.toString(), hostname) ||
                    options.allowUrl?.(pageUrl.toString()) === false ||
                    Date.now() >= deadline
                  ) {
                    complete = false;
                    break;
                  }
                  const nextPage = await this.fetchBytes(
                    pageUrl.toString(),
                    'application/json',
                    deadline,
                    options.allowUrl,
                    'pagination',
                  );
                  if (
                    !nextPage ||
                    !isDeclaredResponse('json', nextPage.headers) ||
                    (totalBytes += nextPage.buffer.length) > this.maxBytes
                  ) {
                    complete = false;
                    break;
                  }
                  apiResponse = nextPage;
                }
                if (allRows.length) {
                  const headers = new Headers(firstResponse.headers);
                  headers.set(
                    'x-discovery-pagination-complete',
                    String(complete),
                  );
                  dataResponses.set(apiPlan.url, {
                    buffer: Buffer.from(JSON.stringify(allRows)),
                    headers,
                  });
                  titles.set(apiPlan.url, title);
                  candidates.set(apiPlan.url, {
                    url: apiPlan.url,
                    label: 'documented API response',
                    depth: current.depth + 1,
                  });
                  if (!complete)
                    this.logger.debug(
                      `site discovery api pagination bounded host=${hostname} pages<=${apiPlan.pagination.maxPages}`,
                    );
                }
              } else {
                dataResponses.set(apiPlan.url, apiResponse);
                titles.set(apiPlan.url, title);
                candidates.set(apiPlan.url, {
                  url: apiPlan.url,
                  label: 'documented API response',
                  depth: current.depth + 1,
                });
              }
              const plannedResponse = dataResponses.get(apiPlan.url);
              if (plannedResponse) {
                const pending = this.download(
                  apiPlan.url,
                  query,
                  root,
                  deadline,
                  options.allowUrl,
                  'documented API response',
                  options.context,
                  options.adaptiveBudget,
                  title,
                  plannedResponse,
                );
                sharedDownloads.set(apiPlan.url, pending);
                const parsed = await pending;
                const endpoint = new URL(apiPlan.url);
                visited.add(endpoint.href);
                // Empty or unusable responses leave observed alternatives
                // eligible. Never synthesize a bare endpoint for a retry.
                if (parsed && coversSelection([parsed], query, options.context))
                  visited.add(endpoint.origin + endpoint.pathname);
              }
            }
          }
        }
        const hasConcreteDataRoute = observedLinks.some(
          (link) =>
            this.sameHost(link.url, hostname) &&
            options.allowUrl?.(link.url) !== false &&
            (isStructuredUrl(link.url) || isPortalEndpoint(link.url)),
        );
        const hasRelevantDataRoute = observedLinks.some(
          (link) =>
            this.sameHost(link.url, hostname) &&
            options.allowUrl?.(link.url) !== false &&
            (isInterfaceDocumentation(link.label, link.url) ||
              isDataCatalogue(link.label, link.url)) &&
            discoveryRelevance(query, link.label, link.url, options.context) >=
              8,
        );
        const hasObservedDownloadCatalogue = observedLinks.some((link) =>
          /\bdownloads?\b|\bdatasets?\b|下载/i.test(
            `${link.label} ${link.url}`,
          ),
        );
        let modeled: AdaptiveExtraction | undefined;
        // Follow explicit data links first. Model navigation is a fallback for
        // ambiguous layouts, not a prerequisite to opening a download catalogue.
        if (
          !hasConcreteDataRoute &&
          !hasRelevantDataRoute &&
          !hasObservedDownloadCatalogue &&
          this.adaptiveEnabled &&
          this.adaptive?.configured &&
          options.adaptiveBudget!.calls > 0 &&
          options.navigationBudget!.calls > 0 &&
          Date.now() < navigationDeadline
        ) {
          options.navigationBudget!.calls--;
          modeled = await this.adaptive
            .fromBuffer(
              Buffer.from(html),
              'page.html',
              'text/html',
              current.url,
              query,
              options.context ?? {},
              navigationDeadline,
              options.adaptiveBudget!,
            )
            .catch(() => undefined);
        }
        const tableRows = modeled?.rows.length
          ? modeled.rows
          : portalHtmlRows(html);
        if (tableRows.length) {
          const content = JSON.stringify(tableRows);
          inlineSources.push({
            title,
            origin: 'exa',
            storageType: 'structured',
            sourceUrl: current.url,
            mimeType: 'application/json',
            textContent: content,
            searchText: content,
            structuredData: tableRows,
            recordCount: tableRows.length,
            metadata: {
              provider: 'site-html-table',
              format: 'json',
              contentMode: 'structured',
              discoveredFrom: root,
              discoveryQuery: query,
              discoveryPageUrls: [current.url],
              ...(modeled ? { adaptiveExtraction: modeled.diagnostic } : {}),
            },
          });
        } else if (modeled && !modeled.links.length) {
          inlineSources.push({
            title,
            origin: 'exa',
            storageType: 'knowledge',
            sourceUrl: current.url,
            mimeType: 'text/html',
            textContent: stripHtml(html).slice(0, 30_000),
            searchText: title,
            recordCount: 0,
            metadata: {
              provider: 'model-layout-review',
              annualReview: true,
              adaptiveExtraction: modeled.diagnostic,
              discoveredFrom: root,
              discoveryQuery: query,
            },
          });
        }
        for (const script of portalScriptLinks(html, current.url)) {
          pageHtml.set(current.url, html);
          if (scripts.size >= 3) break;
          if (options.allowUrl?.(script) !== false)
            scripts.set(script, current.url);
        }
        const modelLinks = new Set(modeled?.links.map((link) => link.url));
        const parentUrl = new URL(current.url);
        for (const link of [...(modeled?.links ?? []), ...observedLinks]) {
          if (
            !this.relatedHost(link.url, hostname) ||
            options.allowUrl?.(link.url) === false
          )
            continue;
          // Cross-subdomain navigation must be explicitly selected from real links by
          // the model; generic heuristic crawling stays on the original host.
          if (
            !this.sameHost(link.url, hostname) &&
            !modelLinks.has(link.url) &&
            !/\/(?:[^/]*download[^/]*|bulk)(?:[/.?]|$)/i.test(
              new URL(link.url).pathname,
            )
          )
            continue;
          titles.set(link.url, title);
          const item = {
            ...link,
            depth: current.depth + 1,
            modelSelected: modelLinks.has(link.url),
          };
          // At the navigation boundary an observed endpoint still has its own
          // download budget. A subject match must not move it into a dead queue.
          if (visited.has(this.normalizeUrl(link.url))) continue;
          if (
            isStructuredUrl(link.url) ||
            (item.depth > this.maxDepth && isDownloadEndpoint(item))
          ) {
            if (!candidates.has(link.url) || item.modelSelected)
              candidates.set(link.url, item);
            continue;
          }
          if (item.depth > this.maxSubjectDepth) continue;
          const { priority, subject, preferred } = navigationScore(
            item,
            parentUrl,
            query,
            options.context,
          );
          if (
            (item.depth <= this.maxDepth || subject) &&
            (item.modelSelected ||
              priority > 0 ||
              /portal data/.test(link.label) ||
              isNavigationLink(item.label, link.url) ||
              isPaginationLink(item, parentUrl))
          )
            queue.push({ ...item, preferred, priority });
        }
      }
      // Inspect SPA bundles before crawling unrelated navigation links. Many
      // data portals expose their real catalogue only in these static bundles.
      await inspectScripts();
    }
    // The page or time limit can leave observed, extensionless downloads in
    // the queue. Only explicit endpoints may use the separate file budget.
    for (const item of queue) {
      if (!item.depth || !isDownloadEndpoint(item)) continue;
      const url = this.normalizeUrl(item.url);
      if (!visited.has(url) && (!candidates.has(url) || item.modelSelected))
        candidates.set(url, { ...item, url });
    }
    // Also inspect scripts found on later pages if the root had no concrete files.
    await inspectScripts();
    let selected = new Set<string>();
    const ranked = [...candidates.values()].sort(
      (a, b) =>
        linkScore(b, query, options.context) -
        linkScore(a, query, options.context),
    );
    // Include script catalogues before applying the download limit. Only reorder
    // vetted candidates; a model response can never introduce another URL.
    if (
      ranked.length > 1 &&
      this.adaptiveEnabled &&
      this.adaptive?.configured &&
      options.navigationBudget?.calls &&
      options.adaptiveBudget &&
      options.adaptiveBudget.calls > 1 &&
      Date.now() < navigationDeadline
    ) {
      options.navigationBudget.calls--;
      options.adaptiveBudget.calls--;
      const links = ranked
        .slice(0, 250)
        .map(({ url, label }, i) => ({ id: `link:${i}`, url, label }));
      const choice = await this.adaptive
        .analyze(
          {
            links,
            grids: [],
            text: {},
            truncated: ranked.length > links.length,
          },
          query,
          options.context ?? {},
          navigationDeadline,
          { calls: 1 },
        )
        .catch(() => undefined);
      selected = new Set(
        choice?.links
          .map(({ url }) => url)
          .filter((url) => ranked.some((candidate) => candidate.url === url)),
      );
      ranked.sort(
        (a, b) => Number(selected.has(b.url)) - Number(selected.has(a.url)),
      );
    }
    const selectedRanked = ranked.filter((candidate) =>
      selected.has(candidate.url),
    );
    // If the model selected observed links, do not concurrently download the
    // entire generic shortlist. That can exhaust the root deadline before the
    // relevant workbook finishes; only those model-selected candidates proceed.
    const ordered = selectedRanked.length
      ? selectedRanked.slice(0, 4)
      : ranked.slice(0, 6);
    this.logger.log(
      `site discovery candidates host=${hostname} pages=${pages} pageResponses=${pageResponses} scripts=${scripts.size} scriptResponses=${scriptResponses} candidates=${candidates.size} selected=${ordered.length} modelSelected=${selected.size} names=${
        ranked
          .slice(0, 12)
          .map(
            (item) =>
              `${this.resourceLabel(item.url)}@${linkScore(item, query, options.context)}`,
          )
          .join(',') || 'none'
      }`,
    );
    const fetchBatch = (batch: CrawlLink[]) =>
      Promise.all(
        batch.map((candidate) => {
          const shared = sharedDownloads.get(candidate.url);
          if (shared) return shared;
          downloadAttempts++;
          const pending = this.download(
            candidate.url,
            query,
            root,
            deadline,
            options.allowUrl,
            candidate.label,
            options.context,
            options.adaptiveBudget,
            titles.get(candidate.url),
            dataResponses.get(candidate.url),
          );
          sharedDownloads.set(candidate.url, pending);
          return pending;
        }),
      );
    const downloads = await fetchBatch(ordered);
    if (
      selectedRanked.length &&
      Date.now() < deadline &&
      !coversSelection(downloads, query, options.context)
    ) {
      const remaining = ranked
        .filter(({ url }) => !selected.has(url))
        .slice(0, 6 - ordered.length);
      // Retain the original file for review while trying other observed links.
      downloads.push(...(await fetchBatch(remaining)));
    }
    const inputs = downloads.filter((input): input is CreateSourceInput =>
      Boolean(input),
    );
    this.logger.log(
      `site discovery root completed host=${hostname} elapsedMs=${Date.now() - discoveryStartedAt} pages=${pages} pageResponses=${pageResponses} scripts=${scripts.size} scriptResponses=${scriptResponses} candidates=${candidates.size} downloadAttempts=${downloadAttempts} parsedSources=${inputs.length} inlineSources=${inlineSources.length} navigationBudgetExpired=${Date.now() >= navigationDeadline} rootBudgetExpired=${Date.now() >= deadline}`,
    );
    return [...inlineSources, ...inputs];
  }

  private async download(
    url: string,
    query: string,
    discoveredFrom: string,
    deadline: number,
    allowUrl?: (url: string) => boolean,
    label?: string,
    context?: DataDiscoveryContext,
    budget?: AdaptiveBudget,
    sourceTitle?: string,
    observedResponse?: { buffer: Buffer; headers: Headers },
  ): Promise<CreateSourceInput | undefined> {
    const response =
      observedResponse ??
      (await this.fetchBytes(
        url,
        'application/json,text/csv,application/zip,application/x-zip-compressed,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel',
        deadline,
        allowUrl,
        'download',
      ));
    if (!response) return undefined;
    const parseStartedAt = Date.now();
    try {
      const responseMime = response.headers.get('content-type');
      const filename = downloadFileName(url, response.headers);
      const verification = verifyDownloadPayload(
        filename,
        responseMime,
        response.buffer,
      );
      if (!verification.ok) {
        this.logger.log(
          `site discovery download stage=verification_failed host=${this.safeUrl(url)?.hostname ?? 'invalid'} file=${filename.slice(0, 120)} reason=${verification.reason}`,
        );
        return undefined;
      }
      const mimeType =
        !responseMime || responseMime.includes('octet-stream')
          ? mimeFromUrl(filename)
          : responseMime;
      const archiveDownload =
        /\.zip$/i.test(filename) ||
        /application\/(?:zip|x-zip-compressed)/i.test(mimeType);
      const extractionBudget = archiveDownload ? { calls: 5 } : budget;
      if (archiveDownload && isBeaStateGdpGrowthQuery(query)) {
        const bea = await parseBeaStateGdpGrowth(response.buffer, url);
        if (bea) return bea;
      }
      if (isUnWupUrbanizationQuery(query)) {
        const urbanization = await parseUnWupUrbanization(
          response.buffer, url, query, context,
        );
        if (urbanization) return urbanization;
      }
      let modeled =
        this.adaptiveEnabled && extractionBudget && this.adaptive?.configured
          ? await this.adaptive
              .fromBuffer(
                response.buffer,
                filename,
                mimeType,
                url,
                query,
                context ?? {},
                deadline,
                extractionBudget,
                sourceTitle,
              )
              .catch(() => undefined)
          : undefined;
      if (
        archiveDownload &&
        !hasValidatedAnnualSeries(modeled?.rows, context)
      ) {
        return {
          title: filename,
          origin: 'exa',
          storageType: 'knowledge',
          sourceUrl: url,
          mimeType,
          recordCount: 0,
          textContent: '',
          searchText: filename,
          metadata: {
            extractionStatus: 'extraction_unresolved',
            downloadVerified: true,
            downloadBytes: response.buffer.length,
            ...(modeled ? { adaptiveExtraction: modeled.diagnostic } : {}),
          },
        };
      }
      let buffer = response.buffer;
      const pageUrls = [url];
      let paginationComplete = true;
      if (mimeType.includes('json') && !modeled?.rows.length) {
        let payload: unknown = JSON.parse(buffer.toString('utf8'));
        const rows = portalJsonRows(payload);
        if (!rows.length) return undefined;
        let next = portalNextPage(payload, response.headers);
        let totalBytes = buffer.length;
        while (next) {
          let nextUrl: string;
          try {
            nextUrl = new URL(next, pageUrls[pageUrls.length - 1]).toString();
          } catch {
            paginationComplete = false;
            break;
          }
          if (
            pageUrls.length >= 5 ||
            pageUrls.includes(nextUrl) ||
            !this.sameHost(nextUrl, new URL(url).hostname) ||
            allowUrl?.(nextUrl) === false ||
            Date.now() >= deadline
          ) {
            paginationComplete = false;
            break;
          }
          const page = await this.fetchBytes(
            nextUrl,
            'application/json',
            deadline,
            allowUrl,
            'pagination',
          );
          if (
            !page ||
            !isDeclaredResponse('json', page.headers) ||
            (totalBytes += page.buffer.length) > this.maxBytes
          ) {
            paginationComplete = false;
            break;
          }
          try {
            payload = JSON.parse(page.buffer.toString('utf8'));
          } catch {
            paginationComplete = false;
            break;
          }
          const pageRows = portalJsonRows(payload);
          if (!pageRows.length) {
            paginationComplete = false;
            break;
          }
          rows.push(...pageRows);
          pageUrls.push(nextUrl);
          next = portalNextPage(payload, page.headers);
        }
        if (!next && portalHasMoreRecords(payload, rows.length))
          paginationComplete = false;
        buffer = Buffer.from(JSON.stringify(rows));
      }
      const acceptedBeforeFallback = Boolean(
        modeled?.rows.length && hasValidatedAnnualSeries(modeled.rows, context),
      );
      let parsedFallback = acceptedBeforeFallback
        ? undefined
        : await this.parser.parseBuffer(filename, mimeType, buffer, {
            ...(isUnWupUrbanizationWorkbook(filename) ? {} : { query }),
          });
      if (
        parsedFallback?.storageType === 'structured' &&
        Array.isArray(parsedFallback.structuredData) &&
        isUnWupUrbanizationWorkbook(filename)
      ) {
        const categories = new Set(['Rural', 'Towns', 'Cities', 'Cities and Towns']);
        const rows = parsedFallback.structuredData.flatMap((value) => {
          if (!value || typeof value !== 'object' || Array.isArray(value))
            return [];
          const row = value as Record<string, unknown>;
          const category = String(row.__sheet ?? '').trim();
          if (
            !categories.has(category) ||
            !/^[A-Z]{3}$/.test(String(row.ISO3_Code ?? '').trim())
          )
            return [];
          return [{
            ...row,
            indicator: 'Urban population share by degree of urbanization',
            unit: '%',
            category,
          }];
        });
        parsedFallback = {
          ...parsedFallback,
          structuredData: rows,
          recordCount: rows.length,
          textContent: JSON.stringify(rows),
          metadata: {
            ...parsedFallback.metadata,
            format: 'wup-2025-f02-wide-table',
            sourceSheets: [...categories],
          },
        };
      }
      const complexWorkbook = parsedFallback
        ? isComplexWorkbook(filename, mimeType, parsedFallback) &&
          !isUnWupUrbanizationWorkbook(filename)
        : false;
      if (parsedFallback && complexWorkbook) {
        if (
          this.adaptiveEnabled &&
          this.adaptive?.configured &&
          !hasValidatedAnnualSeries(modeled?.rows, context) &&
          Date.now() < deadline
        ) {
          modeled = await this.adaptive
            .fromBuffer(
              response.buffer,
              filename,
              mimeType,
              url,
              query,
              context ?? {},
              deadline,
              // Complex workbooks may require an inspect round before the
              // final declarative series plan. Keep this budget independent
              // from navigation calls so a catalogue crawl cannot consume it.
              { calls: 5 },
              sourceTitle,
            )
            .catch(() => undefined);
        }
        const acceptedModel = Boolean(
          modeled?.rows.length &&
          hasValidatedAnnualSeries(modeled.rows, context),
        );
        if (acceptedModel) {
          // Continue below with the AI-verified rows. The generic fallback is
          // retained only as diagnostic context and is never published.
        } else {
          this.logger.log(
            `site discovery extraction stage=unresolved host=${this.safeUrl(url)?.hostname ?? 'invalid'} file=${filename.slice(0, 120)} reason=ai_layout_unresolved fallbackRecords=${parsedFallback.recordCount} diagnostic=${JSON.stringify(modeled?.diagnostic ?? { status: 'unavailable', reason: 'no_model_result' })}`,
          );
          return {
            title: filename,
            origin: 'exa',
            storageType: 'knowledge',
            sourceUrl: url,
            mimeType,
            textContent: parsedFallback.textContent.slice(0, 30_000),
            searchText: `${filename}\n${parsedFallback.textContent.slice(0, 30_000)}`,
            metadata: {
              ...parsedFallback.metadata,
              provider: 'site-navigation',
              discoveryQuery: query,
              discoveredFrom,
              contentMode: 'knowledge',
              extractionStatus: 'extraction_unresolved',
              extractionReason:
                '复杂工作簿未通过 AI 年度序列识别，未发布普通解析行。',
              downloadVerified: true,
              downloadBytes: response.buffer.length,
              downloadMimeType: responseMime ?? mimeType,
              discoveryLabel: label,
              ...(modeled ? { adaptiveExtraction: modeled.diagnostic } : {}),
            },
            recordCount: 0,
          };
        }
      }
      const acceptedModel = Boolean(
        modeled?.rows.length && hasValidatedAnnualSeries(modeled.rows, context),
      );
      const parsed = acceptedModel
        ? {
            storageType: 'structured' as const,
            structuredData: modeled!.rows,
            recordCount: modeled!.rows.length,
            textContent: JSON.stringify(modeled!.rows),
            metadata: {
              format: 'model-layout',
              extractionStatus: 'ai_verified',
            },
          }
        : parsedFallback!;
      if (
        parsed.storageType !== 'structured' ||
        !parsed.structuredData ||
        !parsed.recordCount
      ) {
        this.logger.debug(
          `site discovery parse stage=empty host=${new URL(url).hostname} file=${filename.slice(0, 120)} mime=${mimeType.slice(0, 100)} elapsedMs=${Date.now() - parseStartedAt} recordCount=${parsed.recordCount ?? 0}`,
        );
        return undefined;
      }
      this.logger.debug(
        `site discovery parse stage=success host=${new URL(url).hostname} file=${filename.slice(0, 120)} mime=${mimeType.slice(0, 100)} elapsedMs=${Date.now() - parseStartedAt} recordCount=${parsed.recordCount} format=${String(parsed.metadata?.format ?? parsed.storageType).slice(0, 60)}`,
      );
      return {
        title: filename,
        origin: 'exa',
        storageType: 'structured',
        sourceUrl: url,
        mimeType,
        textContent: parsed.textContent,
        searchText: `${filename}\n${parsed.textContent}`,
        structuredData: parsed.structuredData,
        metadata: {
          ...parsed.metadata,
          provider: 'site-navigation',
          discoveryQuery: query,
          discoveredFrom,
          contentMode: 'structured',
          discoveryPageUrls: pageUrls,
          paginationComplete:
            modeled?.rows.length && mimeType.includes('json')
              ? false
              : response.headers.get('x-discovery-pagination-complete') ===
                  'false'
                ? false
                : paginationComplete,
          discoveryLabel: label,
          downloadVerified: true,
          downloadBytes: response.buffer.length,
          downloadMimeType: responseMime ?? mimeType,
          ...(modeled ? { adaptiveExtraction: modeled.diagnostic } : {}),
        },
        recordCount: parsed.recordCount,
      };
    } catch (error) {
      const host = this.safeUrl(url)?.hostname ?? 'invalid';
      this.logger.log(
        `site discovery parse stage=error host=${host} file=${this.resourceLabel(url)} error=${this.errorName(error)}`,
      );
      return undefined;
    }
  }

  private async fetchBytes(
    url: string,
    accept: string,
    deadline: number,
    allowUrl?: (url: string) => boolean,
    stage = 'fetch',
  ): Promise<{ buffer: Buffer; headers: Headers } | undefined> {
    const startedAt = Date.now();
    const initial = this.safeUrl(url);
    const host = initial?.hostname ?? 'invalid';
    const item = this.resourceLabel(url);
    const report = (outcome: string, extra = '') =>
      this.logger[stage === 'download' ? 'log' : 'debug'](
        `site discovery fetch stage=${stage} host=${host} item=${item} outcome=${outcome} elapsedMs=${Date.now() - startedAt}${extra}`,
      );
    const fail = (outcome: string): undefined => {
      report(outcome);
      return undefined;
    };
    try {
      let currentUrl = url;
      let response:
        { status: number; headers: Headers; buffer: Buffer } | undefined;
      for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) return fail('deadline');
        if (allowUrl?.(currentUrl) === false) return fail('policy_blocked');
        const safe = this.safeUrl(currentUrl);
        if (!safe) return fail('unsafe_url');
        const requestDeadline =
          Date.now() +
          Math.min(
            stage === 'download' ? this.downloadTimeoutMs : this.timeoutMs,
            remainingMs,
          );
        const addresses = await resolvePublicAddresses(
          safe.hostname,
          requestDeadline,
        );
        const connectionTimeoutMs = requestDeadline - Date.now();
        if (connectionTimeoutMs <= 0) return fail('deadline');
        if (!addresses.length) return fail('dns_rejected');
        let next: PublicHttpResponse | undefined;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            next = await this.requestPinned(
              safe,
              addresses,
              {
                Accept: accept,
                'User-Agent': 'Aird-Research-DataDiscovery/1.0',
                ...(this.populationApiToken &&
                safe.origin === 'https://population.un.org' &&
                safe.pathname.startsWith('/dataportalapi/api/v1/')
                  ? { Authorization: `Bearer ${this.populationApiToken}` }
                  : {}),
              },
              connectionTimeoutMs,
            );
            if (
              ![408, 425, 429].includes(next.status) &&
              (next.status < 500 || next.status > 599)
            )
              break;
          } catch (error) {
            if (attempt === 1) throw error;
          }
          if (attempt === 0 && Date.now() + 250 < deadline)
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        if (!next) return fail('no_response');
        if (next.status < 300 || next.status >= 400) {
          response = next;
          break;
        }
        const location = next.headers.get('location');
        if (!location || redirectCount === 3)
          return fail('redirect_limit_or_missing');
        const redirected = new URL(location, currentUrl);
        if (
          !this.relatedHost(redirected.href, safe.hostname.toLowerCase()) ||
          (safe.protocol === 'https:' && redirected.protocol !== 'https:') ||
          (this.populationApiToken &&
            safe.origin === 'https://population.un.org' &&
            safe.pathname.startsWith('/dataportalapi/api/v1/') &&
            redirected.origin !== safe.origin)
        )
          return fail('redirect_rejected');
        currentUrl = redirected.toString();
      }
      if (!response) return fail('no_response');
      if (response.status < 200 || response.status >= 300) {
        report('http_error', ` status=${response.status}`);
        return undefined;
      }
      if (response.buffer.length > this.maxBytes)
        return fail('body_size_limit');
      if (!response.buffer.length) return fail('empty_body');
      const buffer = response.buffer;
      report(
        'ok',
        ` status=${response.status} bytes=${buffer.length} mime=${(response.headers.get('content-type') ?? 'unknown').slice(0, 80)}`,
      );
      return { buffer, headers: response.headers };
    } catch (error) {
      return fail(this.errorName(error));
    }
  }

  private requestPinned(
    url: URL,
    addresses: PublicAddress | PublicAddress[],
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<PublicHttpResponse> {
    return requestPinned(url, addresses, headers, {
      timeoutMs,
      maxBytes: this.maxBytes,
    });
  }

  private safeUrl(value: string): URL | undefined {
    try {
      const url = new URL(value);
      if (!publicResearchWebsite(value)) return undefined;
      const host = url.hostname.toLowerCase();
      if (
        host === 'localhost' ||
        /^(127\.|10\.|192\.168\.|169\.254\.)/.test(host) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
        host === '::1' ||
        host.startsWith('fc') ||
        host.startsWith('fd')
      )
        return undefined;
      return url;
    } catch {
      return undefined;
    }
  }

  private sameHost(value: string, hostname: string) {
    const url = this.safeUrl(value);
    return Boolean(url && url.hostname.toLowerCase() === hostname);
  }

  private relatedHost(value: string, hostname: string) {
    const url = this.safeUrl(value);
    if (!url) return false;
    if (url.hostname.toLowerCase() === hostname.toLowerCase()) return true;
    const domain = getDomain(hostname, { allowPrivateDomains: true });
    return Boolean(
      domain &&
      domain === getDomain(url.hostname, { allowPrivateDomains: true }),
    );
  }

  private normalizeUrl(value: string) {
    try {
      const url = new URL(value);
      url.hash = '';
      return url.toString();
    } catch {
      return value;
    }
  }

  private resourceLabel(value: string) {
    try {
      const name = new URL(value).pathname.split('/').filter(Boolean).pop();
      return (name ?? 'root').replace(/[\r\n\t]/g, '_').slice(0, 120);
    } catch {
      return 'invalid';
    }
  }

  private errorName(error: unknown) {
    if (error && typeof error === 'object' && 'name' in error) {
      const name = (error as { name?: unknown }).name;
      if (typeof name === 'string') return name.slice(0, 60);
    }
    return 'UnknownError';
  }
}

function extractLinks(
  html: string,
  baseUrl: string,
): Array<{ url: string; label: string }> {
  const documentUrl = baseUrl;
  baseUrl = htmlDocumentBase(html, documentUrl);
  const links: Array<{ url: string; label: string }> = [];
  const pattern =
    /<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi;
  for (const match of html.matchAll(pattern)) {
    try {
      const url = new URL(match[1], baseUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      url.hash = '';
      const accessibleLabel = match[0].match(
        /\b(?:aria-label|title)\s*=\s*["']([^"']+)["']/i,
      )?.[1];
      const before = html.slice(Math.max(0, match.index! - 1_500), match.index);
      // Catalogue rows often say only "Download" on the anchor. Keep the enclosing
      // row/list item's subject so arbitrary indicators can compete for the budget.
      const context =
        before.match(
          /<(tr|li)\b[^>]*>((?:(?!<\/(?:tr|li)\s*>)[\s\S])*)$/i,
        )?.[2] ?? '';
      links.push({
        url: url.toString(),
        label: stripHtml(
          [accessibleLabel, context, match[2]].filter(Boolean).join(' '),
        ),
      });
    } catch {
      // Ignore malformed or javascript links.
    }
  }
  for (const match of html.matchAll(
    /<frame\b[^>]*?src\s*=\s*["']([^"']+)["']/gi,
  )) {
    try {
      const url = new URL(match[1], baseUrl);
      links.push({ url: url.toString(), label: '统计目录' });
    } catch {
      // Ignore malformed frame URLs.
    }
  }
  // Standards-compliant HTML parsing also covers unquoted hrefs and entities.
  for (const link of htmlDataDocument(html, documentUrl).links)
    if (!links.some((existing) => existing.url === link.url)) links.push(link);
  return links;
}

function isDataCatalogue(label: string, url: string) {
  return /\b(?:downloads?|datasets?|catalog(?:ue)?|data\s+(?:tables?|files?|bank))\b|下载|数据目录|数据表/i.test(
    `${label} ${url}`,
  );
}

function isInterfaceDocumentation(label: string, url: string) {
  return /\b(?:api|openapi|swagger|developer|developers|odata)\b|接口文档|开发者|数据接口/i.test(
    `${label} ${url}`,
  );
}

function navigationScore(
  link: CrawlLink,
  parent: URL,
  query: string,
  context?: DataDiscoveryContext,
) {
  // Score the path and parameters introduced by this link. Shared directories
  // such as /catalog or /solar carry no information about the next branch.
  const url = new URL(link.url);
  const path = url.pathname.split('/');
  const base = parent.pathname.split('/');
  let common = 0;
  while (common < path.length && path[common] === base[common]) common++;
  const route = [
    ...path.slice(common),
    ...[...url.searchParams]
      .filter(([key, value]) => !parent.searchParams.has(key, value))
      .flat(),
  ].join(' ');
  const labelScore = discoveryRelevance(query, link.label, '', context);
  const routeScore = discoveryRelevance(query, '', route, context);
  const subject = labelScore > 5 || routeScore > 0;
  const explicitRoute =
    isInterfaceDocumentation(link.label, route) ||
    isDownloadEndpoint(link) ||
    /\bdownloads?\b|下载/i.test(`${link.label} ${route}`);
  const dataRoute = explicitRoute || isDataCatalogue(link.label, route);
  return {
    subject,
    // Prefer explicit downloads and API routes over a matching report, but
    // don't let generic catalogue descendants displace a subject directory.
    preferred: subject || explicitRoute,
    priority: (dataRoute ? 100 : 0) + labelScore + routeScore,
  };
}

function isPaginationLink(link: CrawlLink, parent: URL) {
  const url = new URL(link.url);
  if (url.origin !== parent.origin || url.pathname !== parent.pathname)
    return false;
  const changed = [
    ...new Set([...url.searchParams.keys(), ...parent.searchParams.keys()]),
  ].filter((key) => url.searchParams.get(key) !== parent.searchParams.get(key));
  return (
    changed.length > 0 &&
    changed.every(
      (key) =>
        /^(?:page|p|offset|start|cursor|after)$/i.test(key) &&
        url.searchParams.has(key),
    )
  );
}

function isNavigationLink(label: string, url: string) {
  return (
    isInterfaceDocumentation(label, url) ||
    /download|data|dataset|indicator|database|catalog|statistics|report|publication|下载|数据|指标|数据库|统计|报告/i.test(
      `${label} ${url}`,
    )
  );
}

function isStructuredUrl(url: string) {
  return /\.(csv|json|zip|xlsx?)(?:$|[?#])/i.test(url);
}

function coversSelection(
  downloads: Array<CreateSourceInput | undefined>,
  query: string,
  context?: DataDiscoveryContext,
) {
  const files = downloads.filter((file): file is CreateSourceInput => !!file);
  if (!context || !files.length) return files.length > 0;
  const scope = {
    originalQuery: query,
    searchQuery: query,
    entities: context.entityCodes?.map(({ code }) => code) ?? [],
    regions: context.regions,
    dimensions: context.dimensions,
    metrics:
      context.metricCodes?.map(({ label }) => label) ?? context.metrics ?? [],
    preferredIndicatorCodes:
      context.preferredIndicatorCodes ??
      context.metricCodes?.map(({ code }) => code) ??
      [],
    translations: context.translations,
    discovery: context.discovery,
    periods: context.periods ?? [],
    mustTerms: [],
    intent: 'metric_query' as const,
    confidence: 1,
  };
  // Only test completeness when the planner supplied a concrete annual scope.
  // Several selected files can cover different years of the same request.
  if (
    scope.entities.length &&
    context.metricCodes?.length &&
    scope.periods.length &&
    scope.periods.every((period) => /^\d{4}$/.test(period))
  )
    return checkStructuredCoverage(files, scope).gaps.length === 0;
  return files.some(
    (file) => selectScopedRows(file.structuredData, scope).length > 0,
  );
}

function coversRequestedYears(
  label: string,
  query: string,
  context?: DataDiscoveryContext,
) {
  const years = (context?.periods?.length ? context.periods.join(' ') : query)
    .match(/(?:19|20|21)\d{2}/g)
    ?.map(Number);
  if (!years || years.length < 2) return false;
  for (const [, start, end] of label
    .normalize('NFKC')
    .matchAll(
      /\b((?:19|20|21)\d{2})\s*年?\s*(?:[-–—~至到]|to)\s*((?:19|20|21)\d{2}|present\b|current\b|今)/gi,
    )) {
    if (
      years.every(
        (year) =>
          year >= Number(start) && (!/^\d/.test(end) || year <= Number(end)),
      )
    )
      return true;
  }
  return false;
}

function isDownloadEndpoint(link: CrawlLink) {
  return isPortalEndpoint(link.url) || /portal data/.test(link.label);
}

function linkScore(
  link: CrawlLink,
  query: string,
  context?: DataDiscoveryContext,
) {
  const relevance = discoveryRelevance(query, link.label, link.url, context);
  const dataLink = isStructuredUrl(link.url) || isDownloadEndpoint(link);
  return (
    (link.modelSelected ? 1000 : 0) +
    (dataLink ? 100 : 0) +
    (coversRequestedYears(link.label, query, context) ? 15 : 0) +
    (/download|data|dataset|indicator|excel|csv|下载|数据|指标/i.test(
      `${link.label} ${link.url}`,
    )
      ? 30
      : 0) +
    relevance -
    link.depth
  );
}

function isHtml(contentType: string) {
  return !contentType || /html|xhtml/i.test(contentType);
}

function verifyDownloadPayload(
  filename: string,
  contentType: string | null,
  buffer: Buffer,
): { ok: true } | { ok: false; reason: string } {
  if (!buffer.length) return { ok: false, reason: 'empty_body' };
  const mime = (contentType ?? '').toLowerCase();
  const name = filename.toLowerCase();
  if (/(?:html|xhtml)/i.test(mime))
    return { ok: false, reason: 'html_response_for_download' };
  if (
    /\.xlsx?$/.test(name) &&
    !/(?:spreadsheet|excel|octet-stream|zip)/i.test(mime)
  )
    return { ok: false, reason: `unexpected_excel_mime:${mime || 'missing'}` };
  if (/\.csv$/.test(name) && mime && !/(?:csv|text|octet-stream)/i.test(mime))
    return { ok: false, reason: `unexpected_csv_mime:${mime}` };
  if (/\.json$/.test(name) && mime && !/(?:json|text|octet-stream)/i.test(mime))
    return { ok: false, reason: `unexpected_json_mime:${mime}` };
  return { ok: true };
}

function isComplexWorkbook(
  filename: string,
  mimeType: string,
  parsed: { metadata?: Record<string, unknown>; recordCount: number },
): boolean {
  if (
    !/\.xlsx?$/.test(filename.toLowerCase()) &&
    !/(?:spreadsheet|excel)/i.test(mimeType)
  )
    return false;
  const sheets = Array.isArray(parsed.metadata?.sheets)
    ? parsed.metadata.sheets.length
    : 0;
  return sheets > 1 || parsed.recordCount > 500;
}

function isUnWupUrbanizationWorkbook(filename: string): boolean {
  return /^WUP2025-F02-Degree-of-Urbanization_percPop_by_category\.xlsx$/i.test(
    filename,
  );
}

function hasValidatedAnnualSeries(
  rows: Array<Record<string, unknown>> | undefined,
  context?: DataDiscoveryContext,
): boolean {
  if (!rows?.length) return false;
  const requestedPeriods = new Set(context?.periods ?? []);
  let matchedPeriods = 0;
  const fieldValue = (row: Record<string, unknown>, names: string[]) => {
    const wanted = new Set(names.map((name) => name.toLowerCase()));
    const entry = Object.entries(row).find(([key]) =>
      wanted.has(key.normalize('NFKC').toLowerCase()),
    );
    return entry?.[1];
  };
  for (const row of rows) {
    const period = String(
      fieldValue(row, ['year', 'period', '年份', '年度']) ?? '',
    )
      .trim()
      .replace(/年$/, '');
    const value = fieldValue(row, [
      'value',
      'metric_value',
      'dataValue',
      '数值',
      'amount',
      'obs_value',
      'observation_value',
    ]);
    if (!/^\d{4}$/.test(period) || !isFiniteNumeric(value)) continue;
    if (!requestedPeriods.size || requestedPeriods.has(period))
      matchedPeriods++;
  }
  return matchedPeriods >= (requestedPeriods.size > 1 ? 2 : 1);
}

function isFiniteNumeric(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  return Number.isFinite(
    Number(value.replace(/,/g, '').replace(/%$/, '').trim()),
  );
}

function isDataContentType(value: string) {
  return /json|csv|spreadsheet|excel/i.test(value);
}

function isDeclaredResponse(
  format: 'json' | 'csv' | 'unknown',
  headers: Headers,
) {
  const mime = headers.get('content-type') ?? '';
  if (/html|xhtml|problem\+json/i.test(mime)) return false;
  if (format === 'json') return /json/i.test(mime);
  if (format === 'csv') return /csv|spreadsheet|excel/i.test(mime);
  return isDataContentType(mime);
}

/** No recognized observations does not by itself prove pagination has ended. */
function isExplicitEmptyApiPage(payload: unknown, depth = 0): boolean {
  if (Array.isArray(payload)) return payload.length === 0;
  if (!payload || typeof payload !== 'object' || depth >= 8) return false;
  const object = payload as Record<string, unknown>;
  if (
    (object.error != null && object.error !== false && object.error !== '') ||
    (object.errors != null &&
      !(Array.isArray(object.errors) && object.errors.length === 0)) ||
    object.success === false ||
    (typeof object.status === 'number' && object.status >= 400)
  )
    return false;
  const envelopes = [
    'data',
    'results',
    'records',
    'observations',
    'items',
    'rows',
    'payload',
    'response',
  ].filter((key) => Object.hasOwn(object, key));
  return (
    envelopes.length > 0 &&
    envelopes.every((key) => isExplicitEmptyApiPage(object[key], depth + 1))
  );
}

function stripHtml(value: string) {
  return value
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function fileNameFromUrl(url: string) {
  try {
    const value = decodeURIComponent(
      new URL(url).pathname.split('/').pop() || 'dataset',
    );
    return value.includes('.') ? value : `${value}.bin`;
  } catch {
    return 'dataset.bin';
  }
}

function mimeFromUrl(url: string) {
  if (/\.zip(?:$|[?#])/i.test(url)) return 'application/zip';
  if (/\.csv(?:$|[?#])/i.test(url)) return 'text/csv';
  if (/\.json(?:$|[?#])/i.test(url)) return 'application/json';
  if (/\.xlsx(?:$|[?#])/i.test(url))
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (/\.xls(?:$|[?#])/i.test(url)) return 'application/vnd.ms-excel';
  return 'application/octet-stream';
}

function downloadFileName(url: string, headers: Headers) {
  const disposition = headers.get('content-disposition') ?? '';
  const encoded = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1];
  const plain = disposition.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
  try {
    const filename = (
      encoded ? decodeURIComponent(encoded) : (plain?.[1] ?? plain?.[2] ?? '')
    )
      .trim()
      .split(/[\\/]/)
      .pop();
    if (filename && /\.(?:csv|json|xlsx?)$/i.test(filename)) return filename;
  } catch {
    /* Use URL and format hints when the filename is malformed. */
  }
  const name = fileNameFromUrl(url);
  const parsed = new URL(url);
  const format =
    parsed.searchParams.get('format') ??
    parsed.searchParams.get('fileType') ??
    '';
  return /^(?:csv|json|zip|xlsx?)$/i.test(format)
    ? `${name.replace(/\.bin$/, '')}.${format.toLowerCase()}`
    : name;
}
