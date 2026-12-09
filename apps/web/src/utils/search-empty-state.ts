import type { ResearchSearchResponse } from '@agent/contracts';

/** Historical runs may predate structured reason codes; keep their stage details. */
export function searchEmptyState(result: ResearchSearchResponse) {
  const reasons = result.stages.filter(
    (stage) =>
      stage.status === 'failed' ||
      stage.reasonCode ||
      (stage.status === 'skipped' &&
        stage.key !== 'plan' &&
        stage.key !== 'cache'),
  );
  if (reasons.some((stage) => /积分|POINTS_INSUFFICIENT/.test(stage.detail))) {
    return {
      title: '积分不足，检索未完成',
      detail: '请领取积分或升级会员后重新搜索。',
    };
  }
  const failed = reasons.filter((stage) => stage.status === 'failed');
  if (failed.length) {
    return {
      title: '部分检索失败，未生成图表',
      detail: failed
        .map((stage) => `${stage.label}：${stage.detail}`)
        .join('；'),
    };
  }
  if (result.sources.length) {
    return {
      title: result.sources.some(
        (source) => source.storageType === 'structured',
      )
        ? '已找到数据，但缺少可绘图的数值或时间字段'
        : '已找到文本资料，尚未提取可绘图数据',
      detail: '可查看完整结果，选择来源进入分析。',
    };
  }
  return {
    title: '未检索到可用数据',
    detail: reasons.length
      ? reasons.map((stage) => `${stage.label}：${stage.detail}`).join('；')
      : '本次搜索未返回相关来源，请调整关键词或筛选条件后重试。',
  };
}
