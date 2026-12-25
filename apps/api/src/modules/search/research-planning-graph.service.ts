import { Injectable, Logger } from '@nestjs/common';
import type { ResearchFilters } from '@agent/contracts';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { DeepSeekChatService } from '../../infrastructure/ai/deepseek-chat.service';
import {
  publicResearchWebsite,
  publicResearchPageUrl,
  externalSearchDomain,
} from '../../common/utils/external-search-domain';
import { SemanticResolutionService } from '../semantic/semantic-resolution.service';
import type {
  ResearchSourcePlan,
  SemanticResolution,
} from '../semantic/semantic.types';
import { externalSourceDatasetWhere } from '../dataset/dataset-scope';
import { buildResearchQueryPlan } from './research-query-plan';
import { recentYearRangeForQueries } from '../../common/utils/recent-years';
import { reportResearchProgress } from './research-progress';
import { planChinaRegionalSeries } from './china-regional-series-plan';
import { BEA_STATE_GDP_URL, isBeaStateGdpGrowthQuery } from '../../research/bea-state-gdp';
import {
  isUnWupUrbanizationQuery,
  UN_WUP_URBANIZATION_URL,
} from '../../research/un-wup-urbanization';

@Injectable()
export class ResearchPlanningGraphService {
  private readonly logger = new Logger(ResearchPlanningGraphService.name);
  constructor(
    private readonly semantic: SemanticResolutionService,
    private readonly chat: DeepSeekChatService,
    private readonly prisma: PrismaService,
  ) {}

  async prepare(query: string, filters: ResearchFilters) {
    const intent = await this.prepareIntent(query, filters);
    return this.prepareSources(query, filters, intent);
  }

  async prepareIntent(query: string, filters: ResearchFilters) {
    await reportResearchProgress({
      stage: 'planning',
      message: '正在并行解析问题与查询条件',
    });
    const startedAt = Date.now();
    const optimizedStartedAt = Date.now();
    const optimizedTask = this.chat
      .optimizeResearchQuery(query, filters)
      .finally(() =>
        this.logger.log(
          `Planning queryRewrite durationMs=${Date.now() - optimizedStartedAt}`,
        ),
      );
    const semanticStartedAt = Date.now();
    const semanticTask = this.semantic
      .resolve([query, ...Object.values(filters).flat()].join('；'))
      .finally(() =>
        this.logger.log(
          `Planning semanticResolve durationMs=${Date.now() - semanticStartedAt}`,
        ),
      );
    const [optimizedQuery, parsed] = await Promise.all([
      optimizedTask,
      semanticTask,
    ]);
    this.logger.log(
      `Planning understandIntent durationMs=${Date.now() - startedAt}`,
    );
    const anchoredTime = recentYearRangeForQueries(query, optimizedQuery);
    const resolution: SemanticResolution = anchoredTime
      ? {
          ...parsed,
          time: {
            type: 'RANGE',
            start: anchoredTime.start,
            end: anchoredTime.end,
          },
        }
      : parsed;
    return {
      optimizedQuery,
      resolution,
      plan: buildResearchQueryPlan({
        originalQuery: query,
        filters,
        optimizedQuery,
        resolution,
      }),
    };
  }

  async prepareSources(
    query: string,
    filters: ResearchFilters,
    {
      optimizedQuery,
      resolution,
    }: {
      optimizedQuery: string;
      resolution: SemanticResolution;
    },
    localGaps: string[] = [],
  ) {
    await reportResearchProgress({
      stage: 'searching',
      message: '意图解析完成，正在规划检索来源',
    });
    const catalogStartedAt = Date.now();
    const configuredSources = await this.prisma.dataset.findMany({
      where: {
        deletedAt: null,
        status: 'active',
        publishStatus: 'published',
        ...externalSourceDatasetWhere(),
        ...(filters.sources.length ? { name: { in: filters.sources } } : {}),
      },
      select: { name: true, websiteUrl: true },
    });
    const userSources = filters.sources.flatMap((value) => {
      const websiteUrl = publicResearchWebsite(value);
      return websiteUrl ? [{ name: value, websiteUrl }] : [];
    });
    const sources = [
      ...configuredSources,
      ...userSources.filter(
        (source) =>
          !configuredSources.some(
            (configured) => configured.name === source.name,
          ),
      ),
    ];
    this.logger.log(
      `Planning sourceCatalog durationMs=${Date.now() - catalogStartedAt} sourceCount=${sources.length}`,
    );
    const planningStartedAt = Date.now();
    const planned = await this.chat.planResearchSources(
      query,
      resolution,
      sources,
      filters.sources,
      localGaps.length
        ? {
            gaps: localGaps,
            reason: '补查本地结构化数据缺失的对象、年份和指标',
            previousQueries: [],
          }
        : undefined,
      filters,
    );
    this.logger.log(
      `Planning sourceSelection durationMs=${Date.now() - planningStartedAt} sourceCount=${sources.length}`,
    );
    const fallback = this.fallbackSourcePlan(
      query,
      optimizedQuery,
      resolution,
      sources,
      filters.sources,
      localGaps,
      filters,
    );
    const regionalSeries = planChinaRegionalSeries(query, resolution, filters);
    if (!planned)
      this.logger.warn(
        'AI source planner returned no plan; using bounded fallback discovery',
      );
    const allowedDomains = new Set(
      sources.flatMap((source) => {
        const { domain } = externalSearchDomain(source.websiteUrl);
        return domain ? [domain] : [];
      }),
    );
    const normalizeSources = (candidates: ResearchSourcePlan['sources']) => {
      const seen = new Set<string>();
      return candidates.flatMap((source) => {
        const websiteUrl = publicResearchPageUrl(source.websiteUrl);
        const { domain } = externalSearchDomain(websiteUrl);
        const page = websiteUrl ? new URL(websiteUrl) : undefined;
        const pageScope = page
          ? `${page.hostname.toLowerCase()}${page.pathname.replace(/\/+$/, '')}${page.search}`
          : '';
        const identity = `${pageScope}\n${source.query.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')}`;
        if (
          !websiteUrl ||
          !domain ||
          !source.query.trim() ||
          seen.has(identity)
        )
          return [];
        if (filters.sources.length && !allowedDomains.has(domain)) return [];
        seen.add(identity);
        return [{ ...source, websiteUrl }];
      });
    };
    const plannedSources = planned?.sources ?? [];
    const orderedSources = [
      ...(isUnWupUrbanizationQuery(query)
        ? [{
            websiteUrl: UN_WUP_URBANIZATION_URL,
            query,
            reason: '联合国 WUP 2025 F02 按城乡类别划分的人口占比原表',
          }]
        : []),
      ...(isBeaStateGdpGrowthQuery(query)
        ? [{
            websiteUrl: BEA_STATE_GDP_URL,
            query,
            reason: 'BEA SAGDP11 各州全行业实际 GDP 年度增长率原表',
          }]
        : []),
      ...plannedSources.slice(0, 2),
      ...(regionalSeries?.sources ?? []),
      ...plannedSources.slice(2),
    ];
    // A syntactically valid but unusable AI plan must not suppress the bounded fallback.
    const actionableSources = normalizeSources(orderedSources);
    const chosen = (
      actionableSources.length
        ? actionableSources
        : normalizeSources(fallback.sources)
    ).slice(0, 5);
    const resolved: SemanticResolution = {
      ...resolution,
      sourcePlan: {
        ...(planned ?? fallback),
        status: chosen.length ? 'ready' : (planned ?? fallback).status,
        dataNeeds: [
          ...new Set([
            ...localGaps,
            ...(planned?.dataNeeds ?? fallback.dataNeeds),
            ...(regionalSeries?.needs ?? []),
          ]),
        ],
        sources: chosen,
        allowDiscovery:
          !filters.sources.length &&
          (planned?.allowDiscovery ?? fallback.allowDiscovery),
      },
    };
    return {
      optimizedQuery,
      resolution: resolved,
      plan: buildResearchQueryPlan({
        originalQuery: query,
        filters,
        optimizedQuery,
        resolution: resolved,
      }),
    };
  }

  private fallbackSourcePlan(
    query: string,
    optimizedQuery: string,
    resolution: SemanticResolution,
    sources: Array<{ name: string; websiteUrl: string | null }>,
    selectedSourceNames: string[],
    localGaps: string[],
    filters: ResearchFilters,
  ): ResearchSourcePlan {
    const selected = new Set(
      selectedSourceNames.map((name) => name.trim().toLowerCase()),
    );
    const sourceCandidates = selectedSourceNames.length
      ? sources.filter((source) => selected.has(source.name.toLowerCase()))
      : (resolution.discovery?.websites ?? []).flatMap((websiteUrl) => {
          const safeUrl = publicResearchPageUrl(websiteUrl);
          return safeUrl
            ? [{ name: new URL(safeUrl).hostname, websiteUrl: safeUrl }]
            : [];
        });
    const filterConstraints = Object.entries(filters)
      .filter(
        ([key, values]) =>
          key !== 'libraryIds' && Array.isArray(values) && values.length,
      )
      .map(([key, values]) => `${key}: ${(values as string[]).join('、')}`);
    const fallbackQuery = [
      optimizedQuery.trim() || query.trim(),
      ...filterConstraints,
      ...localGaps,
    ]
      .filter(Boolean)
      .join(' ');
    return {
      status: 'ready',
      intentSummary: `检索${query.trim().slice(0, 80)}`,
      dataNeeds: resolution.discovery?.dataNeeds ?? [],
      sources: sourceCandidates.slice(0, 5).flatMap((source) => {
        const websiteUrl = source.websiteUrl
          ? publicResearchPageUrl(source.websiteUrl)
          : undefined;
        return websiteUrl
          ? [
              {
                websiteUrl,
                query: fallbackQuery,
                reason: '模型规划超时后的来源兜底',
              },
            ]
          : [];
      }),
      allowDiscovery: selectedSourceNames.length === 0,
      translations: [],
      discoveryQueries: { zh: fallbackQuery, en: fallbackQuery },
    };
  }
}
