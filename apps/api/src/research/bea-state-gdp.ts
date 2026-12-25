import JSZip from 'jszip';
import { parse } from 'csv-parse/sync';
import type { ResearchFilters } from '@agent/contracts';
import type { ResearchQueryPlan } from '../modules/search/research-query-plan';
import type { CreateSourceInput } from './research.types';
import { countryCode } from '../common/utils/query-countries';
import { Readable } from 'node:stream';

export const BEA_STATE_GDP_URL = 'https://apps.bea.gov/regional/zip/SAGDP.zip';
export const BEA_STATE_GDP_GROWTH = 'GDP实际增速';
export const US_STATE_NAMES = [
  'Alabama',
  'Alaska',
  'Arizona',
  'Arkansas',
  'California',
  'Colorado',
  'Connecticut',
  'Delaware',
  'Florida',
  'Georgia',
  'Hawaii',
  'Idaho',
  'Illinois',
  'Indiana',
  'Iowa',
  'Kansas',
  'Kentucky',
  'Louisiana',
  'Maine',
  'Maryland',
  'Massachusetts',
  'Michigan',
  'Minnesota',
  'Mississippi',
  'Missouri',
  'Montana',
  'Nebraska',
  'Nevada',
  'New Hampshire',
  'New Jersey',
  'New Mexico',
  'New York',
  'North Carolina',
  'North Dakota',
  'Ohio',
  'Oklahoma',
  'Oregon',
  'Pennsylvania',
  'Rhode Island',
  'South Carolina',
  'South Dakota',
  'Tennessee',
  'Texas',
  'Utah',
  'Vermont',
  'Virginia',
  'Washington',
  'West Virginia',
  'Wisconsin',
  'Wyoming',
];

export function isBeaStateGdpGrowthQuery(query: string): boolean {
  const text = query.normalize('NFKC');
  return (
    /美国|\b(?:US|USA|United States|BEA)\b|bea\.gov/i.test(text) &&
    /各个?州|各州|每个州|所有州|全部州|\b(?:all|each|individual)\s+(?:US\s+)?states?\b|\b(?:US states|by state|state.by.state)\b/i.test(
      text,
    ) &&
    /GDP|国内生产总值/i.test(text) &&
    /增长|增速|增长率|growth|percent change/i.test(text) &&
    !/季度|每季|月度|每月|名义|人均|quarter|monthly|nominal|per capita/i.test(
      text,
    )
  );
}

/** Expand the documented state scope before extraction and coverage checks. */
export function scopeBeaStateGdpGrowthPlan(
  plan: ResearchQueryPlan,
  filters: Partial<ResearchFilters>,
): ResearchQueryPlan {
  if (
    !isBeaStateGdpGrowthQuery(plan.originalQuery) ||
    filters.regions?.length ||
    filters.entities?.length ||
    filters.indicators?.length ||
    filters.countries?.some((country) => countryCode(country) !== 'USA')
  )
    return plan;
  return {
    ...plan,
    entities: [...US_STATE_NAMES],
    regions: [...US_STATE_NAMES],
    metrics: [BEA_STATE_GDP_GROWTH],
    requestedMetrics: [BEA_STATE_GDP_GROWTH],
    metricIdentities: [
      { code: 'bea_sagdp11_growth', name: BEA_STATE_GDP_GROWTH },
    ],
    entityGroups: [
      {
        name: '美国50个州',
        basis: 'BEA SAGDP11 各州全行业实际 GDP 年度变化百分比',
        members: [...US_STATE_NAMES],
        sourceUrl: 'https://www.bea.gov/data/gdp/gdp-state',
      },
    ],
    dimensions: [],
  };
}

/** Copy published all-industry growth cells from the official SAGDP11 table. */
export async function parseBeaStateGdpGrowth(
  buffer: Buffer,
  sourceUrl: string,
): Promise<CreateSourceInput | undefined> {
  if (sourceUrl !== BEA_STATE_GDP_URL) return undefined;
  const archive = await JSZip.loadAsync(buffer);
  const names = Object.keys(archive.files).filter((name) =>
    /^SAGDP11__ALL_AREAS_\d{4}_\d{4}\.csv$/i.test(name),
  );
  // Multiple editions must be resolved explicitly to avoid duplicate revisions.
  if (names.length !== 1) return undefined;
  const entry = archive.file(names[0]);
  if (!entry) return undefined;
  const csv = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const stream = entry.nodeStream() as Readable;
    stream.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 24_000_000) {
        stream.destroy(new Error('BEA CSV expansion limit exceeded'));
      } else chunks.push(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
  const records: Record<string, string>[] = parse(csv, {
    columns: true,
    bom: true,
    trim: true,
    skip_empty_lines: true,
    relax_column_count: true,
    to: 10_000,
  });
  const states = new Set(US_STATE_NAMES);
  const rows: Record<string, unknown>[] = [];
  for (const [index, record] of records.entries()) {
    if (
      !states.has(record.GeoName) ||
      !/^\d{2}000$/.test(record.GeoFIPS) ||
      record.TableName !== 'SAGDP11' ||
      record.LineCode !== '1' ||
      !/^Percent change$/i.test(record.Unit) ||
      !/^All industry total\b/i.test(record.Description?.trim() ?? '')
    )
      continue;
    for (const [year, rawValue] of Object.entries(record)) {
      if (
        !/^(?:19|20|21)\d{2}$/.test(year) ||
        !/^[+-]?\d+(?:\.\d+)?$/.test(rawValue)
      )
        continue;
      rows.push({
        entity: record.GeoName,
        entityCode: record.GeoFIPS,
        indicator: BEA_STATE_GDP_GROWTH,
        indicatorCode: 'bea_sagdp11_growth',
        year: Number(year),
        value: Number(rawValue),
        unit: '%',
        frequency: 'annual',
        sourceUrl,
        sourceArchiveEntry: names[0],
        sourceValue: rawValue,
        originalUnit: record.Unit,
        citation: {
          sourceUrl,
          archiveEntry: names[0],
          row: index + 2,
          column: year,
          rawValue,
          lineCode: record.LineCode,
          description: record.Description,
        },
      });
    }
  }
  if (!rows.length) return undefined;
  const textContent = JSON.stringify(rows);
  return {
    title: 'BEA 各州实际 GDP 年度增长率（SAGDP11，全行业）',
    origin: 'exa',
    storageType: 'structured',
    sourceUrl,
    mimeType: 'application/json',
    structuredData: rows,
    recordCount: rows.length,
    textContent,
    searchText: textContent,
    metadata: {
      provider: 'site-navigation',
      format: 'bea-sagdp11',
      contentMode: 'structured',
      downloadVerified: true,
      downloadBytes: buffer.length,
      archiveEntry: names[0],
    },
  };
}
