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
      (section) => section.title === '方法与数据质量说明',
    );

    expect(quality?.paragraphs[0]).toContain('甲国最高');
    expect(quality?.paragraphs[0]).toContain('乙国最低');
    expect(quality?.paragraphs[1]).toContain('另有 2 个来源未形成可核验数值');
    expect(quality?.paragraphs).not.toContain(
      '「来源 A」已完成逐篇指标抽取，但正文中未发现明确数值。',
    );
    expect(quality?.paragraphs).not.toContain(
      '已按研究问题填充筛选维度：实体甲国；年份2025；数值以来源抽取为准。',
    );
    expect(quality?.paragraphs).toContain(
      '3 条观测的原始单位无法自动换算，已保留原始数值并标记。',
    );
  });
});
