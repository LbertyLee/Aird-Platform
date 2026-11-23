import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../infrastructure/prisma/prisma.service';
import { CHINA_REGIONS } from '../common/utils/china-regions';

type Namespace = 'sources' | 'remote' | 'extractions';
type LegacyEntry<T> = {
  version: 1;
  key: string;
  savedAt: number;
  checksum: string;
  data: T;
};

type ObservationRow = Record<string, unknown>;

const regionAliasIndex = new Map<string, Set<string>>();
const exactRegionIndex = new Map<string, string>();
for (const province of CHINA_REGIONS) {
  for (const canonical of [province.name, ...province.cities]) {
    const normalized = canonical.trim().toLocaleLowerCase();
    exactRegionIndex.set(normalized, canonical);
    const base = normalized.replace(
      /(特别行政区|壮族自治区|回族自治区|维吾尔自治区|自治区|自治州|省|市|地区|盟)$/,
      '',
    );
    for (const alias of [normalized, base]) {
      const matches = regionAliasIndex.get(alias) ?? new Set<string>();
      matches.add(canonical);
      regionAliasIndex.set(alias, matches);
    }
  }
}

function canonicalRegion(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.trim().replace(/\s+/g, '').toLocaleLowerCase();
  const exact = exactRegionIndex.get(normalized);
  if (exact) return exact;
  const matches = regionAliasIndex.get(normalized);
  return matches?.size === 1 ? [...matches][0] : value.trim();
}

function containsChinese(value: string): boolean {
  return /[\u4e00-\u9fff]/.test(value);
}

function observationDedupeKey(
  row: Pick<
    Prisma.StructuredDataObservationCreateManyInput,
    | 'indicatorEnglish'
    | 'region'
    | 'startTime'
    | 'endTime'
    | 'timeIndicatorType'
    | 'unit'
    | 'sourceOrganization'
    | 'sourceProject'
  >,
  recordId: string,
  rowIndex: number,
): string {
  const fields =
    row.indicatorEnglish && row.region
      ? [
          row.indicatorEnglish.toLowerCase(),
          row.region.toLowerCase(),
          row.startTime?.toString() ?? '',
          row.endTime?.toString() ?? '',
          row.timeIndicatorType?.toLowerCase() ?? '',
          row.unit?.toLowerCase() ?? '',
          row.sourceOrganization?.toLowerCase() ?? '',
          row.sourceProject?.toLowerCase() ?? '',
        ]
      : ['row', recordId, String(rowIndex)];
  return createHash('md5').update(fields.join('\u001f')).digest('hex');
}

const indicatorChineseFallback: Record<string, string> = {
  gdp_current_usd: '国内生产总值(现价美元)',
};

function isObservation(row: ObservationRow): boolean {
  return [
    'indicatorEnglish',
    'indicatorChinese',
    'indicatorNameZh',
    '指标（英文）',
    '指标（中文）',
    '数据指标来源机构',
    '数据指标来源项目',
    'indicatorCode',
    'indicator',
    'dataValue',
    'value',
    'region',
    'country',
    'entity',
    'year',
    'Year',
    '国别地区',
    '起始时间',
    '截至时间',
    '数据来源网址',
    '数据值',
  ].some((key) => row[key] != null);
}

function observationRows(data: unknown): ObservationRow[] {
  if (Array.isArray(data)) {
    return data.filter(
      (row): row is ObservationRow =>
        row !== null &&
        typeof row === 'object' &&
        !Array.isArray(row) &&
        isObservation(row as ObservationRow),
    );
  }
  if (!data || typeof data !== 'object') return [];
  const object = data as ObservationRow;
  for (const key of [
    'rows',
    'items',
    'observations',
    'structuredData',
    'data',
  ]) {
    if (Array.isArray(object[key])) return observationRows(object[key]);
  }
  return isObservation(object) ? [object] : [];
}

function firstValue(row: ObservationRow, keys: string[]): unknown {
  return keys
    .map((key) => row[key])
    .find((value) => value != null && value !== '');
}

function stringValue(row: ObservationRow, keys: string[]): string | undefined {
  const value = firstValue(row, keys);
  return ['string', 'number', 'boolean'].includes(typeof value)
    ? String(value)
    : undefined;
}

function integerValue(row: ObservationRow, keys: string[]): number | undefined {
  const value = firstValue(row, keys);
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const numeric = Number(value);
  return Number.isInteger(numeric) ? numeric : undefined;
}

function dateValue(row: ObservationRow, keys: string[]): Date | undefined {
  const value = firstValue(row, keys);
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function booleanValue(
  row: ObservationRow,
  keys: string[],
): boolean | undefined {
  const value = firstValue(row, keys);
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '是') return true;
  if (value === 'false' || value === '否') return false;
  return undefined;
}

function toObservationInput(
  row: ObservationRow,
  recordId: string,
  rowIndex: number,
  namespace: Namespace,
  indicatorNames: Map<string, string>,
  defaultIsPublic?: boolean,
): Prisma.StructuredDataObservationCreateManyInput {
  const year = ['year', 'Year', '年份'];
  const dataValue = firstValue(row, ['dataValue', 'value', '数据值']);
  const indicatorCodes = [
    'catalogIndicatorCode',
    'indicatorCode',
    'code',
    'indicatorEnglish',
    '指标（英文）',
  ]
    .map((key) => stringValue(row, [key]))
    .filter((value): value is string => !!value);
  const indicatorCode = indicatorCodes[0];
  const region = stringValue(row, [
    'region',
    'country',
    'entity',
    '国别地区',
    '地区',
    '国家',
  ]);
  const rowIndicatorName = stringValue(row, [
    'indicatorEnglish',
    '指标（英文）',
    'indicator',
    'indicatorName',
  ]);
  const explicitChineseName =
    stringValue(row, ['indicatorChinese', 'indicatorNameZh', '指标（中文）']) ??
    [rowIndicatorName, indicatorCode]
      .filter((value): value is string => !!value && containsChinese(value))
      .find((value) => !!value);
  const indicatorChinese =
    explicitChineseName ??
    indicatorCodes
      .map((code) => indicatorNames.get(code) ?? indicatorChineseFallback[code])
      .find((name) => !!name);
  const annotations = firstValue(row, [
    'annotations',
    '其它数据标注',
    'otherMetadata',
    'metadata',
  ]);
  const input: Omit<
    Prisma.StructuredDataObservationCreateManyInput,
    'dedupeKey'
  > = {
    recordId,
    rowIndex,
    namespace,
    indicatorEnglish:
      stringValue(row, ['indicatorEnglish']) ??
      stringValue(row, ['指标（英文）']) ??
      indicatorCode ??
      (rowIndicatorName && !containsChinese(rowIndicatorName)
        ? rowIndicatorName
        : undefined),
    indicatorChinese,
    sourceOrganization: stringValue(row, [
      'sourceOrganization',
      'dataSourceOrganization',
      '数据指标来源机构',
      'organization',
      'source',
    ]),
    sourceProject: stringValue(row, [
      'sourceProject',
      '数据指标来源项目',
      'project',
      'revision',
    ]),
    region: canonicalRegion(region),
    regionType: stringValue(row, [
      'regionType',
      '国别地区指标类型',
      'areaType',
    ]),
    parentRegion: stringValue(row, ['parentRegion', '上级地区', 'parentArea']),
    startTime: integerValue(row, [
      'startTime',
      'startYear',
      '起始时间',
      ...year,
    ]),
    endTime: integerValue(row, ['endTime', 'endYear', '截至时间', ...year]),
    timeIndicatorType: stringValue(row, [
      'timeIndicatorType',
      '时间指标类型',
      'timeType',
      'estimateType',
    ]),
    ...(dataValue !== undefined
      ? { dataValue: dataValue as Prisma.InputJsonValue }
      : {}),
    unit: stringValue(row, ['unit', '单位', '数据单位']),
    sourceUrl: stringValue(row, ['sourceUrl', '数据来源网址', 'url']),
    publishedAt: stringValue(row, [
      'publishedAt',
      '数据发布时间',
      'sourcePublishedAt',
      'publicationDate',
    ]),
    indicatorExplanation: stringValue(row, [
      'indicatorExplanation',
      '数据指标解释',
      'description',
    ]),
    inputBy:
      stringValue(row, ['inputBy', '数据输入者', 'createdBy']) ?? 'system',
    inputAt:
      dateValue(row, ['inputAt', '数据输入时间', 'createdAt']) ?? new Date(),
    isPublic:
      booleanValue(row, ['isPublic', '是否公共数据', 'shared']) ??
      defaultIsPublic,
    dataOwner: stringValue(row, ['dataOwner', '数据所有人', 'owner']),
    lastModifiedBy:
      stringValue(row, ['lastModifiedBy', '数据最后修改人', 'updatedBy']) ??
      'system',
    lastModifiedAt:
      dateValue(row, ['lastModifiedAt', '数据最后修改时间', 'updatedAt']) ??
      new Date(),
    ...(annotations !== undefined
      ? { annotations: annotations as Prisma.InputJsonValue }
      : {}),
    rawData: row as Prisma.InputJsonValue,
  };
  return {
    ...input,
    dedupeKey: observationDedupeKey(input, recordId, rowIndex),
  };
}

/** Persistent structured data store with a one-time legacy disk import path. */
export class StructuredDataStore {
  private static readonly pending = new Map<string, Promise<unknown>>();
  private static readonly databaseScopes = new WeakMap<object, number>();
  private static nextDatabaseScope = 1;

  constructor(
    private readonly legacyDirectory = resolve(
      process.env.STRUCTURED_DATA_CACHE_DIR || 'storage/structured-data',
    ),
    private readonly enabled = process.env.STRUCTURED_DATA_CACHE_ENABLED !==
      'false' && process.env.NODE_ENV !== 'test',
    private readonly warn: (message: string) => void = () => {},
    private readonly prisma?: PrismaService,
  ) {}

  fingerprint(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
  }

  private legacyPath(namespace: Namespace, key: string) {
    return join(
      this.legacyDirectory,
      namespace,
      `${this.fingerprint(key)}.json`,
    );
  }

  async read<T>(namespace: Namespace, key: string): Promise<T | undefined> {
    if (!this.enabled) return undefined;
    const fingerprint = this.fingerprint(key);
    if (this.prisma) {
      try {
        const record = await this.prisma.structuredDataRecord.findUnique({
          where: { namespace_fingerprint: { namespace, fingerprint } },
          select: { checksum: true, data: true },
        });
        if (record && record.checksum === this.fingerprint(record.data)) {
          return record.data as T;
        }
      } catch {
        this.warn(
          'Structured data database read failed; checking legacy storage',
        );
      }
    }

    const legacy = await this.readLegacy<T>(namespace, key);
    if (legacy !== undefined && this.prisma) {
      await this.writeDatabase(namespace, fingerprint, legacy);
    }
    return legacy;
  }

  async write<T>(namespace: Namespace, key: string, data: T): Promise<void> {
    if (!this.enabled) return;
    const fingerprint = this.fingerprint(key);
    if (this.prisma) {
      const saved = await this.writeDatabase(namespace, fingerprint, data);
      if (saved) return;
    }
    await this.writeLegacy(namespace, key, data);
  }

  async getOrLoad<T>(
    namespace: Namespace,
    key: string,
    load: () => Promise<T>,
    isValid: (data: T) => boolean,
  ): Promise<T> {
    if (!this.enabled) return load();
    const pendingKey = `${this.pendingScope()}/${namespace}/${this.fingerprint(key)}`;
    const pending = StructuredDataStore.pending.get(pendingKey);
    if (pending) return pending as Promise<T>;

    const request = (async () => {
      const stored = await this.read<T>(namespace, key);
      if (stored !== undefined && isValid(stored)) return stored;
      const data = await load();
      if (isValid(data)) await this.write(namespace, key, data);
      return data;
    })();

    StructuredDataStore.pending.set(pendingKey, request);
    try {
      return await request;
    } finally {
      StructuredDataStore.pending.delete(pendingKey);
    }
  }

  private pendingScope() {
    if (!this.prisma) return this.legacyDirectory;
    let scope = StructuredDataStore.databaseScopes.get(this.prisma);
    if (!scope) {
      scope = StructuredDataStore.nextDatabaseScope++;
      StructuredDataStore.databaseScopes.set(this.prisma, scope);
    }
    return `database-${scope}`;
  }

  private async readLegacy<T>(
    namespace: Namespace,
    key: string,
  ): Promise<T | undefined> {
    try {
      const entry = JSON.parse(
        await readFile(this.legacyPath(namespace, key), 'utf8'),
      ) as LegacyEntry<T>;
      if (
        entry.version !== 1 ||
        entry.key !== this.fingerprint(key) ||
        !Number.isFinite(entry.savedAt) ||
        entry.checksum !== this.fingerprint(entry.data)
      ) {
        return undefined;
      }
      return entry.data;
    } catch {
      return undefined;
    }
  }

  private async writeDatabase<T>(
    namespace: Namespace,
    fingerprint: string,
    data: T,
  ): Promise<boolean> {
    if (!this.prisma) return false;
    try {
      await this.prisma.$transaction(async (transaction) => {
        const record = await transaction.structuredDataRecord.upsert({
          where: { namespace_fingerprint: { namespace, fingerprint } },
          create: {
            namespace,
            fingerprint,
            checksum: this.fingerprint(data),
            data: data as Prisma.InputJsonValue,
          },
          update: {
            checksum: this.fingerprint(data),
            data: data as Prisma.InputJsonValue,
          },
          select: { id: true },
        });
        await transaction.structuredDataObservation.deleteMany({
          where: { recordId: record.id },
        });
        const rows = observationRows(data);
        const root =
          data && typeof data === 'object' && !Array.isArray(data)
            ? (data as Record<string, unknown>)
            : {};
        const metadata =
          root.metadata &&
          typeof root.metadata === 'object' &&
          !Array.isArray(root.metadata)
            ? (root.metadata as Record<string, unknown>)
            : {};
        const defaultIsPublic =
          typeof root.isPublic === 'boolean'
            ? root.isPublic
            : typeof metadata.isPublic === 'boolean'
              ? metadata.isPublic
              : namespace === 'remote' ||
                  root.origin === 'exa' ||
                  metadata.knowledgeScope === 'platform_public' ||
                  metadata.provider === 'official-api' ||
                  metadata.provider === 'world-bank-api'
                ? true
                : undefined;
        const indicatorCodes = [
          ...new Set(
            rows.flatMap((row) =>
              [
                'catalogIndicatorCode',
                'indicatorCode',
                'code',
                'indicatorEnglish',
              ]
                .map((key) => stringValue(row, [key]))
                .filter((code): code is string => !!code),
            ),
          ),
        ];
        const indicators = indicatorCodes.length
          ? await transaction.indicator.findMany({
              where: { code: { in: indicatorCodes }, deletedAt: null },
              select: { code: true, name: true },
            })
          : [];
        const indicatorNames = new Map(
          indicators.map((indicator) => [indicator.code, indicator.name]),
        );
        const distinctRows = new Map<
          string,
          {
            row: Prisma.StructuredDataObservationCreateManyInput;
            canonicalRegion: boolean;
          }
        >();
        rows.forEach((row, index) => {
          const normalized = toObservationInput(
            row,
            record.id,
            index,
            namespace,
            indicatorNames,
            defaultIsPublic,
          );
          const trustedOwner =
            stringValue(root, ['dataOwner']) ??
            stringValue(metadata, ['dataOwner']);
          if (trustedOwner) {
            normalized.dataOwner = trustedOwner;
            normalized.isPublic = defaultIsPublic ?? false;
          }
          const regionInput = stringValue(row, [
            'region',
            'country',
            'entity',
            '地区',
            '国家',
          ]);
          const isCanonicalRegion =
            !!regionInput && regionInput.trim() === normalized.region;
          const dedupeKey = observationDedupeKey(normalized, record.id, index);
          const current = distinctRows.get(dedupeKey);
          if (!current || (isCanonicalRegion && !current.canonicalRegion)) {
            distinctRows.set(dedupeKey, {
              row: normalized,
              canonicalRegion: isCanonicalRegion,
            });
          }
        });
        const normalizedRows = [...distinctRows.values()].map(
          (item) => item.row,
        );
        for (let offset = 0; offset < normalizedRows.length; offset += 500) {
          await transaction.structuredDataObservation.createMany({
            data: normalizedRows.slice(offset, offset + 500),
            skipDuplicates: true,
          });
        }
      });
      return true;
    } catch {
      this.warn('Structured data database write failed; using legacy storage');
      return false;
    }
  }

  private async writeLegacy<T>(
    namespace: Namespace,
    key: string,
    data: T,
  ): Promise<void> {
    const path = this.legacyPath(namespace, key);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await mkdir(join(this.legacyDirectory, namespace), { recursive: true });
      const entry: LegacyEntry<T> = {
        version: 1,
        key: this.fingerprint(key),
        savedAt: Date.now(),
        checksum: this.fingerprint(data),
        data,
      };
      await writeFile(temporary, JSON.stringify(entry), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await rename(temporary, path);
    } catch {
      this.warn(
        'Structured data legacy write failed; continuing with the result',
      );
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
}
