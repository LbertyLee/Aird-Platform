import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Readable, Transform } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { parse } from 'csv-parse';
import { pipeline } from 'node:stream/promises';
import ExcelJS from 'exceljs';
import {
  QUERY_COUNTRIES,
  countryCode,
  countryChineseName,
} from '../common/utils/query-countries';
import type { SemanticResolution } from '../modules/semantic/semantic.types';
import { StructuredDataStore } from './structured-data-store';
import type { SourceEntity } from './research.types';
import { WPP_METRICS } from './population-metrics';
import { PrismaService } from '../infrastructure/prisma/prisma.service';

export const WPP_2024_SHA256 =
  '286ac36bb1415e2e1ade03acfef0a29f0e4c087e2f78e38c48f50c5df89082bc';
export const WPP_2024_WORKBOOK_SHA256 =
  '98e34d9b65b53858cd08a57a566e45050b08093ad85ba5714fe6fbd78055ae6d';
export const WPP_2024_WORKBOOK_FILENAME =
  'wpp2024_demographic_indicators_compact.xlsx';
export const WPP_2024_URL =
  'https://population.un.org/wpp/assets/Excel%20Files/1_Indicator%20(Standard)/CSV_FILES/WPP2024_Demographic_Indicators_Medium.csv.gz';

export type WppQueryScope = {
  countries: Array<{ code: string; name: string }>;
  years: string[];
  metrics: (typeof WPP_METRICS)[number][];
};

type AnnualRow = {
  country: string;
  countryCode: string;
  year: number;
  variant: string;
} & Record<string, unknown>;

export function isWppSource(source: SourceEntity): boolean {
  try {
    const url = new URL(source.sourceUrl ?? '');
    return (
      source.origin === 'exa' &&
      url.protocol === 'https:' &&
      url.hostname === 'population.un.org' &&
      ![
        ...(source.title + ' ' + url.pathname).matchAll(/wpp\s*(20\d{2})/gi),
      ].some((match) => match[1] !== '2024') &&
      /^\/(?:wpp|dataportal)(?:\/|$)/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export function wpp2024ScopeFromResolution(
  resolution: SemanticResolution,
): WppQueryScope | undefined {
  if (resolution.discovery?.dataset !== 'un_wpp_2024') return undefined;
  const metricCodes = new Set(
    [
      ...resolution.metrics.map((metric) => metric.code),
      ...(resolution.discovery.metricMappings ?? []).map(
        (metric) => metric.code,
      ),
    ].map((code) => code.trim().toLowerCase()),
  );
  const metrics = WPP_METRICS.filter((metric) => metricCodes.has(metric.code));
  const names = [
    ...resolution.entities.flatMap((entity) => [entity.code, entity.name]),
    ...(resolution.discovery.entities ?? []),
    ...(resolution.entityGroups ?? []).flatMap((group) => group.members),
  ];
  const countryCodes = new Set(
    names.map(countryCode).filter((code): code is string => !!code),
  );
  const countries = QUERY_COUNTRIES.filter(([code]) =>
    countryCodes.has(code),
  ).map(([code]) => ({ code, name: countryChineseName(code) }));

  let firstYear: number;
  let lastYear: number;
  if (resolution.time.type === 'YEAR' && resolution.time.value) {
    firstYear = resolution.time.value;
    lastYear = resolution.time.value;
  } else if (
    resolution.time.type === 'RANGE' &&
    resolution.time.start &&
    resolution.time.end
  ) {
    firstYear = Number(resolution.time.start);
    lastYear = Number(resolution.time.end);
  } else {
    return undefined;
  }
  if (
    !Number.isInteger(firstYear) ||
    !Number.isInteger(lastYear) ||
    firstYear < 1950 ||
    lastYear > 2100 ||
    firstYear > lastYear ||
    !countries.length ||
    !metrics.length
  )
    return undefined;

  return {
    countries,
    years: Array.from({ length: lastYear - firstYear + 1 }, (_, index) =>
      String(firstYear + index),
    ),
    metrics,
  };
}

@Injectable()
export class UnWppDataService {
  private readonly logger = new Logger(UnWppDataService.name);
  private readonly store: StructuredDataStore;
  private workbookPathPromise?: Promise<string | undefined>;
  private workbookPromise?: Promise<ExcelJS.Workbook>;

  constructor(prisma?: PrismaService) {
    this.store = new StructuredDataStore(
      undefined,
      undefined,
      (message) => this.logger.warn(message),
      prisma,
    );
  }

  async retrieveQuerySource(scope: WppQueryScope): Promise<
    | {
        scope: WppQueryScope;
        source: SourceEntity;
      }
    | undefined
  > {
    const placeholder: SourceEntity = {
      id: 'un-wpp-2024-direct-query',
      title: '联合国 WPP 2024 官方年度数据',
      origin: 'exa',
      storageType: 'knowledge',
      sourceUrl: 'https://population.un.org/wpp/',
      mimeType: 'text/html',
      excerpt: '联合国 WPP 2024 官方人口年度数据',
      recordCount: 0,
      createdAt: new Date().toISOString(),
      textContent: '联合国 WPP 2024 官方人口年度数据',
    };
    const hydrated = await this.hydrateSources(
      [placeholder],
      `WPP 2024 official medium variant annual population data ${scope.metrics
        .map((metric) => metric.name)
        .join(' ')}`,
      scope.countries.map((country) => country.name),
      scope.years,
      scope.metrics.map((metric) => metric.code),
    );
    const source = hydrated[0];
    if (
      !source ||
      source.metadata?.analysisProvider !== 'un-wpp-2024' ||
      !Array.isArray(source.structuredData) ||
      !source.structuredData.length
    ) {
      throw new ServiceUnavailableException(
        '联合国 WPP 2024 官方年度数据暂时无法读取，请稍后重试。',
      );
    }
    return { scope, source };
  }

  async hydrateSources(
    sources: SourceEntity[],
    query: string,
    entities: string[],
    periods: string[],
    enabledCodes: string[],
  ): Promise<SourceEntity[]> {
    const editions = [
      ...query.matchAll(
        /(?:wpp|世界人口展望|world\s+population\s+prospects)[》」”\s]*(20\d{2})/gi,
      ),
    ];
    if (editions.some((match) => match[1] !== '2024')) return sources;
    const metrics = WPP_METRICS.filter(
      (metric) =>
        metric.pattern.test(query) && enabledCodes.includes(metric.code),
    );
    const countries = QUERY_COUNTRIES.filter(([code, ...aliases]) =>
      entities.some((entity) =>
        [code, ...aliases].some(
          (alias) => alias.toLowerCase() === entity.toLowerCase(),
        ),
      ),
    ).map(([code, name]) => ({ code, name }));
    const years = periods
      .map(Number)
      .filter((year) => Number.isInteger(year) && year >= 1950 && year <= 2100);
    if (!metrics.length || !countries.length || !years.length) return sources;
    // Never silently substitute the medium scenario for another explicitly requested variant.
    if (
      /高(?:方案|情景|变体)|低(?:方案|情景|变体)|high\s*(?:variant|fertility|scenario)|low\s*(?:variant|fertility|scenario)|constant\s*fertility|不变生育|恒定生育|零迁移|zero\s*migration/i.test(
        query,
      )
    )
      return sources;
    const countryCodes = [
      ...new Set(countries.map((country) => country.code)),
    ].sort();
    // A generic historical lookup must not gain projected births merely because
    // search returned a UN portal page. WPP 2024 estimates end in 2023.
    const allowsProjection =
      /wpp|世界人口展望|world\s+population\s+prospects|预测|projection|forecast/i.test(
        query,
      );
    const selectedYears = [...new Set(years)]
      .filter((year) => allowsProjection || year <= 2023)
      .sort((a, b) => a - b);
    if (!selectedYears.length) return sources;
    const hasOfficialSnapshot = (source: SourceEntity) =>
      !source.metadata?.tableMapping &&
      source.metadata?.analysisProvider === 'un-wpp-2024' &&
      source.metadata.officialDataUrl === WPP_2024_URL;
    const coversRequestedRows = (data: unknown) => {
      if (!Array.isArray(data)) return false;
      const keys = new Set(
        data.flatMap((row) =>
          row && typeof row.value === 'number' && Number.isFinite(row.value)
            ? [`${row.countryCode}/${row.year}/${row.indicatorCode}`]
            : [],
        ),
      );
      return countryCodes.every((code) =>
        selectedYears.every((year) =>
          metrics.every((metric) => keys.has(`${code}/${year}/${metric.code}`)),
        ),
      );
    };
    if (
      sources.some(
        (source) =>
          hasOfficialSnapshot(source) &&
          coversRequestedRows(source.structuredData),
      )
    )
      return sources;
    const candidates = sources.filter(
      (source) =>
        hasOfficialSnapshot(source) ||
        (isWppSource(source) &&
          (source.structuredData == null ||
            (Array.isArray(source.structuredData) &&
              !source.structuredData.length))),
    );
    if (!candidates.length) return sources;
    try {
      const key = this.store.fingerprint({
        provider: 'un-wpp-2024-medium-v1',
        countries: countryCodes,
        years: selectedYears,
      });
      const annual = await this.store.getOrLoad(
        'remote',
        key,
        () => this.download(countryCodes, selectedYears),
        (data) =>
          data.length === countryCodes.length * selectedYears.length &&
          data.every((row) =>
            metrics.every((metric) => typeof row[metric.column] === 'number'),
          ),
      );
      const rows = annual.flatMap((row) =>
        metrics.flatMap((metric) => {
          const raw = row[metric.column];
          if (typeof raw !== 'number' || !Number.isFinite(raw)) return [];
          return [
            {
              country:
                countries.find((country) => country.code === row.countryCode)
                  ?.name ?? row.country,
              countryCode: row.countryCode,
              year: row.year,
              indicator: metric.name,
              indicatorCode: metric.code,
              value: Number((raw * metric.factor).toFixed(6)),
              unit: metric.unit,
              sourceUrl: WPP_2024_URL,
              sourceColumn: metric.column,
              sourceValue: raw,
              sourceFileUnit: metric.factor === 1000 ? '千人' : '子女/妇女',
              revision: 'WPP 2024',
              variant: row.variant,
              estimateType: row.year <= 2023 ? 'estimate' : 'projection',
            },
          ];
        }),
      );
      if (!rows.length)
        throw new Error(
          'official file contained no matching numeric observations',
        );
      this.logger.log(
        `UN WPP 2024 hydration: countries=${countryCodes.join(',')} years=${selectedYears[0]}-${selectedYears.at(-1)} observations=${rows.length}`,
      );
      const ownerId = candidates[0].id;
      if (hasOfficialSnapshot(candidates[0]) && !coversRequestedRows(rows))
        throw new Error(
          'official file did not cover the requested snapshot scope',
        );
      return sources.map((source) =>
        source.id === ownerId
          ? {
              ...source,
              storageType: 'structured',
              mimeType: 'application/json',
              structuredData: rows,
              recordCount: rows.length,
              metadata: {
                ...source.metadata,
                analysisProvider: 'un-wpp-2024',
                officialDataUnavailable: false,
                officialDataUrl: WPP_2024_URL,
              },
            }
          : source,
      );
    } catch (error) {
      this.logger.warn(`UN WPP 2024 hydration failed: ${String(error)}`);
      return sources.map((source) =>
        candidates.some((candidate) => candidate.id === source.id)
          ? {
              ...source,
              metadata: { ...source.metadata, officialDataUnavailable: true },
            }
          : source,
      );
    }
  }

  /** A version-pinned official file can be prewarmed where international downloads are slow. */
  private async verifiedLocalFile(): Promise<string | undefined> {
    if (process.env.NODE_ENV === 'test') return undefined;
    const file = resolve(
      process.env.OFFICIAL_DATA_CACHE_DIR || 'storage/official-data',
      'WPP2024_Demographic_Indicators_Medium.csv.gz',
    );
    try {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      if (hash.digest('hex') === WPP_2024_SHA256) return file;
      this.logger.warn(
        'Cached UN WPP 2024 file checksum mismatch; using the official download',
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        this.logger.warn(
          'Cached UN WPP 2024 file unreadable; using the official download',
        );
    }
    return undefined;
  }

  private async verifiedLocalWorkbook(): Promise<string | undefined> {
    this.workbookPathPromise ??= this.findVerifiedLocalWorkbook();
    return this.workbookPathPromise;
  }

  private async findVerifiedLocalWorkbook(): Promise<string | undefined> {
    const candidates = [
      resolve(
        process.cwd(),
        'resources/official-data',
        WPP_2024_WORKBOOK_FILENAME,
      ),
      resolve(process.cwd(), '../../', WPP_2024_WORKBOOK_FILENAME),
      resolve(process.cwd(), WPP_2024_WORKBOOK_FILENAME),
    ];
    for (const file of [...new Set(candidates)]) {
      try {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        if (hash.digest('hex') === WPP_2024_WORKBOOK_SHA256) return file;
        this.logger.warn(
          `Cached UN WPP 2024 workbook checksum mismatch: ${file}`,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          this.logger.warn(
            `Cached UN WPP 2024 workbook unreadable: ${String(error)}`,
          );
      }
    }
    return undefined;
  }

  private async downloadFromWorkbook(
    file: string,
    countries: string[],
    years: number[],
  ): Promise<AnnualRow[]> {
    this.workbookPromise ??= (async () => {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(file);
      return workbook;
    })();
    const workbook = await this.workbookPromise;
    const selectedCountries = new Set(countries);
    const selectedYears = new Set(years);
    const columnNames = {
      code: 'ISO3 Alpha-code',
      location: 'Region, subregion, country or area *',
      year: 'Year',
      population: 'Total Population, as of 1 July (thousands)',
      fertility: 'Total Fertility Rate (live births per woman)',
      births: 'Births (thousands)',
      migration: 'Net Number of Migrants (thousands)',
    };
    const metricColumns = new Map(
      WPP_METRICS.map((metric) => [
        metric.column,
        columnNames[
          metric.code === 'population_total'
            ? 'population'
            : metric.code === 'tfr'
              ? 'fertility'
              : metric.code === 'births'
                ? 'births'
                : 'migration'
        ],
      ]),
    );
    const rows: AnnualRow[] = [];
    const seen = new Set<string>();
    const sheets = [
      { name: 'Estimates', min: 1950, max: 2023, variant: 'Estimates' },
      { name: 'Medium variant', min: 2024, max: 2100, variant: 'Medium' },
    ];
    for (const sheet of sheets) {
      const worksheet = workbook.getWorksheet(sheet.name);
      if (!worksheet) throw new Error(`WPP workbook is missing ${sheet.name}`);
      const headerRow = worksheet.getRow(17);
      const columns = new Map<string, number>();
      headerRow.eachCell((cell, column) => {
        if (typeof cell.value === 'string') columns.set(cell.value, column);
      });
      const required = [
        columnNames.code,
        columnNames.location,
        columnNames.year,
        ...metricColumns.values(),
      ];
      if (required.some((name) => !columns.has(name)))
        throw new Error(`WPP workbook ${sheet.name} schema mismatch`);

      worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
        if (rowNumber < 18) return;
        const code = this.workbookText(
          row.getCell(columns.get(columnNames.code)!).value,
        );
        const year = Number(row.getCell(columns.get(columnNames.year)!).value);
        if (
          !selectedCountries.has(code) ||
          !selectedYears.has(year) ||
          year < sheet.min ||
          year > sheet.max
        )
          return;
        const key = `${code}/${year}`;
        if (seen.has(key))
          throw new Error(`duplicate WPP workbook row: ${key}`);
        seen.add(key);
        const item: AnnualRow = {
          country: this.workbookText(
            row.getCell(columns.get(columnNames.location)!).value,
          ),
          countryCode: code,
          year,
          variant: sheet.variant,
        };
        for (const [metricColumn, field] of metricColumns) {
          const value = this.workbookNumber(
            row.getCell(columns.get(field)!).value,
          );
          if (value !== undefined) item[metricColumn] = value;
        }
        rows.push(item);
      });
    }
    return rows;
  }

  private workbookText(value: ExcelJS.CellValue): string {
    if (typeof value === 'string' || typeof value === 'number')
      return String(value);
    if (value && typeof value === 'object' && 'text' in value)
      return String(value.text);
    return '';
  }

  private workbookNumber(value: ExcelJS.CellValue): number | undefined {
    const candidate =
      value && typeof value === 'object' && 'result' in value
        ? value.result
        : value;
    if (typeof candidate !== 'number' || !Number.isFinite(candidate))
      return undefined;
    return candidate;
  }

  /** Stream the official gzip CSV; keep only the requested countries/years in memory. */
  async download(countries: string[], years: number[]): Promise<AnnualRow[]> {
    const cached = await this.verifiedLocalFile();
    if (!cached) {
      const workbook = await this.verifiedLocalWorkbook();
      if (workbook) {
        try {
          return await this.downloadFromWorkbook(workbook, countries, years);
        } catch (error) {
          this.logger.warn(
            `Cached UN WPP 2024 workbook could not serve the request: ${String(error)}`,
          );
        }
      }
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const deadline = AbortSignal.timeout(60_000);
        let input: Readable;
        if (cached) input = createReadStream(cached);
        else {
          const response = await fetch(WPP_2024_URL, {
            signal: deadline,
            redirect: 'error',
          });
          if (!response.ok || !response.body) {
            await response.body?.cancel();
            throw new Error(`official CSV HTTP ${response.status}`);
          }
          input = Readable.fromWeb(response.body as never);
        }
        const selectedCountries = new Set(countries);
        const selectedYears = new Set(years);
        const rows: AnnualRow[] = [];
        let bytes = 0;
        const limit = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length;
            callback(
              bytes > 256 * 1024 * 1024
                ? new Error('official CSV exceeds size limit')
                : null,
              chunk,
            );
          },
        });
        const parser = parse({
          bom: true,
          columns: (headers: string[]) => {
            const required = [
              'ISO3_code',
              'Location',
              'Time',
              'Variant',
              'VarID',
              ...WPP_METRICS.map((metric) => metric.column),
            ];
            if (required.some((column) => !headers.includes(column)))
              throw new Error('official CSV schema mismatch');
            return headers;
          },
          skip_empty_lines: true,
          max_record_size: 64 * 1024,
        });
        await pipeline(
          input,
          createGunzip(),
          limit,
          parser,
          async (records) => {
            const seen = new Set<string>();
            for await (const record of records) {
              if (
                !selectedCountries.has(record.ISO3_code) ||
                !selectedYears.has(Number(record.Time))
              )
                continue;
              if (record.Variant !== 'Medium' || record.VarID !== '2') continue;
              const key = `${record.ISO3_code}/${record.Time}`;
              if (seen.has(key))
                throw new Error(
                  `duplicate country/year in official CSV: ${key}`,
                );
              seen.add(key);
              const row: AnnualRow = {
                country: record.Location,
                countryCode: record.ISO3_code,
                year: Number(record.Time),
                variant: 'Medium',
              };
              for (const metric of WPP_METRICS) {
                const raw = String(record[metric.column] ?? '').trim();
                if (
                  raw &&
                  /^-?\d+(?:\.\d+)?$/.test(raw) &&
                  Number.isFinite(Number(raw))
                )
                  row[metric.column] = Number(raw);
              }
              rows.push(row);
            }
          },
          { signal: deadline },
        );
        return rows;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }
}
