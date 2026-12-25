import { checkStructuredCoverage } from '../../research/structured-coverage';
import type { ExaResult } from '../../research/research.types';
import type { ResearchEvaluation } from '../semantic/semantic.types';
import type { ResearchQueryPlan } from './research-query-plan';
import {
  BEA_STATE_GDP_URL,
  isBeaStateGdpGrowthQuery,
} from '../../research/bea-state-gdp';
import {
  isUnWupUrbanizationQuery,
  UN_WUP_URBANIZATION_CATEGORIES,
  UN_WUP_URBANIZATION_FORMAT,
  UN_WUP_URBANIZATION_URL,
} from '../../research/un-wup-urbanization';

export type DiscoveryOutcome = {
  targets: number;
  parsedFiles: number;
  matchedFiles: number;
  extractionReasons?: string[];
};

/** Give the next planner a factual failure signal without exposing downloaded content. */
export function withDiscoveryFeedback(
  evaluation: ResearchEvaluation | null,
  outcome?: DiscoveryOutcome,
): ResearchEvaluation | null {
  if (!outcome?.targets || outcome.matchedFiles || evaluation?.sufficient)
    return evaluation;
  const gap = outcome.parsedFiles
    ? `站点数据发现已解析 ${outcome.parsedFiles} 个文件，但没有文件包含符合请求范围的数值；请联网检索其他官方数据目录、API 文档或真实下载链接，勿将解析成功视为数据已覆盖。`
    : `已检查 ${outcome.targets} 个站点入口，未获取可解析的数据文件；请联网检索官方数据目录、API 文档和真实下载链接，勿重复猜测下载路径。`;
  return {
    sufficient: false,
    reason: evaluation?.reason || '尚未获得符合请求范围的结构化数据',
    gaps: [
      ...new Set([
        gap,
        ...(outcome.extractionReasons ?? []).map(
          (reason) => `已下载来源未满足请求：${reason}`,
        ),
        ...(evaluation?.gaps ?? []),
      ]),
    ],
    coveredNeeds: evaluation?.coveredNeeds ?? [],
    evidenceUrls: evaluation?.evidenceUrls ?? [],
  };
}

/** Page relevance cannot satisfy a request for annual numeric observations. */
export function evaluateStructuredResearch(
  results: ExaResult[],
  plan: ResearchQueryPlan,
  evaluation: ResearchEvaluation | null,
): ResearchEvaluation | null {
  if (
    !(plan.regions?.length || plan.entities.length) ||
    !plan.metrics.length ||
    plan.entityGroups?.some((group) => !group.sourceUrl) ||
    /季度|每季|月度|每月|quarter(?:ly)?|monthly/i.test(plan.originalQuery) ||
    !plan.periods.length ||
    !plan.periods.every((period) => /^(19|20|21)\d{2}$/.test(period))
  )
    return evaluation;

  // Keep complementary rows even when multiple downloads share the same URL.
  const sources = results.flatMap((result) => [
    ...(result.structuredDownload ? [result.structuredDownload] : []),
    ...(result.officialData
      ? [
          {
            storageType: 'structured' as const,
            structuredData: result.officialData,
          },
        ]
      : []),
  ]);
  const coverage = checkStructuredCoverage(sources, plan);
  const urbanizationSources = sources.filter(
    (source) =>
      'sourceUrl' in source &&
      source.sourceUrl === UN_WUP_URBANIZATION_URL &&
      'metadata' in source &&
      source.metadata?.format === UN_WUP_URBANIZATION_FORMAT,
  );
  if (
    isUnWupUrbanizationQuery(plan.originalQuery) &&
    urbanizationSources.length
  ) {
    const categoryGaps = UN_WUP_URBANIZATION_CATEGORIES.flatMap((category) =>
      checkStructuredCoverage(
        urbanizationSources.map((source) => ({
          ...source,
          structuredData: (
            source.structuredData as Record<string, unknown>[]
          ).filter((row) => row.category === category),
        })),
        plan,
      ).gaps.map((gap) => `${category}：${gap}`),
    );
    return {
      sufficient: categoryGaps.length === 0,
      reason: categoryGaps.length
        ? '联合国 WUP 2025 F02 原表仍有国家、年度或城乡类别缺失'
        : '已逐项核验联合国 WUP 2025 F02 原表，覆盖所需国家、年度及四个城乡类别',
      gaps: categoryGaps,
      coveredNeeds: [plan.originalQuery],
      evidenceUrls: [UN_WUP_URBANIZATION_URL],
    };
  }
  const beaSources = sources.filter(
    (source) =>
      'sourceUrl' in source &&
      source.sourceUrl === BEA_STATE_GDP_URL &&
      'metadata' in source &&
      source.metadata?.format === 'bea-sagdp11',
  );
  if (
    isBeaStateGdpGrowthQuery(plan.originalQuery) &&
    beaSources.length &&
    checkStructuredCoverage(beaSources, plan).complete
  )
    return {
      sufficient: true,
      reason: '已逐项核验 BEA SAGDP11 原表，覆盖请求的州、年度和增长率指标',
      gaps: [],
      coveredNeeds: [plan.originalQuery],
      evidenceUrls: [BEA_STATE_GDP_URL],
    };
  if (!coverage.gaps.length) return evaluation;
  return {
    sufficient: false,
    reason: '已按实际结构化数值检查覆盖范围，仍需获取缺失观测值',
    gaps: [...new Set([...coverage.gaps, ...(evaluation?.gaps ?? [])])],
    coveredNeeds: evaluation?.coveredNeeds ?? [],
    evidenceUrls: evaluation?.evidenceUrls ?? [],
  };
}
