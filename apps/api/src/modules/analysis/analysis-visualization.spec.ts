import type {
  AnalysisPresentation,
  AnalysisVisualDataset,
} from '@agent/contracts';
import { buildVisualReport } from './analysis-visualization';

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
