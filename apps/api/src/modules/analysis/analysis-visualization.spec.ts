import type {
  AnalysisPresentation,
  AnalysisVisualDataset,
} from '@agent/contracts';
import { buildVisualDatasets } from '@agent/contracts';
import { buildVisualReport } from './analysis-visualization';

describe('buildVisualDatasets', () => {
  it('scopes views to selected sources and never exposes conflicted values', () => {
    const datasets = buildVisualDatasets({
      sourceIds: ['selected-a', 'selected-b'],
      sources: [
        { id: 'selected-a', title: 'Selected A' },
        { id: 'selected-b', title: 'Selected B' },
      ],
      availableIndicators: [
        { id: 'gdp', name: 'GDP', unit: 'USD', definition: 'GDP' },
      ],
      observations: [
        {
          indicatorId: 'gdp',
          indicatorName: 'GDP',
          unit: 'USD',
          entity: 'United States',
          period: '2025',
          sourceId: 'selected-a',
          source: 'Selected A',
          value: 30,
          normalizedValue: 30,
          normalizationStatus: 'same',
        },
        {
          indicatorId: 'gdp',
          indicatorName: 'GDP',
          unit: 'USD',
          entity: 'Italy',
          period: '2025',
          sourceId: 'excluded',
          source: 'Excluded',
          value: 2.55,
          normalizedValue: 2.55,
          normalizationStatus: 'same',
        },
        {
          indicatorId: 'gdp',
          indicatorName: 'GDP',
          unit: 'USD',
          entity: 'Korea',
          period: '2025',
          sourceId: 'selected-a',
          source: 'Selected A',
          value: 1.8,
          normalizedValue: 1.8,
          normalizationStatus: 'same',
        },
        {
          indicatorId: 'gdp',
          indicatorName: 'GDP',
          unit: 'USD',
          entity: 'Korea',
          period: '2025',
          sourceId: 'selected-b',
          source: 'Selected B',
          value: 2.1,
          normalizedValue: 2.1,
          normalizationStatus: 'same',
        },
      ],
    });

    expect(datasets).toHaveLength(1);
    expect(datasets[0]!.points).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entity: 'United States',
          value: 30,
          conflict: false,
          sourceIds: ['selected-a'],
        }),
        expect.objectContaining({
          entity: 'Korea',
          value: null,
          conflict: true,
          sourceIds: ['selected-a', 'selected-b'],
        }),
      ]),
    );
    expect(datasets[0]!.points.some((point) => point.entity === 'Italy')).toBe(
      false,
    );
  });
});

describe('buildVisualReport', () => {
  it('puts selected-period findings first and summarizes source extraction warnings', () => {
    const dataset: AnalysisVisualDataset = {
      id: 'gdp',
      name: 'GDP',
      unit: '亿美元',
      definition: '国内生产总值',
      periods: ['2025'],
      entities: ['甲国', '乙国', '丙国'],
      sources: [],
      points: [
        {
          entity: '甲国',
          period: '2025',
          value: 30,
          conflict: false,
          sourceIds: [],
        },
        {
          entity: '乙国',
          period: '2025',
          value: 10,
          conflict: false,
          sourceIds: [],
        },
        {
          entity: '丙国',
          period: '2025',
          value: null,
          conflict: false,
          sourceIds: [],
        },
      ],
    };
    const presentation: AnalysisPresentation = {
      datasetId: 'gdp',
      entities: dataset.entities,
      startPeriod: '2025',
      endPeriod: '2025',
      currentPeriod: '2025',
      view: 'table',
      reportViews: [],
    };

    const report = buildVisualReport(dataset, presentation, [
      '「来源 A」已完成逐篇指标抽取，但正文中未发现明确数值。',
      '「来源 B」未能拉取网页正文。',
      '已按研究问题填充筛选维度：实体甲国；年份2025；数值以来源抽取为准。',
      '3 条观测的原始单位无法自动换算，已保留原始数值并标记。',
    ]);
    const quality = report.sections.find(
      (section) => section.title === '数据来源与可信度',
    );

    expect(
      report.sections
        .find((section) => section.title === '关键发现')
        ?.paragraphs.join(' '),
    ).toContain('最高值为 30');
    expect(
      report.sections
        .find((section) => section.title === '关键发现')
        ?.paragraphs.join(' '),
    ).toContain('最低值为 10');
    expect(quality?.paragraphs[0]).toContain('2 个候选来源');
    expect(quality?.paragraphs).not.toContain(
      '「来源 A」已完成逐篇指标抽取，但正文中未发现明确数值。',
    );
    expect(quality?.paragraphs).not.toContain(
      '已按研究问题填充筛选维度：实体甲国；年份2025；数值以来源抽取为准。',
    );
    expect(quality?.paragraphs).toContain(
      '有 3 条数据的单位无法统一，原始数值已保留但未纳入统计。',
    );
  });

  it('builds a query-led complete ranking and exposes inconsistent source coverage', () => {
    const names = [
      '美国',
      '中国',
      '德国',
      '日本',
      '英国',
      '印度',
      '法国',
      '俄罗斯',
      '意大利',
      '加拿大',
      '巴西',
      '西班牙',
      '韩国',
      '墨西哥',
      '澳大利亚',
    ];
    const gdpValues = [
      30.77, 19.5, 5.05, 4.44, 4, 3.96, 3.37, 2.5613, 2.5516, 2.32, 2.28,
      1.91, 1.87, 1.83, 1.8,
    ];
    const dataset: AnalysisVisualDataset = {
      id: 'gdp',
      name: 'GDP',
      unit: '万亿美元',
      definition: '现价美元 GDP',
      periods: ['2025'],
      entities: names,
      sources: [{ id: 'wb', title: '世界银行' }],
      points: names.map((entity, index) => ({
        entity,
        period: '2025',
        value: gdpValues[index]!,
        conflict: false,
        sourceIds: ['wb'],
      })),
    };
    const presentation: AnalysisPresentation = {
      datasetId: 'gdp',
      entities: names,
      startPeriod: '2025',
      endPeriod: '2025',
      currentPeriod: '2025',
      view: 'table',
      reportViews: [],
    };
    const report = buildVisualReport(dataset, presentation, [], undefined, {
      query: '主要经济体 2025 年 GDP 排名',
      sources: [
        { id: 'wb', title: '世界银行', observationCount: 15 },
        { id: 'failed', title: '未抽取来源', observationCount: 0 },
      ],
    });
    const ranking = report.sections.find(
      (section) => section.title === '完整排名',
    );

    expect(report.title).toBe('主要经济体 2025 年 GDP 排名');
    expect(report.sourceCoverage).toEqual({
      candidateSources: 2,
      usedSources: 1,
      status: 'partial',
    });
    expect(ranking?.paragraphs).toHaveLength(15);
    expect(ranking?.paragraphs[0]).toContain('美国');
    expect(
      report.sections.find((section) => section.title === '关键发现')?.paragraphs.join(' '),
    ).toContain('57');
    expect(
      report.sections.find((section) => section.title === '关键发现')?.paragraphs.join(' '),
    ).toContain('1.58');
    expect(report.sections.map((section) => section.title)).not.toContain(
      '逐经济体解读',
    );
    expect(report.sections.map((section) => section.title)).not.toContain(
      '分年度趋势解读',
    );
    expect(
      report.sections.flatMap((section) => section.paragraphs).join(' '),
    ).not.toContain('工作台确认');
    expect(
      report.sections.flatMap((section) => section.paragraphs).join(' '),
    ).not.toContain('有效观测值');
  });
});
