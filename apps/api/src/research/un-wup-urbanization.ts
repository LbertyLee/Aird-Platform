import ExcelJS from 'exceljs';
import type { ResearchQueryPlan } from '../modules/search/research-query-plan';
import type { CreateSourceInput } from './research.types';
import type { DataDiscoveryContext } from './data-discovery-intent';
import {
  countryCode,
  inferQueryCountries,
} from '../common/utils/query-countries';

export const UN_WUP_URBANIZATION_URL =
  'https://population.un.org/wup/assets/Download/Countries%20and%20Aggregates/WUP2025-F02-Degree-of-Urbanization_percPop_by_category.xlsx';
export const UN_WUP_URBANIZATION_FORMAT = 'un-wup-2025-f02';
const metricName = '城市化程度';
const metricCode = 'un_wup_degree_of_urbanization';
const metricAliases = [
  'Degree of Urbanization',
  'Urban population share by degree of urbanization',
  '城镇化率',
  '城市化率',
  '城市人口占比',
  'Urbanization Rate',
  'Urban Population Share',
];
export const UN_WUP_URBANIZATION_CATEGORIES = [
  'Rural',
  'Towns',
  'Cities',
  'Cities and Towns',
];

export function isUnWupUrbanizationQuery(query: string): boolean {
  return (
    /联合国|\bUN\b|United Nations|population\.un\.org|World Urbanization Prospects|\bWUP\b/i.test(
      query,
    ) &&
    /城市化程度|degree of urbani[sz]ation/i.test(query) &&
    !/national definitions?|国家定义|各国定义/i.test(query)
  );
}

/** Treat translated labels as one measure while retaining the published categories. */
export function scopeUnWupUrbanizationPlan(
  plan: ResearchQueryPlan,
): ResearchQueryPlan {
  if (!isUnWupUrbanizationQuery(plan.originalQuery)) return plan;
  const aliases = new Set(
    [metricName, ...metricAliases].map((value) => value.toLowerCase()),
  );
  const normalize = (values: string[]) => [
    ...new Set(
      values.map((value) =>
        aliases.has(value.trim().toLowerCase()) ? metricName : value,
      ),
    ),
  ];
  return {
    ...plan,
    metrics: normalize(plan.metrics.length ? plan.metrics : [metricName]),
    requestedMetrics: normalize(
      plan.requestedMetrics?.length
        ? plan.requestedMetrics
        : plan.metrics.length
          ? plan.metrics
          : [metricName],
    ),
    metricIdentities: [
      ...(plan.metricIdentities ?? []).filter(
        ({ name }) => !aliases.has(name.toLowerCase()),
      ),
      { code: metricCode, name: metricName, aliases: metricAliases },
    ],
  };
}

/** Read published percentages directly from the official, versioned F02 workbook. */
export async function parseUnWupUrbanization(
  buffer: Buffer,
  sourceUrl: string,
  query: string,
  context: DataDiscoveryContext = {},
): Promise<CreateSourceInput | undefined> {
  if (sourceUrl !== UN_WUP_URBANIZATION_URL || !isUnWupUrbanizationQuery(query))
    return undefined;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const info = workbook.getWorksheet('info');
  const description = info?.getCell('D10').text ?? '';
  if (
    !/Percentage of Population by Degree of Urbanization.*\(per cent\)/i.test(
      description,
    ) ||
    info?.getCell('D12').text !== 'POP/DB/WUP/Rev.2025/F02'
  )
    return undefined;
  const countries = new Set(
    [
      ...inferQueryCountries(query),
      ...(context.entityCodes ?? []).map(({ code }) => code),
    ].map((value) => countryCode(value) ?? value),
  );
  const periods = new Set(context.periods ?? []);
  const range =
    /((?:19|20|21)\d{2})\s*(?:年\s*)?[-–—~至到]\s*((?:19|20|21)\d{2})/.exec(
      query,
    );
  const rows: Record<string, unknown>[] = [];
  for (const category of UN_WUP_URBANIZATION_CATEGORIES) {
    const sheet = workbook.getWorksheet(category);
    if (!sheet) return undefined;
    let header: ExcelJS.Row | undefined;
    sheet.eachRow((row) => {
      if (!header && (row.values as unknown[]).includes('ISO3_Code'))
        header = row;
    });
    if (!header) return undefined;
    const columns = header.values as unknown[];
    const isoColumn = columns.indexOf('ISO3_Code');
    const locationColumn = columns.indexOf('Location');
    if (isoColumn < 1 || locationColumn < 1) return undefined;
    const years = columns.flatMap((value, column) => {
      const year = String(value ?? '').trim();
      if (
        !/^(19|20|21)\d{2}$/.test(year) ||
        (periods.size && !periods.has(year)) ||
        (!periods.size &&
          range &&
          (Number(year) < Number(range[1]) || Number(year) > Number(range[2])))
      )
        return [];
      return [{ year: Number(year), column }];
    });
    sheet.eachRow((row) => {
      if (row.number <= header!.number) return;
      const iso = row.getCell(isoColumn).text.trim();
      if (!/^[A-Z]{3}$/.test(iso) || (countries.size && !countries.has(iso)))
        return;
      for (const { year, column } of years) {
        const cell = row.getCell(column);
        // F02 publishes numeric percentage cells. Formula caches and footnotes
        // require explicit handling before they can be treated as observations.
        if (
          typeof cell.value !== 'number' ||
          !Number.isFinite(cell.value) ||
          cell.value < 0 ||
          cell.value > 100
        )
          continue;
        rows.push({
          entity: row.getCell(locationColumn).text.trim(),
          entityCode: iso,
          indicator: metricName,
          indicatorCode: metricCode,
          year,
          value: cell.value,
          unit: '%',
          frequency: 'annual',
          category,
          sourceUrl,
          extractionMethod: 'official_table',
          citation: {
            sheet: category,
            category,
            valueRef: `'${category}'!${cell.address}`,
            entityRef: `'${category}'!${row.getCell(locationColumn).address}`,
            periodRef: `'${category}'!${header!.getCell(column).address}`,
            rawValue: cell.value,
          },
        });
      }
    });
  }
  if (!rows.length) return undefined;
  return {
    title: '联合国 WUP 2025 城市化程度（按城乡类别的人口占比）',
    origin: 'exa',
    storageType: 'structured',
    sourceUrl,
    mimeType:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    structuredData: rows,
    recordCount: rows.length,
    textContent: JSON.stringify(rows),
    searchText: `World Urbanization Prospects 2025 Degree of Urbanization ${query}`,
    metadata: {
      provider: 'site-navigation',
      format: UN_WUP_URBANIZATION_FORMAT,
      sourceSheets: UN_WUP_URBANIZATION_CATEGORIES,
      contentMode: 'structured',
      downloadVerified: true,
      downloadBytes: buffer.length,
      definition:
        'WUP 2025 Degree of Urbanization，各类别占总人口的百分比。Cities and Towns 为合计类别。',
    },
  };
}
