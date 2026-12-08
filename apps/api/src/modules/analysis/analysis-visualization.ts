import { BadRequestException } from '@nestjs/common';
import { pearsonCorrelation } from '../../common/utils/pearson-correlation';
import type {
  AnalysisPresentation,
  AnalysisVisualDataset,
  AnalysisVisualReport,
} from '@agent/contracts';
import { formatResearchNumber } from '@agent/contracts';

export { buildVisualDatasets } from '@agent/contracts';

export function validatePresentation(
  datasets: AnalysisVisualDataset[],
  input: AnalysisPresentation,
): AnalysisVisualDataset {
  const dataset = datasets.find((item) => item.id === input.datasetId);
  if (!dataset) throw new BadRequestException('所选指标不存在。');
  if (
    input.comparisonDatasetIds?.some(
      (id) =>
        id === input.datasetId || !datasets.some((item) => item.id === id),
    )
  )
    throw new BadRequestException('对比指标不存在。');
  if (input.entities.some((entity) => !dataset.entities.includes(entity)))
    throw new BadRequestException('所选国家/地区不存在。');
  const start = dataset.periods.indexOf(input.startPeriod);
  const end = dataset.periods.indexOf(input.endPeriod);
  const current = dataset.periods.indexOf(input.currentPeriod);
  if (start < 0 || end < start || current < start || current > end)
    throw new BadRequestException('时间范围或当前年份无效。');
  if (
    input.periods &&
    (!input.periods.length ||
      input.periods.some((period) => {
        const index = dataset.periods.indexOf(period);
        return index < start || index > end;
      }) ||
      !input.periods.includes(input.currentPeriod))
  )
    throw new BadRequestException('所选时期无效。');
  return dataset;
}

const number = formatResearchNumber;

export function buildVisualReport(
  dataset: AnalysisVisualDataset,
  presentation: AnalysisPresentation,
  warnings: string[] = [],
  comparison?: AnalysisVisualDataset,
  context: {
    query?: string;
    status?: 'ready' | 'partial';
    sources?: Array<{ id: string; title: string; observationCount: number }>;
  } = {},
): AnalysisVisualReport {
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
  const values = points.filter(
    (point): point is typeof point & { value: number } =>
      point.value !== null && !point.conflict,
  );
  if (!values.length)
    throw new BadRequestException(
      '当前筛选没有可分析的数值，请选择国家/地区或调整时间范围。',
    );
  const ranked = values
    .filter((point) => point.period === presentation.currentPeriod)
    .sort(
      (a, b) => b.value - a.value || a.entity.localeCompare(b.entity, 'zh-CN'),
    );
  const query = context.query?.trim();
  const isRanking = /排名|排行|榜单|top\s*\d*|rank(?:ing)?/i.test(query ?? '');
  const isTrend = /趋势|变化|增长|下降|同比|环比|trend|change|growth/i.test(
    query ?? '',
  );
  const currentValues = ranked.map((point) => point.value);
  const currentAverage = currentValues.length
    ? currentValues.reduce((sum, value) => sum + value, 0) /
      currentValues.length
    : 0;
  const currentMin = currentValues.length ? Math.min(...currentValues) : 0;
  const currentMax = currentValues.length ? Math.max(...currentValues) : 0;
  const currentTotal = currentValues.reduce((sum, value) => sum + value, 0);
  const unit = dataset.unit ? ` ${dataset.unit}` : '';
  const changes = presentation.entities.flatMap((entity) => {
    const first = points.find(
      (point) => point.entity === entity && point.period === periods[0],
    );
    const last = points.find(
      (point) =>
        point.entity === entity && point.period === periods[periods.length - 1],
    );
    if (
      first?.value == null ||
      last?.value == null ||
      first.conflict ||
      last.conflict ||
      periods.length < 2
    )
      return [];
    return [
      `${entity}：${periods[0]} 年 ${number(first.value)}${unit}，${periods[periods.length - 1]} 年 ${number(last.value)}${unit}，变化 ${number(last.value - first.value)}${dataset.unit === '%' ? ' 个百分点' : unit}。`,
    ];
  });
  const total = presentation.entities.length * periods.length;
  const conflictCount = points.filter((point) => point.conflict).length;
  const missingCount = Math.max(0, total - values.length - conflictCount);
  const sourceExtractionWarnings = warnings.filter((warning) =>
    /^「.+」/.test(warning),
  );
  const qualityWarnings = warnings.filter(
    (warning) =>
      !/^「.+」/.test(warning) &&
      !warning.startsWith('已按研究问题填充筛选维度：') &&
      !warning.startsWith('开发调试：'),
  );
  const readerQualityNotes = qualityWarnings.map((warning) =>
    warning
      .replace(/(\d+) 条观测的原始单位无法自动换算，已保留原始数值并标记。/, '有 $1 条数据的单位无法统一，原始数值已保留但未纳入统计。')
      .replace(/观测值/g, '数值')
      .replace(/观测/g, '数据记录'),
  );
  const paired = comparison
    ? values.flatMap((point) => {
        const other = comparison.points.find(
          (item) =>
            item.entity === point.entity &&
            item.period === point.period &&
            !item.conflict &&
            item.value !== null,
        );
        return other?.value == null ? [] : [{ x: point.value, y: other.value }];
      })
    : [];
  const correlation = pearsonCorrelation(paired);
  const china = ranked.find((point) =>
    /^(中国|China|China,? PRC|CHN)$/i.test(point.entity),
  );
  const topTwo = ranked.slice(0, 2);
  const topTwoShare =
    currentTotal > 0 && topTwo.length === 2
      ? (topTwo.reduce((sum, point) => sum + point.value, 0) / currentTotal) *
        100
      : undefined;
  const sourceSummaries =
    context.sources ??
    dataset.sources.map((source) => ({
      ...source,
      observationCount: values.filter((point) =>
        point.sourceIds.includes(source.id),
      ).length,
    }));
  const contributingSourceIds = new Set(
    values.flatMap((point) => point.sourceIds),
  );
  const adoptedSources = sourceSummaries.filter((source) =>
    contributingSourceIds.has(source.id),
  );
  const unusedSources = sourceSummaries.filter(
    (source) => !contributingSourceIds.has(source.id),
  );
  const unavailableSourceCount = Math.max(
    unusedSources.length,
    sourceExtractionWarnings.length,
  );
  const candidateSourceCount = Math.max(
    sourceSummaries.length,
    adoptedSources.length + unavailableSourceCount,
  );
  const rankParagraphs = ranked.map((point, index) => {
    const relative =
      china && china.value !== 0
        ? `；相对中国 ${(point.value / china.value).toFixed(2)} 倍`
        : '';
    return `${index + 1}. ${point.entity}：${number(point.value)}${unit}${relative}（${presentation.currentPeriod}）。`;
  });
  const rankingFindings =
    ranked.length >= 2
      ? [
          ...(topTwoShare === undefined
            ? []
            : [
                `头部集中：前两名合计占本次样本总量的 ${topTwoShare.toFixed(1)}%。`,
              ]),
          ...(ranked.length >= 3
            ? [
                `头部差距：第 1 名 ${ranked[0]!.entity} 为 ${number(ranked[0]!.value)}${unit}，第 2 名 ${ranked[1]!.entity} 为 ${number(ranked[1]!.value)}${unit}，相差 ${number(ranked[0]!.value - ranked[1]!.value)}${unit}；第 3 名为 ${ranked[2]!.entity}（${number(ranked[2]!.value)}${unit}）。`,
              ]
            : [
                `首位 ${ranked[0]!.entity} 比 ${ranked[1]!.entity} 高 ${number(ranked[0]!.value - ranked[1]!.value)}${unit}。`,
              ]),
          ...(china &&
          ranked.find((point) =>
            /^(美国|United States|USA)$/i.test(point.entity),
          )
            ? [
                `中美比较：中国 GDP 为 ${number(china.value)}${unit}，美国为其 ${(ranked.find((point) => /^(美国|United States|USA)$/i.test(point.entity))!.value / china.value).toFixed(2)} 倍。`,
              ]
            : []),
          ...ranked
            .slice(1)
            .flatMap((point, index) => {
              const next = ranked[index + 2];
              if (!next || currentMax <= 0) return [];
              const gap = point.value - next.value;
              return gap / currentMax < 0.005
                ? [
                    `第 ${index + 2}—${index + 3} 名差距较小：${point.entity}与${next.entity}仅差 ${number(gap)}${unit}，位次对统计口径较敏感。`,
                  ]
                : [];
            })
            .slice(0, 2),
        ]
      : ranked.length === 1
        ? [
            `本次仅有 ${ranked[0]!.entity} 在 ${presentation.currentPeriod} 年取得可比数值（${number(ranked[0]!.value)}${unit}），不足以形成排名比较。`,
          ]
        : ['当前年份没有可比较的有效数值。'];
  const keyFindings = isRanking
    ? rankingFindings
    : ranked.length >= 2
      ? [
          `${presentation.currentPeriod} 年最高值为 ${number(currentMax)}${unit}，最低值为 ${number(currentMin)}${unit}，两者相差 ${number(currentMax - currentMin)}${dataset.unit === '%' ? ' 个百分点' : unit}。`,
          ...(periods.length >= 2 && changes.length
            ? changes.slice(0, 3)
            : [`当前样本共 ${ranked.length} 个经济体，结论仅反映本次覆盖范围。`]),
        ]
      : rankingFindings;
  const sections: AnalysisVisualReport['sections'] = [
    {
      title: '一句话结论',
      paragraphs: [
        ranked.length
          ? isRanking && ranked.length > 1
            ? `${presentation.currentPeriod} 年${dataset.name}排名中，${ranked[0]!.entity}居首（${number(ranked[0]!.value)}${unit}），共 ${ranked.length} 个经济体有可比数据。`
            : `${presentation.currentPeriod} 年，${ranked[0]!.entity}的${dataset.name}最高（${number(ranked[0]!.value)}${unit}），本次共比较 ${ranked.length} 个经济体。`
          : `${presentation.currentPeriod} 年暂无足够的可比数据回答“${query || dataset.name}”。`,
      ],
    },
    ...(isRanking ? [{ title: '完整排名', paragraphs: rankParagraphs }] : []),
    { title: '关键发现', paragraphs: keyFindings },
    ...(isTrend && periods.length >= 2
      ? [
          {
            title: '趋势与变化',
            paragraphs: changes.length
              ? changes
              : [
                  `所选时期 ${periods[0]}—${periods[periods.length - 1]} 缺少可连续比较的数值，暂不作趋势判断。`,
                ],
          },
        ]
      : []),
    ...(comparison
      ? [
          {
            title: '指标关系分析',
            paragraphs: [
              `对比指标：${dataset.name}（${dataset.unit || '未注明单位'}）与${comparison.name}（${comparison.unit || '未注明单位'}），获得 ${paired.length} 组同一经济体、同一时期的有效配对。`,
              correlation === null
                ? '配对数值不足或没有变化，无法计算相关关系。'
                : `配对数据的皮尔逊相关系数为 ${number(correlation)}；该结果描述线性关联，不代表因果关系。`,
            ],
          },
        ]
      : []),
    {
      title: '数据说明与口径',
      paragraphs: [
        `${dataset.definition || dataset.name}${dataset.unit ? `；单位为${dataset.unit}` : ''}。${isRanking ? '排名' : '比较'}以 ${presentation.currentPeriod} 年取得的有效数值为准，共 ${ranked.length} 个经济体；冲突值不纳入比较。`,
        ...(missingCount || conflictCount
          ? [
              `所选范围有 ${missingCount} 个缺失单元、${conflictCount} 个冲突单元；缺失值未插补，冲突值未参与统计。`,
            ]
          : [`本次排名样本无缺失值或冲突值。`]),
        ...(currentValues.length
          ? [
              `样本均值 ${number(currentAverage)}${unit}为未加权算术平均，仅作参考。`,
            ]
          : []),
      ],
    },
    {
      title: '数据来源与可信度',
      paragraphs: [
        `${adoptedSources.length} 个来源提供了纳入报告的数值，${unavailableSourceCount} 个候选来源未产生可核验数值。${adoptedSources.length === 1 ? '本次结论来自单一来源，缺少独立交叉验证。' : adoptedSources.length > 1 ? '多来源数据按实体和年份合并；冲突单元已排除。' : '当前没有来源提供可核验数值。'}`,
        ...adoptedSources.map((source) => `已采用：${source.title}`),
        ...(unusedSources.length
          ? [
              `未采用来源（${unusedSources.length}）：${unusedSources
                .slice(0, 8)
                .map((source) => source.title)
                .join(
                  '、',
                )}${unusedSources.length > 8 ? '等' : ''}。${sourceExtractionWarnings.length ? sourceExtractionWarnings.slice(0, 3).join('；') : '未抽取到目录内可核验数值。'}`,
            ]
          : []),
        ...readerQualityNotes,
      ],
    },
    ...(periods.length === 1
      ? [
          {
            title: '已知局限',
            paragraphs: [
              `本次为 ${periods[0]} 年单年截面数据，不支持趋势判断。`,
              ...(dataset.unit.includes('美元')
                ? ['现价美元数据受汇率和价格变化影响，跨年比较需谨慎。']
                : []),
              isRanking
                ? '排名仅代表本次检索覆盖的样本，不代表全部国家或经济体。'
                : '结论仅适用于本次检索覆盖的样本。',
            ],
          },
        ]
      : []),
  ];
  return {
    title:
      query || `${dataset.name}${comparison ? ` 与 ${comparison.name}` : ''}`,
    createdAt: new Date().toISOString(),
    presentation,
    sourceCoverage: {
      candidateSources: candidateSourceCount,
      usedSources: adoptedSources.length,
      status: context.status === 'partial' || adoptedSources.length < candidateSourceCount ? 'partial' : 'ready',
    },
    metrics: [
      { label: '可比经济体', value: String(ranked.length) },
      { label: '统计年份', value: presentation.currentPeriod },
      { label: '样本均值', value: `${number(currentAverage)}${unit}` },
      { label: '最小值', value: `${number(currentMin)}${unit}` },
      { label: '最大值', value: `${number(currentMax)}${unit}` },
    ],
    sections,
  };
}
