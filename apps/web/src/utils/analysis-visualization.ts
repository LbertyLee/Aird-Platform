import type {
  AnalysisPresentation,
  AnalysisVisualDataset,
  ResearchSource,
} from '@agent/contracts';
import { formatResearchNumber } from '@agent/contracts';
import worldCountryNames from '../assets/world-country-names.json';

type WorldCountryProperties = {
  name: string;
  iso_a2: string;
  iso_a3: string;
  name_en: string;
  name_zh: string;
  name_zh_tw: string;
  name_alt: string;
  admin: string;
};

const worldCountryEntries =
  worldCountryNames as unknown as WorldCountryProperties[];

const normalizeCountryName = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff]/g, '');

const worldCountryByAlias = new Map<string, WorldCountryProperties>();
const worldCountryByCode = new Map<string, WorldCountryProperties>();
for (const country of worldCountryEntries) {
  worldCountryByCode.set(country.iso_a3, country);
  const aliases = [
    country.name,
    country.iso_a2,
    country.iso_a3,
    country.name_en,
    country.name_zh,
    country.name_zh_tw,
    country.admin,
    ...(country.name_alt ?? '').split(/[;,|/]/),
  ];
  aliases.forEach((alias) => {
    const normalized = normalizeCountryName(alias);
    if (normalized) worldCountryByAlias.set(normalized, country);
  });
}

const commonCountryAliases = [
  ['CHN', '中国', 'China'],
  ['TWN', '中国台湾', '台湾', '台灣'],
  ['USA', '美国', 'United States', 'USA', 'US', '美利坚'],
  ['FRA', '法国', 'France'],
  ['GBR', '英国', 'United Kingdom', 'UK'],
  ['RUS', '俄罗斯', 'Russian Federation', 'Russia'],
  ['JPN', '日本', 'Japan'],
  ['DEU', '德国', 'Germany'],
  ['IND', '印度', 'India'],
  ['IDN', '印度尼西亚', 'Indonesia'],
  ['KOR', '韩国', 'South Korea', 'Korea'],
  ['CAN', '加拿大', 'Canada'],
  ['AUS', '澳大利亚', 'Australia'],
  ['BRA', '巴西', 'Brazil'],
  ['MEX', '墨西哥', 'Mexico'],
  ['ZAF', '南非', 'South Africa'],
  ['ITA', '意大利', 'Italy'],
  ['ESP', '西班牙', 'Spain'],
  ['SGP', '新加坡', 'Singapore'],
  ['SAU', '沙特阿拉伯', 'Saudi Arabia'],
  ['TUR', '土耳其', 'Türkiye', 'Turkey'],
  ['VNM', '越南', 'Vietnam'],
  ['THA', '泰国', 'Thailand'],
  ['NLD', '荷兰', 'Netherlands'],
  ['CHE', '瑞士', 'Switzerland'],
  ['SWE', '瑞典', 'Sweden'],
  ['NOR', '挪威', 'Norway'],
  ['DNK', '丹麦', 'Denmark'],
  ['AUT', '奥地利', 'Austria'],
  ['BEL', '比利时', 'Belgium'],
  ['POL', '波兰', 'Poland'],
  ['NZL', '新西兰', 'New Zealand'],
  ['PHL', '菲律宾', 'Philippines'],
  ['MYS', '马来西亚', 'Malaysia'],
  ['PAK', '巴基斯坦', 'Pakistan'],
  ['BGD', '孟加拉国', 'Bangladesh'],
  ['EGY', '埃及', 'Egypt'],
  ['NGA', '尼日利亚', 'Nigeria'],
  ['ARG', '阿根廷', 'Argentina'],
  ['CHL', '智利', 'Chile'],
  ['COL', '哥伦比亚', 'Colombia'],
  ['IRN', '伊朗', 'Iran'],
  ['ISR', '以色列', 'Israel'],
  ['ARE', '阿联酋', 'United Arab Emirates', 'UAE'],
] as const;
for (const [code, ...aliases] of commonCountryAliases) {
  const country = worldCountryByCode.get(code);
  if (!country) continue;
  aliases.forEach((alias) =>
    worldCountryByAlias.set(normalizeCountryName(alias), country),
  );
}

export function mapCountryCode(entity: string): string | undefined {
  return worldCountryByAlias.get(normalizeCountryName(entity))?.iso_a3;
}

export function mapCountryDisplayName(code: string): string {
  const chineseRegions: Record<string, string> = {
    TWN: '中国台湾',
    HKG: '中国香港',
    MAC: '中国澳门',
  };
  if (chineseRegions[code]) return chineseRegions[code];
  const country = worldCountryByCode.get(code);
  return country?.name_zh || country?.name_en || code;
}

/** Use localized country labels for raw country names returned by data sources. */
export function displayEntityName(entity: string): string {
  const code = mapCountryCode(entity);
  return code ? mapCountryDisplayName(code) : entity;
}

export function unmappedMapEntities(entities: string[]): string[] {
  return entities.filter((entity) => !mapCountryCode(entity));
}

export const visualPalette = [
  '#2563eb',
  '#0891b2',
  '#4f46e5',
  '#0f766e',
  '#7c3aed',
  '#0284c7',
  '#64748b',
  '#14b8a6',
];
export const visualViews = [
  { value: 'table', label: '表格' },
  { value: 'map', label: '地图' },
  { value: 'line', label: '线路' },
] as const;
export const formatVisualValue = (value: number | null | undefined) =>
  value == null ? '—' : formatResearchNumber(value);

export function defaultPresentation(
  dataset: AnalysisVisualDataset,
): AnalysisPresentation {
  const currentYear = new Date().getFullYear();
  const currentPeriod =
    dataset.periods
      .filter((period) => {
        const year = Number(period.match(/\d{4}/)?.[0]);
        return Number.isFinite(year) && year <= currentYear;
      })
      .at(-1) ??
    dataset.periods[0] ??
    '';
  return {
    datasetId: dataset.id,
    entities: [...dataset.entities],
    startPeriod: dataset.periods[0] ?? '',
    endPeriod: dataset.periods.at(-1) ?? '',
    currentPeriod,
    view: 'line',
    reportViews: ['line'],
  };
}

export function selectVisualData(
  dataset: AnalysisVisualDataset,
  presentation: AnalysisPresentation,
) {
  const periods =
    presentation.periods ??
    dataset.periods.slice(
      dataset.periods.indexOf(presentation.startPeriod),
      dataset.periods.indexOf(presentation.endPeriod) + 1,
    );
  const points = dataset.points.filter(
    (point) =>
      presentation.entities.includes(point.entity) &&
      periods.includes(point.period),
  );
  const usablePoints = points.map((point) =>
    point.conflict ? { ...point, value: null } : point,
  );
  const rows = presentation.entities
    .map((entity) => ({
      entity,
      values: periods.map(
        (period) =>
          usablePoints.find(
            (point) => point.entity === entity && point.period === period,
          )?.value ?? null,
      ),
      current:
        usablePoints.find(
          (point) =>
            point.entity === entity &&
            point.period === presentation.currentPeriod,
        )?.value ?? null,
    }))
    .sort(
      (a, b) =>
        (b.current ?? -Infinity) - (a.current ?? -Infinity) ||
        a.entity.localeCompare(b.entity, 'zh-CN'),
    );
  return { periods, points: usablePoints, rows };
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const number = Number(value.replace(/,/g, ''));
  return Number.isFinite(number) ? number : null;
}

// Searches without an analysis session can still preview their structured sources.
export function datasetsFromSources(
  sources: ResearchSource[],
): AnalysisVisualDataset[] {
  const datasets = new Map<string, AnalysisVisualDataset>();
  for (const source of sources) {
    const rows = (
      Array.isArray(source.structuredData)
        ? source.structuredData
        : [source.structuredData]
    ).filter(
      (row): row is Record<string, unknown> =>
        Boolean(row) && typeof row === 'object' && !Array.isArray(row),
    );
    const fields = [...new Set(rows.flatMap(Object.keys))];
    const periodField = fields.find((field) =>
      /^(year|date|time|period|month|年份|年度|日期|时间|月份)$/i.test(field),
    );
    const entityField = fields.find((field) =>
      /^(entity|entityName|country|countryName|region|实体|国家|国家\/地区|地区|公司|主体)$/i.test(
        field,
      ),
    );
    const indicatorField = fields.find((field) =>
      /^(indicator|indicatorName|指标)$/i.test(field),
    );
    const unitField = fields.find((field) => /^(unit|单位)$/i.test(field));
    const metrics = fields.filter(
      (field) =>
        field !== periodField &&
        field !== entityField &&
        field !== indicatorField &&
        field !== unitField &&
        !/(^id$|code$|编号$|代码$)/i.test(field) &&
        rows.some((row) => numeric(row[field]) !== null) &&
        rows.every(
          (row) =>
            row[field] == null ||
            row[field] === '' ||
            numeric(row[field]) !== null,
        ),
    );
    for (const metric of metrics)
      for (const row of rows) {
        const name = String(
          indicatorField ? (row[indicatorField] ?? metric) : metric,
        );
        const unit = String(unitField ? (row[unitField] ?? '') : '');
        const id = JSON.stringify([source.id, metric, name, unit]);
        if (!datasets.has(id))
          datasets.set(id, {
            id,
            name: `${source.title} · ${name}`,
            unit,
            definition: '',
            periods: [],
            entities: [],
            points: [],
            sources: [{ id: source.id, title: source.title }],
          });
        const dataset = datasets.get(id)!;
        const entity = String(
          entityField ? (row[entityField] ?? '未标注实体') : source.title,
        );
        const period = String(
          periodField ? (row[periodField] ?? '未标注时间') : '未标注时间',
        );
        const value = numeric(row[metric]);
        const existing = dataset.points.find(
          (point) => point.entity === entity && point.period === period,
        );
        if (existing) {
          if (
            existing.value !== null &&
            value !== null &&
            existing.value !== value
          )
            existing.conflict = true;
          existing.value = existing.conflict ? null : (existing.value ?? value);
        } else
          dataset.points.push({
            entity,
            period,
            value,
            conflict: false,
            sourceIds: [source.id],
          });
      }
  }
  return [...datasets.values()].map((dataset) => ({
    ...dataset,
    periods: [...new Set(dataset.points.map((point) => point.period))].sort(
      (a, b) => a.localeCompare(b, undefined, { numeric: true }),
    ),
    entities: [...new Set(dataset.points.map((point) => point.entity))],
  }));
}

export function buildComparisonOption(
  primary: AnalysisVisualDataset,
  comparison: AnalysisVisualDataset,
  presentation: AnalysisPresentation,
  compact = false,
) {
  const periods = selectVisualData(primary, presentation).periods;
  const datasets = [primary, comparison];
  const series = datasets.flatMap((dataset, axis) => {
    const entitiesWithValues = presentation.entities.filter((entity) =>
      periods.some((period) =>
        dataset.points.some(
          (point) =>
            point.entity === entity &&
            point.period === period &&
            !point.conflict &&
            point.value !== null,
        ),
      ),
    );
    return entitiesWithValues.map((entity, index) => ({
      name: `${entity} · ${dataset.name}（${dataset.unit || '未标注单位'}）`,
      type: 'line',
      yAxisIndex: axis,
      data: periods.map((period) => {
        const point = dataset.points.find(
          (item) => item.entity === entity && item.period === period,
        );
        return point && !point.conflict ? point.value : null;
      }),
      connectNulls: false,
      symbolSize: compact ? 4 : 6,
      lineStyle: { type: axis ? 'dashed' : 'solid' },
      itemStyle: {
        color: visualPalette[(index * 2 + axis) % visualPalette.length],
      },
    }));
  });
  return {
    animation: false,
    color: visualPalette,
    tooltip: {
      trigger: 'axis',
      confine: true,
      valueFormatter: (value: number | null) => formatVisualValue(value),
    },
    legend: { type: 'scroll', bottom: 0 },
    grid: {
      top: 55,
      left: compact ? 10 : 20,
      right: compact ? 10 : 20,
      bottom: 45,
      containLabel: true,
    },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: periods,
      axisLabel: { hideOverlap: true },
    },
    yAxis: datasets.map((dataset, index) => ({
      type: 'value',
      scale: true,
      name: `${dataset.name}（${dataset.unit || '未标注单位'}）`,
      nameLocation: 'end',
      nameGap: 24,
      position: index ? 'right' : 'left',
      splitLine: { show: index === 0, lineStyle: { type: 'dashed' } },
      axisLabel: { formatter: (value: number) => formatVisualValue(value) },
    })),
    series,
  };
}

export function buildVisualOption(
  dataset: AnalysisVisualDataset,
  presentation: AnalysisPresentation,
  compact = false,
) {
  const { periods, rows } = selectVisualData(dataset, presentation);
  const color = (entity: string) =>
    visualPalette[dataset.entities.indexOf(entity) % visualPalette.length];
  if (presentation.view === 'map') {
    const values = rows.flatMap((row) =>
      row.current === null ? [] : [row.current],
    );
    const minimum = values.length ? Math.min(...values) : 0;
    const maximum = values.length ? Math.max(...values) : 0;
    const mapData = rows.flatMap((row) => {
      const countryCode = mapCountryCode(row.entity);
      if (!countryCode) return [];
      return [
        {
          name: countryCode,
          displayName: row.entity,
          value: row.current,
          missing: row.current === null,
          ...(row.current === null
            ? { itemStyle: { areaColor: '#f0f1f3' } }
            : {}),
        },
      ];
    });
    return {
      animation: false,
      backgroundColor: '#fff',
      tooltip: {
        confine: true,
        renderMode: 'richText',
        formatter: (params: {
          name: string;
          data?: { displayName?: string; value?: number | null };
        }) =>
          `${params.data?.displayName || mapCountryDisplayName(params.name)}\n${presentation.currentPeriod}: ${params.data?.value == null ? '暂无数据' : `${formatVisualValue(params.data.value)} ${dataset.unit}`}`,
      },
      visualMap: {
        type: 'continuous',
        show: false,
        min: minimum,
        max: maximum === minimum ? maximum + 1 : maximum,
        orient: 'horizontal',
        left: 'center',
        bottom: compact ? 2 : 6,
        itemWidth: compact ? 110 : 160,
        itemHeight: compact ? 12 : 14,
        calculable: false,
        inRange: {
          color: ['#93c5fd', '#3b82f6', '#2563eb', '#1d4ed8', '#0b1f55'],
        },
        outOfRange: { color: '#eef2f7' },
        text: [formatVisualValue(maximum), formatVisualValue(minimum)],
        textGap: 8,
        textStyle: { color: '#334155', fontSize: compact ? 9 : 11 },
      },
      series: [
        {
          type: 'map',
          map: 'world-countries',
          nameProperty: 'name',
          roam: true,
          zoom: 1.05,
          layoutCenter: ['50%', '46%'],
          layoutSize: compact ? '96%' : '100%',
          data: mapData,
          itemStyle: {
            areaColor: '#eef2f7',
            borderColor: '#fff',
            borderWidth: 0.9,
          },
          emphasis: {
            focus: 'self',
            itemStyle: {
              areaColor: '#f59e0b',
              borderColor: '#fff',
              borderWidth: 1.2,
            },
            label: {
              show: true,
              color: '#152c3d',
              fontSize: 10,
              formatter: (params: { name: string }) =>
                mapCountryDisplayName(params.name),
            },
          },
        },
      ],
    };
  }
  return {
    animation: false,
    tooltip: {
      trigger: 'axis',
      confine: true,
      renderMode: 'richText',
      valueFormatter: (value: number | null) =>
        `${formatVisualValue(value)} ${dataset.unit}`,
    },
    grid: {
      top: 30,
      left: compact ? 8 : 20,
      right: compact ? 70 : 110,
      bottom: 24,
      containLabel: true,
    },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: periods,
      axisLabel: { fontSize: 10, hideOverlap: true },
      axisLine: { lineStyle: { color: '#aaa' } },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      scale: true,
      axisLabel: {
        fontSize: 10,
        formatter: (value: number) => formatVisualValue(value),
      },
      splitLine: { lineStyle: { color: '#dedbd7', type: 'dashed' } },
    },
    series: rows
      .filter((row) => row.values.some((value) => value !== null))
      .map((row, index) => ({
        name: row.entity,
        type: 'line',
        data: row.values,
        connectNulls: false,
        smooth: false,
        symbol: 'circle',
        symbolSize: compact ? 4 : 6,
        lineStyle: { width: 2, color: color(row.entity) },
        itemStyle: { color: color(row.entity) },
        endLabel: {
          show: true,
          formatter: (params: { value: number | null }) =>
            `${row.entity.length > 8 ? `${row.entity.slice(0, 8)}…` : row.entity} ${formatVisualValue(params.value)}`,
          fontSize: compact ? 9 : 11,
          color: '#182938',
        },
        labelLayout: { moveOverlap: 'shiftY' },
        emphasis: { focus: 'series' },
        ...(index === 0
          ? {
              markLine: {
                silent: true,
                symbol: 'none',
                lineStyle: { color: '#a44545', type: 'dashed' },
                label: {
                  formatter: presentation.currentPeriod,
                  fontSize: 10,
                },
                data: [{ xAxis: presentation.currentPeriod }],
              },
            }
          : {}),
      })),
  };
}

export const escapeMarkup = (value: unknown) =>
  String(value).replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        character
      ]!,
  );

export function visualTableSvg(
  dataset: AnalysisVisualDataset,
  presentation: AnalysisPresentation,
) {
  const { rows, periods } = selectVisualData(dataset, presentation);
  const width = Math.max(700, 170 + periods.length * 90);
  const height = 70 + rows.length * 30;
  const cell = (value: unknown, x: number, y: number) =>
    `<text x="${x}" y="${y}" fill="#243b50" font-family="Arial, sans-serif" font-size="12">${escapeMarkup(value)}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="white"/>${cell(dataset.name, 12, 20)}${cell('国家/地区', 12, 50)}${periods.map((period, index) => cell(period, 180 + index * 90, 50)).join('')}${rows.map((row, index) => `${cell(displayEntityName(row.entity), 12, 80 + index * 30)}${row.values.map((value, column) => cell(formatVisualValue(value), 180 + column * 90, 80 + index * 30)).join('')}`).join('')}</svg>`;
}

export function downloadVisualBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name.replace(/[\\/:*?"<>|]/g, '-');
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
