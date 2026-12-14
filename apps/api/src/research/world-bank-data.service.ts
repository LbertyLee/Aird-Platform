import { WORLD_BANK_INDICATORS, QEDS_EXTERNAL_DEBT } from './world-bank-indicators';
import { Injectable, Logger } from '@nestjs/common';
import type { ResearchQueryPlan } from '@agent/contracts';
import { periodsFromRecentYearPhrase } from '../common/utils/recent-years';
import { QUERY_COUNTRIES } from '../common/utils/query-countries';
import { OfficialObservationCache } from './official-observation-cache';
import type { SourceEntity } from './research.types';
import * as XLSX from 'xlsx';

export interface OfficialStructuredDataset {
  title: string;
  sourceUrl: string;
  textContent: string;
  structuredData: Array<Record<string, unknown>>;
  metadata: Record<string, unknown>;
}

export interface WorldBankQueryCriteria {
  countries: string[];
  indicatorCodes: string[];
  start: number;
  end: number;
}

interface WorldBankObservation {
  indicator?: { id?: string; value?: string };
  country?: { id?: string; value?: string };
  countryiso3code?: string;
  date?: string;
  value?: number | null;
  sourceUrl?: string;
  retrievedAt?: string;
  cacheHit?: boolean;
  sourceLastUpdated?: string;
  sourceDatabase?: string;
}

const REQUEST_TIMEOUT_MS = 8_000;
const REQUEST_ATTEMPTS = 3;
const MAX_WORKBOOK_BYTES = 8_000_000;

export function worldBankWorkbookUrl(code: string) {
  return new URL(
    'https://api.worldbank.org/v2/en/indicator/' +
      code +
      '?downloadformat=excel',
  );
}

export function worldBankObservationUrl(
  countries: string[],
  code: string,
  start: number,
  end: number,
) {
  const url = new URL(
    'https://api.worldbank.org/v2/country/' +
      countries.join(';') +
      '/indicator/' +
      code,
  );
  url.searchParams.set('format', 'json');
  url.searchParams.set('date', start + ':' + end);
  url.searchParams.set(
    'per_page',
    String(Math.max(100, countries.length * (end - start + 1))),
  );
  return url;
}

export function worldBankYearEndDebtUrl(countries: string[], start: number, end: number) {
  const url = worldBankObservationUrl(countries, QEDS_EXTERNAL_DEBT.code, start, end);
  url.searchParams.set('source', QEDS_EXTERNAL_DEBT.sourceId);
  url.searchParams.set('date', `${start}Q4:${end}Q4`);
  url.searchParams.set('per_page', String(Math.max(100, countries.length * ((end - start) * 4 + 1))));
  return url;
}

const COUNTRY_CODES: Record<string, string> = Object.fromEntries(
  QUERY_COUNTRIES.flatMap(([code, ...aliases]) =>
    [code, ...aliases].map((alias) => [alias.toLowerCase(), code]),
  ),
);

@Injectable()
export class WorldBankDataService {
  private readonly logger = new Logger(WorldBankDataService.name);
  private readonly observationCache = new OfficialObservationCache(
    undefined,
    undefined,
    (message) => this.logger.warn(message),
  );

  /** Enrich the selected pages in the session snapshot; keep their IDs and access scope. */
  async hydrateSources(
    sources: SourceEntity[],
    plan: ResearchQueryPlan,
    query: string,
    enabledIndicatorCodes: string[],
  ): Promise<SourceEntity[]> {
    const candidates = sources.filter((source) => {
      if (Array.isArray(source.structuredData) && source.structuredData.length)
        return false;
      if (source.structuredData && !Array.isArray(source.structuredData))
        return false;
      try {
        const url = new URL(source.sourceUrl ?? '');
        return (
          url.protocol === 'https:' &&
          (url.hostname === 'worldbank.org' ||
            url.hostname.endsWith('.worldbank.org'))
        );
      } catch {
        return false;
      }
    });
    if (!candidates.length) return sources;
    const officialPlan = { ...plan, sources: ['World Bank'] };
    const criteria = this.getCriteria(officialPlan, query);
    if (!criteria) return sources;
    const datasets = await this.fetch(officialPlan, query);
    const rowsBySource = new Map<string, Array<Record<string, unknown>>>();
    for (const dataset of datasets) {
      const owner =
        candidates.find((source) => {
          const code = new URL(source.sourceUrl!).pathname.match(
            /\/indicator\/([^/]+)/i,
          )?.[1];
          return code === dataset.metadata.indicatorCode;
        }) ?? candidates[0];
      const rows = dataset.structuredData.flatMap((row) => {
        if (
          plan.timeRanges.length &&
          plan.timeRanges.every((period) => /^\d{4}$/.test(period)) &&
          !plan.timeRanges.includes(String(row.year))
        )
          return [];
        // Match only known catalog contracts, never a fuzzy GDP label (level vs growth).
        const code = [
          row.indicatorCode,
          row.catalogIndicatorCode,
          ...(row.indicatorCode === 'SP.POP.TOTL' && row.countryCode === 'WLD'
            ? ['world_population']
            : []),
        ].find(
          (value): value is string =>
            typeof value === 'string' && enabledIndicatorCodes.includes(value),
        );
        return code
          ? [
              {
                ...row,
                worldBankIndicatorCode: row.indicatorCode,
                indicatorCode: code,
              },
            ]
          : [];
      });
      rowsBySource.set(owner.id, [
        ...(rowsBySource.get(owner.id) ?? []),
        ...rows,
      ]);
    }
    const count = [...rowsBySource.values()].reduce(
      (sum, rows) => sum + rows.length,
      0,
    );
    this.logger.log(
      `World Bank analysis hydration: ${candidates.length} selected pages, ${count} official observations`,
    );
    if (!datasets.length) {
      this.logger.warn(
        'World Bank API returned no usable observations for the requested countries, indicators and years',
      );
    }
    return sources.map((source) => {
      const rows = rowsBySource.get(source.id);
      if (!rows?.length) return source;
      return {
        ...source,
        storageType: 'structured',
        mimeType: 'application/json',
        structuredData: rows,
        recordCount: rows.length,
        metadata: { ...source.metadata, analysisProvider: 'world-bank-api' },
      };
    });
  }

  isRequested(plan: ResearchQueryPlan, query: string): boolean {
    return (
      [...plan.sources, query]
        .join(' ')
        .toLowerCase()
        .match(/world\s*bank|worldbank|世界银行/) !== null
    );
  }

  async fetch(
    plan: ResearchQueryPlan,
    query: string,
    allowSource: (url: string) => boolean = () => true,
  ): Promise<OfficialStructuredDataset[]> {
    if (!this.isRequested(plan, query)) return [];

    const criteria = this.getCriteria(plan, query);
    if (!criteria) return [];
    const indicators = this.resolveIndicators(plan, query);
    const { countries, start, end } = criteria;
    const filterContext = [
      ...plan.countries.filter((country) =>
        Boolean(COUNTRY_CODES[country.trim().toLowerCase()]),
      ),
      ...plan.indicators,
      ...plan.timeRanges,
      ...plan.sources,
    ].join(' ');

    const settled = await Promise.allSettled(
      indicators.map(
        async (indicator, index): Promise<OfficialStructuredDataset> => {
          // Keep a small gap between requests; the public endpoint throttles
          // bursts when several indicators and countries are selected together.
          if (index > 0)
            await new Promise((resolve) => setTimeout(resolve, index * 250));
          const url = worldBankObservationUrl(
            countries,
            indicator.code,
            start,
            end,
          );
          const workbookUrl = worldBankWorkbookUrl(indicator.code);
          const load = async (request: URL) => {
            try {
              if (!allowSource(request.href))
                throw new Error('World Bank API outside selected source scope');
              return await this.requestObservations(request);
            } catch (error) {
              if (!allowSource(workbookUrl.href)) throw error;
              return this.requestWorkbook(workbookUrl, request, indicator.code);
            }
          };
          const observations =
            allowSource(url.href) && allowSource(workbookUrl.href)
              ? await this.observationCache.get(url, load)
              : await load(url);
          const rows: Array<Record<string, unknown>> = observations
            .filter(
              (item) =>
                typeof item.value === 'number' &&
                Number.isFinite(item.value) &&
                /^\d{4}$/.test(item.date ?? '') &&
                Number(item.date) >= start &&
                Number(item.date) <= end &&
                countries.includes(item.countryiso3code ?? '') &&
                item.indicator?.id === indicator.code &&
                allowSource(item.sourceUrl ?? url.href),
            )
            .map((item) => ({
              country: item.country?.value ?? item.countryiso3code ?? '',
              countryCode: item.countryiso3code ?? item.country?.id ?? '',
              year: Number(item.date),
              indicator: item.indicator?.value ?? indicator.label,
              indicatorCode: item.indicator?.id ?? indicator.code,
              catalogIndicatorCode: indicator.catalogCode,
              unit: indicator.unit,
              value: item.value,
              source: 'World Bank / 世界银行',
              sourceUrl: item.sourceUrl ?? url.toString(),
              retrievedAt: item.retrievedAt ?? new Date().toISOString(),
              cacheHit: item.cacheHit ?? false,
            }));
          return {
            title: `World Bank / 世界银行 · ${indicator.label}`,
            sourceUrl:
              typeof rows[0]?.sourceUrl === 'string'
                ? rows[0].sourceUrl
                : url.href,
            textContent: [
              filterContext,
              ...rows.map(
                (row) =>
                  `${row.country} ${row.year} ${row.indicator} ${row.value}`,
              ),
            ]
              .filter(Boolean)
              .join('\n'),
            structuredData: rows,
            metadata: {
              provider: 'world-bank-api',
              indicatorCode: indicator.code,
              countries,
              period: `${start}-${end}`,
            },
          };
        },
      ),
    );
    const datasets = settled
      .filter(
        (result): result is PromiseFulfilledResult<OfficialStructuredDataset> =>
          result.status === 'fulfilled',
      )
      .map((result) => result.value)
      .filter((dataset) => dataset.structuredData.length > 0);
    settled.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.logger.warn(
          `World Bank ${indicators[index].code} request failed: ${result.reason instanceof Error ? result.reason.message : 'unknown error'}`,
        );
      }
    });
    // IDS does not cover every reporting economy. QEDS is a separate official
    // database and code; a successful IDS request with null values is a gap too.
    if (indicators.some((indicator) => indicator.catalogCode === QEDS_EXTERNAL_DEBT.catalogCode)) {
      const covered = new Set(datasets.flatMap((dataset) => dataset.structuredData)
        .filter((row) => row.catalogIndicatorCode === QEDS_EXTERNAL_DEBT.catalogCode)
        .map((row) => `${row.countryCode}/${row.year}`));
      const missingCountries = countries.filter((country) =>
        Array.from({ length: end - start + 1 }, (_, i) => start + i).some((year) => !covered.has(`${country}/${year}`)));
      if (missingCountries.length) {
        const url = worldBankYearEndDebtUrl(missingCountries, start, end);
        if (allowSource(url.href)) {
          try {
            // Quarterly periods bypass the annual per-cell cache. Do not store
            // Q4 records in annual IDS keys or turn missing Q4 into Q3 estimates.
            const observations = await this.requestObservations(url);
            const rows = observations.flatMap((item): Array<Record<string, unknown>> => {
              const country = item.countryiso3code || item.country?.id || '';
              const period = /^(\d{4})Q4$/.exec(item.date ?? '');
              const year = period ? Number(period[1]) : NaN;
              if (!period || year < start || year > end || !missingCountries.includes(country) ||
                  covered.has(`${country}/${year}`) || item.indicator?.id !== QEDS_EXTERNAL_DEBT.code ||
                  (item.sourceDatabase != null && item.sourceDatabase !== QEDS_EXTERNAL_DEBT.sourceId) ||
                  typeof item.value !== 'number' || !Number.isFinite(item.value) || item.value < 0) return [];
              return [{ country: item.country?.value ?? country, countryCode: country, year,
                indicator: item.indicator?.value ?? QEDS_EXTERNAL_DEBT.label,
                indicatorCode: QEDS_EXTERNAL_DEBT.code, catalogIndicatorCode: QEDS_EXTERNAL_DEBT.catalogCode,
                unit: QEDS_EXTERNAL_DEBT.unit, value: item.value, source: 'World Bank QEDS SDDS',
                sourceUrl: url.href, sourcePeriod: item.date, sourceFrequency: 'quarterly',
                periodSelection: QEDS_EXTERNAL_DEBT.periodSelection, sourceDatabase: QEDS_EXTERNAL_DEBT.sourceId,
                sourceLastUpdated: item.sourceLastUpdated,
                retrievedAt: new Date().toISOString(), cacheHit: false }];
            });
            if (rows.length) datasets.push({ title: 'World Bank QEDS SDDS · Gross external debt · Q4 year-end',
              sourceUrl: url.href, structuredData: rows, textContent: JSON.stringify(rows),
              metadata: { provider: 'world-bank-qeds-api', indicatorCode: QEDS_EXTERNAL_DEBT.code,
                sourceDatabase: QEDS_EXTERNAL_DEBT.sourceId, periodSelection: QEDS_EXTERNAL_DEBT.periodSelection,
                sourceFrequency: 'quarterly', countries: missingCountries, period: `${start}-${end}` } });
          } catch {
            this.logger.warn('World Bank QEDS year-end supplementation unavailable; preserve annual gaps');
          }
        }
      }
    }
    if (datasets.length > 0) return datasets;

    return [];
  }

  private async requestWorkbook(
    url: URL,
    request: URL,
    code: string,
  ): Promise<WorldBankObservation[]> {
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (
      !response.ok ||
      !response.body ||
      Number(response.headers.get('content-length')) > MAX_WORKBOOK_BYTES
    ) {
      await response.body?.cancel();
      throw new Error('World Bank workbook unavailable');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.length;
        if (size > MAX_WORKBOOK_BYTES) {
          await reader.cancel();
          throw new Error('World Bank workbook exceeds size limit');
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks);
    const legacyExcel = bytes
      .subarray(0, 8)
      .equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'));
    const modernExcel = bytes
      .subarray(0, 4)
      .equals(Buffer.from('504b0304', 'hex'));
    if (!legacyExcel && !modernExcel)
      throw new Error('World Bank returned a non-Excel response');
    const sheet = XLSX.read(bytes, { type: 'buffer', sheets: 'Data' }).Sheets
      .Data;
    if (!sheet) throw new Error('World Bank workbook has no Data sheet');
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      raw: true,
    });
    const headerIndex = rows.findIndex(
      (row) =>
        row[0] === 'Country Name' &&
        row[1] === 'Country Code' &&
        row[2] === 'Indicator Name' &&
        row[3] === 'Indicator Code',
    );
    if (headerIndex < 0)
      throw new Error('World Bank workbook header is invalid');
    const [start, end] = request.searchParams
      .get('date')!
      .split(':')
      .map(Number);
    const countries = new Set(request.pathname.split('/')[3].split(';'));
    const columns = rows[headerIndex].flatMap((value, index) => {
      const year = Number(value);
      return index >= 4 &&
        Number.isInteger(year) &&
        year >= start &&
        year <= end
        ? [{ index, year }]
        : [];
    });
    return rows.slice(headerIndex + 1).flatMap((row) => {
      const [country, iso, name, indicator] = row;
      if (typeof iso !== 'string' || !countries.has(iso) || indicator !== code)
        return [];
      return columns.flatMap(({ index, year }) => {
        const value = row[index];
        if (typeof value !== 'number' || !Number.isFinite(value)) return [];
        return [
          {
            indicator: { id: code, value: String(name ?? code) },
            country: { id: iso, value: String(country ?? iso) },
            countryiso3code: iso,
            date: String(year),
            value,
            sourceUrl: url.href,
          },
        ];
      });
    });
  }

  /** Bound the complete response, including its body, and retry transient failures. */
  private async requestObservations(url: URL): Promise<WorldBankObservation[]> {
    const started = Date.now();
    for (let attempt = 1; attempt <= REQUEST_ATTEMPTS; attempt += 1) {
      let retryable = true;
      let retryDelay = 500 * 2 ** (attempt - 1);
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) {
          retryable =
            response.status === 408 ||
            response.status === 429 ||
            response.status >= 500;
          const retryAfter = Number(response.headers.get('retry-after'));
          if (Number.isFinite(retryAfter) && retryAfter > 0)
            retryDelay = Math.min(
              2_000,
              Math.max(retryDelay, retryAfter * 1_000),
            );
          // Release the connection before retrying; error bodies are not data.
          await response.body?.cancel();
          throw new Error(`World Bank API returned ${response.status}`);
        }
        // Body timeouts/truncated JSON must retry too, not escape the retry loop.
        const payload: unknown = await response.json();
        if (
          Array.isArray(payload) &&
          payload.length === 2 &&
          payload[1] === null &&
          payload[0]?.total === 0
        )
          return [];
        if (
          !Array.isArray(payload) ||
          payload.length !== 2 ||
          !Array.isArray(payload[1]) ||
          payload[1].some(
            (row) => !row || typeof row !== 'object' || Array.isArray(row),
          )
        )
          throw new Error(
            'World Bank API returned an invalid observation payload',
          );
        if (attempt > 1)
          this.logger.log(
            `World Bank API recovered on attempt ${attempt}/${REQUEST_ATTEMPTS} after ${Date.now() - started}ms: ${url.pathname}`,
          );
        return (payload[1] as WorldBankObservation[]).map((row) => ({ ...row,
          ...(typeof payload[0]?.lastupdated === 'string' ? { sourceLastUpdated: payload[0].lastupdated } : {}),
          ...(payload[0]?.sourceid != null ? { sourceDatabase: String(payload[0].sourceid) } : {}),
        }));
      } catch (error) {
        this.logger.warn(
          `World Bank API attempt ${attempt}/${REQUEST_ATTEMPTS} failed after ${Date.now() - started}ms: ${url.pathname}: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
        if (!retryable || attempt === REQUEST_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, retryDelay));
      }
    }
    throw new Error('World Bank API unavailable');
  }

  getCriteria(
    plan: ResearchQueryPlan,
    query: string,
  ): WorldBankQueryCriteria | undefined {
    if (!this.isRequested(plan, query)) return undefined;
    // Country-level series cannot satisfy a province/city query.
    if (plan.regions.length) return undefined;
    const indicators = this.resolveIndicators(plan, query);
    if (indicators.length === 0) return undefined;
    const { start, end } = this.resolvePeriod(plan.timeRanges, query);
    const countries = this.resolveCountries(plan.countries, query);
    // Never silently substitute world totals for an unrecognized country.
    if (!countries.length || start > end) return undefined;
    return {
      countries,
      indicatorCodes: indicators.map((indicator) => indicator.code),
      start,
      end,
    };
  }

  private resolveIndicators(plan: ResearchQueryPlan, query: string) {
    // Keep the original question in scope: a planner can return a broad alias
    // such as "GDP" even when the user explicitly asked for growth.
    const texts = [...plan.indicators, query];
    const asksForGrowth = /增速|增长率|同比|growth|real\s+gdp/i.test(query);
    const asksForLevel = /总量|现价|名义|金额|current\s+us\$|gdp\s+level/i.test(
      query,
    );
    const codes = new Set(
      texts.flatMap((text) => {
        const exact = WORLD_BANK_INDICATORS.find((indicator) =>
          [indicator.code.toLowerCase(), indicator.catalogCode].includes(
            text.trim().toLowerCase(),
          ),
        );
        if (exact && !query.trim()) return [exact.code];
        const matches = exact
          ? [exact]
          : WORLD_BANK_INDICATORS.filter((indicator) =>
              indicator.pattern.test(text),
            );
        return matches
          .filter((indicator) => {
            if (indicator.code === 'DT.DOD.DECT.CD')
              return !/占|比重|\bGNI\b|%|增速|增长率|growth/i.test(
                query || text,
              );
            if (indicator.code === 'NY.GDP.MKTP.CD')
              return (
                (!asksForGrowth || asksForLevel) &&
                !/人均|per\s*capita|增长|增速|growth|不变价|constant|实际|real/i.test(
                  text,
                )
              );
            if (indicator.code === 'NY.GDP.MKTP.KD.ZG')
              return asksForGrowth || !asksForLevel;
            if (indicator.code === 'SP.POP.TOTL')
              return !/增长|出生|自然|growth|birth/i.test(text);
            return true;
          })
          .map((indicator) => indicator.code);
      }),
    );
    return WORLD_BANK_INDICATORS.filter((indicator) =>
      codes.has(indicator.code),
    );
  }

  private resolveCountries(countries: string[], query: string): string[] {
    const codes = countries
      .map((country) => {
        const name = country.trim();
        if (/^(全球|世界|world|global|wld)$/i.test(name)) return 'WLD';
        return (
          COUNTRY_CODES[name.toLowerCase()] ??
          Object.values(COUNTRY_CODES).find(
            (code) => code === name.toUpperCase(),
          )
        );
      })
      .filter((code): code is string => Boolean(code));
    if (codes.length) return [...new Set(codes)];
    // Explicit unsupported countries must not be replaced using page text.
    if (countries.length) return [];
    const inferred = Object.entries(COUNTRY_CODES)
      .filter(([name]) =>
        /[\u4e00-\u9fff]/.test(name)
          ? query.includes(name)
          : new RegExp(`\\b${name}\\b`, 'i').test(query),
      )
      .map(([, code]) => code);
    if (inferred.length) return [...new Set(inferred)];
    return /全球|世界|\bworld\b|\bglobal\b/i.test(
      query.replace(/world\s*bank|世界银行/gi, ''),
    )
      ? ['WLD']
      : [];
  }

  private resolvePeriod(timeRanges: string[], query: string) {
    const recent = periodsFromRecentYearPhrase(query);
    if (recent) return { start: Number(recent[0]), end: Number(recent.at(-1)) };
    const match = timeRanges
      .map((value) => value.match(/(20\d{2})\D+(20\d{2})/))
      .find((value): value is RegExpMatchArray => Boolean(value));
    if (match) return { start: Number(match[1]), end: Number(match[2]) };
    const years = (timeRanges.length ? timeRanges : [query]).flatMap(
      (value) => value.match(/[12]\d{3}/g) ?? [],
    );
    if (years.length)
      return {
        start: Math.min(...years.map(Number)),
        end: Math.max(...years.map(Number)),
      };
    const year = new Date().getUTCFullYear();
    return { start: year - 4, end: year };
  }
}
