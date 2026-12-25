import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  Logger,
  Optional,
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { SEARCH_QUEUE, type SearchJobData } from './search-job.types';
import { ConfigService } from '@nestjs/config';
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type {
  AnnualRequirements,
  ResearchFilters,
  ResearchSearchMode,
  ResearchSearchResponse,
  ResearchStage,
  ResearchSearchProgress,
  ResearchDataStatus,
} from '@agent/contracts';
import {
  annualRequirementsSchema,
  annualMetricEntityKind,
  annualMetricLabels,
  researchSearchResponseSchema,
} from '@agent/contracts';
import {
  annualRelationshipQuery,
  inferAnnualRequirements,
} from '../../research/annual-requirements';
import {
  entityGroupName,
  officialCountryGroup,
} from '../semantic/entity-group-resolution';
import { describeAnnualRelationship } from '../../research/annual-observations';
import type { ResearchSourcePlan } from '../semantic/semantic.types';
import { AnnualResearchService } from '../../research/annual-research.service';
import {
  countryCode,
  countryChineseName,
} from '../../common/utils/query-countries';
import { canonicalQueryRegion } from '../../common/utils/query-regions';
import { AiQueryService } from '../ai-query/ai-query.service';
import { DataAnalysisService } from '../data-analysis/data-analysis.service';
import { ExternalSearchService } from '../external-search/external-search.service';
import { MembershipService } from '../membership/membership.service';
import { ResearchRepository } from '../../research/research.repository';
import { toResearchSourceResponse } from '../../research/query-evidence-sources.mapper';
import {
  UnWppDataService,
  WPP_2024_URL,
  wpp2024ScopeFromResolution,
} from '../../research/un-wpp-data.service';
import {
  ExaContentHydrationService,
  isLowQualityPageText,
} from '../../research/exa-content-hydration.service';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { MinioService } from '../../infrastructure/minio/minio.service';
import { KnowledgeAccessScopeService } from '../knowledge/knowledge-access-scope.service';
import { buildDatasetFilePreview } from '../dataset/dataset-file-preview';
import { BusinessNotificationWriter } from '../../common/services/business-notification.writer';
import { normalizeFilters, normalizeQuery } from './search-normalization';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { LlmUsageMeterService } from '../../infrastructure/ai/llm-usage-meter.service';
import {
  reportResearchProgress,
  withResearchProgress,
} from './research-progress';
import { backgroundJobId } from '../../common/utils/background-job-id';
import { sortResearchSources } from '../../research/research-source-priority';
import { ModelSelectionService } from '../../infrastructure/ai/model-selection.service';

const EXA_PREVIEW_MAX_CHARS = 200_000;

function buildResearchDataStatus(
  sources: ResearchSearchResponse['sources'],
  stages: ResearchStage[],
): ResearchDataStatus {
  const structured = sources.filter(
    (source) =>
      source.storageType === 'structured' &&
      Array.isArray(source.structuredData) &&
      source.structuredData.length > 0,
  );
  const structuredRecordCount = structured.reduce(
    (total, source) =>
      total +
      (Array.isArray(source.structuredData) ? source.structuredData.length : 0),
    0,
  );
  const reasons = stages
    .filter((stage) => stage.status === 'failed' || stage.status === 'skipped')
    .map((stage) => `${stage.label}：${stage.detail}`)
    .filter(Boolean);
  if (structuredRecordCount > 0) {
    return {
      status: structured.length === sources.length ? 'ready' : 'partial',
      structuredSourceCount: structured.length,
      structuredRecordCount,
      reasons,
    };
  }
  return {
    status: 'unavailable',
    structuredSourceCount: 0,
    structuredRecordCount: 0,
    reasons: reasons.length
      ? reasons
      : ['已找到来源，但尚未解析出可比较的结构化数值。'],
  };
}

type SearchJobRecord = {
  jobId: string;
  userId: string;
  status: 'running' | 'completed' | 'failed';
  query: string;
  progress?: ResearchSearchProgress;
  error?: string | null;
  result?: ResearchSearchResponse | null;
  createdAt: string;
  updatedAt: string;
};

/** The only user-facing mixed-search entry point; branch services remain isolated. */
@Injectable()
export class SearchOrchestratorService {
  private readonly logger = new Logger(SearchOrchestratorService.name);
  private readonly retrievalCacheTtlSeconds: number;
  private readonly searchJobTtlSeconds = 7200;

  constructor(
    private readonly knowledge: DataAnalysisService,
    private readonly external: ExternalSearchService,
    private readonly aiQuery: AiQueryService,
    private readonly repository: ResearchRepository,
    private readonly exaContent: ExaContentHydrationService,
    private readonly prisma: PrismaService,
    private readonly minio: MinioService,
    private readonly accessScope: KnowledgeAccessScopeService,
    private readonly config: ConfigService,
    private readonly membership: MembershipService,
    private readonly notifications: BusinessNotificationWriter,
    private readonly redis: RedisService,
    private readonly usageMeter: LlmUsageMeterService,
    private readonly modelSelection: ModelSelectionService,
    @Optional()
    @InjectQueue(SEARCH_QUEUE)
    private readonly searchQueue?: Queue<SearchJobData>,
    @Optional()
    private readonly annualResearch?: AnnualResearchService,
    @Optional()
    private readonly unWpp?: UnWppDataService,
  ) {
    this.retrievalCacheTtlSeconds =
      config.get<number>('SEARCH_CACHE_TTL_SECONDS') ?? 30;
  }

  async search(
    userId: string,
    query: string,
    filters?: Partial<ResearchFilters>,
    mode: ResearchSearchMode = 'mixed',
    model?: string,
    requirements?: AnnualRequirements,
  ): Promise<ResearchSearchResponse> {
    if (model && !(await this.modelSelection.resolve(model)))
      throw new BadRequestException('所选模型当前不可用，请刷新后重试。');
    await this.membership.assertCanSearch(userId);
    const reference = randomUUID();
    const metered = await this.usageMeter.measure(() =>
      this.modelSelection.run(model, () =>
        this.searchUnmetered(
          userId,
          query,
          filters,
          mode,
          false,
          model,
          requirements,
        ),
      ),
    );
    await this.membership.consumeLlmUsagePoints(
      userId,
      reference,
      metered.usage,
    );
    return metered.result;
  }

  async startSearchJob(
    userId: string,
    query: string,
    filters?: Partial<ResearchFilters>,
    mode: ResearchSearchMode = 'mixed',
    requestId?: string,
    model?: string,
    forceRefresh = false,
    requirements?: AnnualRequirements,
  ) {
    if (requirements) this.validateAnnualRequest(mode, filters, requirements);
    if (model && !(await this.modelSelection.resolve(model)))
      throw new BadRequestException('所选模型当前不可用，请刷新后重试。');
    const jobId = backgroundJobId(
      userId,
      { query, filters, mode, model, forceRefresh, requirements },
      requestId,
    );
    if (requestId && (await this.readSearchJob(jobId)))
      return { jobId, status: 'running' as const };
    await this.membership.assertCanSearch(userId);
    const now = new Date().toISOString();
    const record: SearchJobRecord = {
      jobId,
      userId,
      status: 'running',
      query: normalizeQuery(query),
      progress: { stage: 'planning', message: '任务已提交，等待开始检索' },
      error: null,
      result: null,
      createdAt: now,
      updatedAt: now,
    };
    if (
      !(await this.redis.setIfAbsent(
        this.jobRedisKey(jobId),
        JSON.stringify(record),
        this.searchJobTtlSeconds,
      ))
    ) {
      return { jobId, status: 'running' as const };
    }
    if (this.searchQueue) {
      try {
        await this.searchQueue.add(
          'search',
          {
            jobId,
            userId,
            query,
            filters,
            mode,
            model,
            forceRefresh,
            requirements,
          },
          {
            jobId,
            attempts: 2,
            backoff: { type: 'fixed', delay: 2000 },
            removeOnComplete: { age: 7200, count: 1000 },
            removeOnFail: { age: 7200, count: 1000 },
          },
        );
      } catch {
        await this.patchSearchJob(jobId, {
          status: 'failed',
          error: '检索任务提交失败，请稍后重试。',
        });
        throw new ServiceUnavailableException('检索任务提交失败，请稍后重试。');
      }
    } else {
      void this.runSearchJobBackground(
        jobId,
        userId,
        query,
        filters,
        mode,
        model,
        forceRefresh,
        requirements,
      ).catch((error: unknown) =>
        this.logger.error(
          `search job ${jobId}: background execution failed`,
          error,
        ),
      );
    }
    return { jobId, status: 'running' as const };
  }

  async getSearchJob(userId: string, jobId: string) {
    const record = await this.readSearchJob(jobId);
    if (!record || record.userId !== userId) {
      throw new NotFoundException('检索任务不存在或已过期。');
    }
    return this.toJobSnapshot(record);
  }

  async markSearchJobFailed(jobId: string) {
    try {
      const current = await this.readSearchJob(jobId);
      if (current?.status === 'running') {
        await this.patchSearchJob(jobId, {
          status: 'failed',
          error: '检索任务执行中断，请稍后重试。',
        });
      }
    } catch {
      this.logger.warn(`search job ${jobId}: unable to persist worker failure`);
    }
  }

  async runSearchJobBackground(
    jobId: string,
    userId: string,
    query: string,
    filters: Partial<ResearchFilters> | undefined,
    mode: ResearchSearchMode,
    model?: string,
    forceRefresh = false,
    requirements?: AnnualRequirements,
    canRetry = false,
  ) {
    try {
      await this.patchSearchJob(jobId, {
        progress: { stage: 'planning', message: '正在理解问题并规划检索来源' },
      });
      const reference = jobId;
      let progressWrites = Promise.resolve();
      const metered = await withResearchProgress(
        (progress) => {
          // Mixed branches may report concurrently. Serialize read/merge/write operations.
          progressWrites = progressWrites
            .then(() => this.patchSearchJob(jobId, { progress }))
            .catch(() => {
              this.logger.warn(
                `search job ${jobId}: progress storage unavailable`,
              );
            });
          return progressWrites;
        },
        () =>
          this.usageMeter.measure(() =>
            this.modelSelection.run(model, () =>
              this.searchUnmetered(
                userId,
                query,
                filters,
                mode,
                forceRefresh,
                model,
                requirements,
                jobId,
              ),
            ),
          ),
      );
      await progressWrites;
      await this.membership.consumeLlmUsagePoints(
        userId,
        reference,
        metered.usage,
      );
      await this.patchSearchJob(jobId, {
        status: 'completed',
        result: metered.result,
        error: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`search job ${jobId} failed: ${message}`);
      if (
        canRetry &&
        (err instanceof ServiceUnavailableException ||
          (err instanceof Error &&
            'code' in err &&
            ['P1001', 'P1002', 'P1017', 'P2024'].includes(String(err.code))))
      ) {
        throw err;
      }
      try {
        await this.patchSearchJob(jobId, {
          status: 'failed',
          error: message,
          result: null,
        });
      } catch {
        // Job storage is best-effort once the worker has failed.
      }
    }
  }

  private jobRedisKey(jobId: string) {
    return `search:job:v1:${jobId}`;
  }

  private async writeSearchJob(record: SearchJobRecord) {
    await this.redis.set(
      this.jobRedisKey(record.jobId),
      JSON.stringify(record),
      this.searchJobTtlSeconds,
    );
  }

  private async readSearchJob(jobId: string): Promise<SearchJobRecord | null> {
    try {
      const raw = await this.redis.get(this.jobRedisKey(jobId));
      return raw ? (JSON.parse(raw) as SearchJobRecord) : null;
    } catch {
      // A temporary storage failure must not look like an expired task.
      throw new ServiceUnavailableException(
        '检索任务状态暂时不可用，请稍后重试。',
      );
    }
  }

  private async patchSearchJob(
    jobId: string,
    patch: Partial<Omit<SearchJobRecord, 'jobId' | 'userId' | 'createdAt'>>,
  ) {
    const current = await this.readSearchJob(jobId);
    if (!current) return;
    try {
      await this.writeSearchJob({
        ...current,
        ...patch,
        updatedAt: new Date().toISOString(),
      });
    } catch {
      throw new ServiceUnavailableException('检索任务状态暂时无法保存。');
    }
  }

  private toJobSnapshot(record: SearchJobRecord) {
    return {
      jobId: record.jobId,
      status: record.status,
      query: record.query,
      progress: record.progress,
      error: record.error ?? null,
      result: record.result ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  private async searchUnmetered(
    userId: string,
    query: string,
    filters?: Partial<ResearchFilters>,
    mode: ResearchSearchMode = 'mixed',
    forceRefresh = false,
    model?: string,
    requirements?: AnnualRequirements,
    jobId?: string,
  ): Promise<ResearchSearchResponse> {
    const startedAt = Date.now();
    const mark = (stage: string, stageStartedAt: number) =>
      this.logger.log(
        `search stage=${stage} durationMs=${Date.now() - stageStartedAt} totalMs=${Date.now() - startedAt} mode=${mode}`,
      );
    const annualEnabled =
      this.config.get('RESEARCH_ANNUAL_ENABLED') !== 'false';
    const explicitScope = requirements
      ? this.validateAnnualRequest(mode, filters, requirements)
      : undefined;
    if (jobId && mode === 'mixed' && this.annualResearch) {
      const completed = researchSearchResponseSchema.safeParse(
        await this.repository.readCompletedRunResult(`annual-${jobId}`, userId),
      );
      if (completed.success) return completed.data;
    }
    if (explicitScope && (!annualEnabled || !this.annualResearch))
      throw new BadRequestException('当前环境未启用年度数据检索。');
    const normalizedQuery = normalizeQuery(query);
    const normalizedFilters = normalizeFilters(filters);
    const baseCacheKey = this.cacheKey(userId, query, filters, mode, model);
    const hasFilters = Object.values(normalizedFilters).some(
      (values) => values.length > 0,
    );
    const cacheKey =
      baseCacheKey +
      (explicitScope
        ? ':annual-confirmed:' +
          createHash('sha256')
            .update(JSON.stringify(explicitScope))
            .digest('hex')
        : '');
    const cached = forceRefresh ? null : await this.readCachedResult(cacheKey);
    if (cached)
      return {
        ...cached,
        dataStatus:
          cached.dataStatus ?? buildResearchDataStatus(cached.sources, cached.stages),
        filters: normalizeFilters(filters),
        ...(model ? { model } : {}),
        cacheHit: true,
        cachedAt: new Date().toISOString(),
      };
    const canInferAnnual = annualEnabled && !!this.annualResearch;
    let prepared:
      Awaited<ReturnType<AiQueryService['prepareQueryIntent']>> | undefined;
    let fallbackScope: AnnualRequirements | undefined;
    if (!explicitScope && mode === 'mixed') {
      const prepareStartedAt = Date.now();
      try {
        prepared = await this.aiQuery.prepareQueryIntent(
          normalizedQuery,
          normalizedFilters,
        );
      } catch (error) {
        fallbackScope = canInferAnnual
          ? inferAnnualRequirements(normalizedQuery, normalizedFilters)
          : undefined;
        if (!fallbackScope) throw error;
        this.logger.warn(
          'Research planning failed; using the explicit annual scope.',
        );
      }
      mark('prepareQuery', prepareStartedAt);
    }
    if (
      mode === 'mixed' &&
      !requirements &&
      !hasFilters &&
      this.unWpp &&
      prepared?.resolution.discovery?.dataset === 'un_wpp_2024'
    ) {
      const wppScope = wpp2024ScopeFromResolution(prepared.resolution);
      if (!wppScope) {
        this.logger.warn(
          'WPP direct route does not support the requested scope; continuing with general research search.',
        );
      } else {
        const wppCacheKey = `${baseCacheKey}:wpp-2024-direct-v2`;
        if (jobId) {
          const completed = researchSearchResponseSchema.safeParse(
            await this.repository.readCompletedRunResult(
              `wpp-${jobId}`,
              userId,
            ),
          );
          if (completed.success) return completed.data;
        }
        const cachedWpp = forceRefresh
          ? null
          : await this.readCachedResult(wppCacheKey);
        if (cachedWpp)
          return {
            ...cachedWpp,
            filters: normalizedFilters,
            ...(model ? { model } : {}),
            cacheHit: true,
            cachedAt: new Date().toISOString(),
          };
        await reportResearchProgress({
          stage: 'searching',
          message: '正在读取并核验联合国官方年度数据',
        });
        let wppQuery: Awaited<
          ReturnType<UnWppDataService['retrieveQuerySource']>
        >;
        try {
          wppQuery = await this.unWpp.retrieveQuerySource(wppScope);
        } catch {
          this.logger.warn(
            'WPP direct retrieval failed; continuing with general research search.',
          );
        }
        const expectedRows =
          wppScope.countries.length *
          wppScope.years.length *
          wppScope.metrics.length;
        if (
          wppQuery &&
          Array.isArray(wppQuery.source.structuredData) &&
          wppQuery.source.structuredData.length === expectedRows
        ) {
          return this.searchWpp2024(
            userId,
            normalizedQuery,
            normalizedFilters,
            model,
            wppQuery,
            wppCacheKey,
            jobId,
          );
        }
        this.logger.warn(
          'WPP direct data unavailable or incomplete; continuing with general research search.',
        );
      }
    }
    const scope =
      explicitScope ??
      fallbackScope ??
      (canInferAnnual && prepared
        ? inferAnnualRequirements(
            normalizedQuery,
            normalizedFilters,
            prepared.resolution,
          )
        : undefined);
    const intent = prepared;
    const prepareSources = async (localGaps: string[] = []) => {
      if (!intent) return;
      const started = Date.now();
      try {
        return await this.aiQuery.prepareQuerySources(
          normalizedQuery,
          normalizedFilters,
          intent,
          localGaps,
        );
      } finally {
        mark('prepareSources', started);
      }
    };
    let result: ResearchSearchResponse;
    if (scope && this.annualResearch) {
      result = await this.searchAnnual(
        userId,
        normalizedQuery,
        normalizedFilters,
        scope,
        cacheKey,
        model,
        jobId,
        async () => {
          try {
            return (await prepareSources())?.resolution.sourcePlan;
          } catch {
            this.logger.warn(
              'Research source planning failed; continuing with official annual sources.',
            );
            return undefined;
          }
        },
      );
    } else if (mode === 'knowledge') {
      await reportResearchProgress({
        stage: 'searching',
        message: '正在检索知识库',
      });
      result = await this.knowledge.search(userId, query, filters);
    } else if (mode === 'exa') {
      result = await this.external.search(userId, query, filters);
    } else if (mode === 'ai-search') {
      result = await this.external.search(userId, query, filters, {
        mode: 'ai-search',
      });
    } else {
      const branchesStartedAt = Date.now();
      await reportResearchProgress({
        stage: 'searching',
        message: '正在优先检索本地结构化数据库及知识库',
      });
      const searchExternal = (localGaps: string[] = []) =>
        Promise.allSettled([
          (async () => {
            const externalPlan = await prepareSources(localGaps);
            const { aiSearch } = this.external.getStatus();
            return this.external.search(userId, query, filters, {
              persistHistory: false,
              prepared: externalPlan,
              skipBranchAnswer: true,
              mode: aiSearch ? 'ai-search' : 'exa',
            });
          })(),
        ]).then(([branch]) => branch);
      // Keep mixed retrieval strictly ordered: finish local retrieval and its
      // coverage check before deciding whether an external source is needed.
      // This prevents a web result from winning when the local dataset already
      // satisfies the user's requested entities, periods, and metrics.
      let localGaps: string[] = [];
      const [knowledgeBranch] = await Promise.allSettled([
        this.knowledge.search(userId, query, filters, {
          persistHistory: false,
          prepared,
          skipBranchAnswer: true,
          onLocalCoverageChecked: (_complete, gaps) => {
            localGaps = gaps;
          },
        }),
      ]);
      const localComplete =
        knowledgeBranch.status === 'fulfilled' &&
        knowledgeBranch.value.localCoverageComplete;
      const externalBranch: PromiseSettledResult<ResearchSearchResponse> =
        localComplete
          ? {
              status: 'fulfilled',
              value: {
                sources: [],
                stages: [
                  {
                    key: 'exa',
                    label: '外部搜索补充',
                    status: 'skipped',
                    detail:
                      '本地结构化数据已覆盖所需地区、时间和指标，无需联网。',
                  },
                ],
                answer: '',
                usedExa: false,
                exaConfigured: false,
              } as unknown as ResearchSearchResponse,
            }
          : await searchExternal(localGaps);
      mark('branches', branchesStartedAt);
      const knowledge =
        knowledgeBranch.status === 'fulfilled' ? knowledgeBranch.value : null;
      const external =
        externalBranch.status === 'fulfilled' ? externalBranch.value : null;
      if (!knowledge && !external) {
        throw this.branchError(knowledgeBranch, externalBranch);
      }
      const knowledgeStages = knowledge?.stages ?? [
        this.failedStage('knowledge', knowledgeBranch),
      ];
      const externalStages = external?.stages ?? [
        this.failedStage('exa', externalBranch),
      ];
      const summarizeStartedAt = Date.now();
      await reportResearchProgress({
        stage: 'writing',
        message: '正在汇总证据并整理中文回答',
      });
      const merged = {
        ...(knowledge ?? external),
        mode: 'mixed',
        filters: normalizeFilters(filters),
        ...(model ? { model } : {}),
        usedExa: external?.usedExa ?? false,
        exaConfigured: external?.exaConfigured ?? false,
        matchedLocally: knowledge?.matchedLocally ?? false,
        sources: sortResearchSources([
          ...(knowledge?.sources ?? []),
          ...(external?.sources ?? []),
        ]),
        stages: [
          ...knowledgeStages.map((stage) => ({
            ...stage,
            detail: `[知识库分支] ${stage.detail}`,
          })),
          ...externalStages.map((stage) => ({
            ...stage,
            detail: `[Exa 分支] ${stage.detail}`,
          })),
        ],
        answer:
          knowledge?.sources.length || external?.sources.length
            ? await this.summarizeMixedAnswer(
                query,
                knowledge?.answer ?? '',
                external?.answer ?? '',
              )
            : '暂无足够内部或外部证据回答该问题。',
      } as ResearchSearchResponse;
      merged.dataStatus = buildResearchDataStatus(merged.sources, merged.stages);
      mark('summarizeMixedAnswer', summarizeStartedAt);
      const persistStartedAt = Date.now();
      const runId = await this.repository.createRun({
        query,
        fingerprint: this.mixedFingerprint(query, filters, userId),
        filters: normalizeFilters(filters),
        userId,
      });
      await this.repository.completeRun({
        id: runId,
        matchedLocally: merged.matchedLocally,
        usedExa: merged.usedExa,
        sourceIds: merged.sources.map((source) => source.id),
        sourceScores: Object.fromEntries(
          merged.sources
            .filter((source) => source.score !== undefined)
            .map((source) => [source.id, source.score!]),
        ),
        cacheExpiresAt: new Date(Date.now() + 3600_000),
        reportMarkdown: merged.answer,
        resultJson: { ...merged, runId },
      });
      result = { ...merged, runId };
      mark('persistRun', persistStartedAt);
    }

    if (!result.dataStatus)
      result.dataStatus = buildResearchDataStatus(result.sources, result.stages);

    // Neither cache nor notifications are part of the user-visible search
    // critical path. They must not consume the frontend timeout budget.
    void this.writeCachedResult(cacheKey, result);
    void this.notifications.reportReady(userId, query);
    mark('responseReady', startedAt);
    return result;
  }

  private async searchWpp2024(
    userId: string,
    query: string,
    filters: ResearchFilters,
    model: string | undefined,
    retrieved: NonNullable<
      Awaited<ReturnType<UnWppDataService['retrieveQuerySource']>>
    >,
    cacheKey: string,
    jobId?: string,
  ): Promise<ResearchSearchResponse> {
    const { scope, source } = retrieved;
    const rows = source.structuredData as Array<Record<string, unknown>>;
    const expectedRows =
      scope.countries.length * scope.years.length * scope.metrics.length;
    if (rows.length !== expectedRows)
      throw new ServiceUnavailableException(
        `联合国 WPP 2024 数据不完整：当前读取 ${rows.length}/${expectedRows} 条，未返回不完整结果。`,
      );

    const countries = scope.countries.map((country) => country.name);
    const years = scope.years.map(Number);
    const firstYear = years[0]!;
    const lastYear = years.at(-1)!;
    const estimateYears = years.filter((year) => year <= 2023);
    const projectionYears = years.filter((year) => year >= 2024);
    const periodNotes = [
      estimateYears.length
        ? `${estimateYears[0]}—${estimateYears.at(-1)} 年为估计值`
        : '',
      projectionYears.length
        ? `${projectionYears[0]}—${projectionYears.at(-1)} 年为中方案预测`
        : '',
    ].filter(Boolean);
    const title = `联合国 WPP 2024 年度数据（${countries.join('、')}，${firstYear}—${lastYear}）`;
    const sourceSnapshotId = `wpp2024-${createHash('sha256')
      .update(
        JSON.stringify([
          userId,
          scope.countries.map((country) => country.code),
          scope.years,
          scope.metrics.map((metric) => metric.code),
        ]),
      )
      .digest('hex')
      .slice(0, 40)}`;
    const persistedSource = await this.repository.createSource(
      {
        title,
        origin: 'local',
        storageType: 'structured',
        mimeType: 'application/json',
        textContent: rows
          .map(
            (row) =>
              `${row.country} ${row.year} ${row.indicator} ${row.value} ${row.unit}`,
          )
          .join('\n'),
        searchText: `${title}\n${query}\n${scope.metrics.map((metric) => metric.name).join(' ')}`,
        structuredData: rows,
        metadata: {
          analysisProvider: 'un-wpp-2024',
          officialDataUrl: WPP_2024_URL,
          revision: 'WPP 2024',
          contentMode: 'structured',
          description:
            '联合国 WPP 2024 官方年度数据；2023 年及以前为估计值，2024 年起为中方案预测。',
          dataOwner: userId,
          isPublic: false,
        },
        recordCount: rows.length,
      },
      sourceSnapshotId,
    );
    const runId = await this.repository.createRun({
      id: jobId ? `wpp-${jobId}` : undefined,
      query,
      fingerprint: createHash('sha256').update(cacheKey).digest('hex'),
      filters,
      userId,
    });
    const response: ResearchSearchResponse = {
      runId,
      query,
      mode: 'mixed',
      filters,
      ...(model ? { model } : {}),
      matchedLocally: true,
      usedExa: false,
      exaConfigured: this.external.getStatus().externalSearch,
      cacheHit: false,
      cachedAt: null,
      plan: {
        countries,
        regions: [],
        entities: countries,
        indicators: scope.metrics.map((metric) => metric.name),
        timeRanges: [`${firstYear}-${lastYear}`],
        sources: [WPP_2024_URL],
        intent: 'lookup',
        confidence: 1,
        explanation:
          '已识别联合国 WPP 2024 年度人口预测需求，直接读取官方结构化数据。',
      },
      sources: [
        {
          ...toResearchSourceResponse(persistedSource),
          sourceUrl: WPP_2024_URL,
        },
      ],
      stages: [
        {
          key: 'plan',
          label: '年度数据需求',
          status: 'completed',
          detail: `已识别 ${countries.length} 个国家、${scope.years.length} 年和 ${scope.metrics.length} 项指标。`,
        },
        {
          key: 'database',
          label: '联合国 WPP 2024 官方数据',
          status: 'completed',
          detail: `已读取并校验 ${rows.length} 条年度观测，覆盖 ${firstYear}—${lastYear} 年。`,
        },
      ],
      answer: `已从联合国 WPP 2024 官方年度数据读取 ${rows.length} 条观测，覆盖 ${countries.join('、')} ${firstYear}—${lastYear} 年。${periodNotes.join('；')}。“移民人口”按官方净迁移人数口径。`,
      dataStatus: {
        status: 'ready',
        structuredSourceCount: 1,
        structuredRecordCount: rows.length,
        reasons: [],
      },
    };
    await this.repository.completeRun({
      id: runId,
      matchedLocally: true,
      usedExa: false,
      sourceIds: [persistedSource.id],
      sourceScores: {},
      cacheExpiresAt: new Date(
        Date.now() + this.retrievalCacheTtlSeconds * 1000,
      ),
      reportMarkdown: response.answer,
      resultJson: response,
    });
    void this.writeCachedResult(cacheKey, response);
    void this.notifications.reportReady(userId, query);
    return response;
  }

  private validateAnnualRequest(
    mode: ResearchSearchMode,
    filters: Partial<ResearchFilters> | undefined,
    input: AnnualRequirements,
  ) {
    const parsed = annualRequirementsSchema.safeParse(input);
    if (
      !parsed.success ||
      mode !== 'mixed' ||
      Object.values(filters ?? {}).some((value) => value?.length)
    )
      throw new BadRequestException(
        '年度需求无效，或同时设置了筛选条件。请确认需求范围后重试。',
      );
    const scope = parsed.data;
    if (
      scope.entities.some((entity) =>
        scope.metrics.some(
          (metric) => entity.kind !== annualMetricEntityKind(metric),
        ),
      ) ||
      (scope.metrics.includes('regional_goods_trade_to_gdp') &&
        !(
          scope.metrics.includes('regional_gdp_current_cny') &&
          scope.metrics.includes('regional_goods_trade_total')
        ))
    )
      throw new BadRequestException(
        '请检查实体类型与指标，计算比值需同时选择 GDP 和货物进出口总额。',
      );
    const entities = scope.entities.map((entity) => {
      if (entity.kind === 'country') {
        const code = countryCode(entity.code) ?? countryCode(entity.name);
        if (code) return { ...entity, code, name: countryChineseName(code) };
      } else {
        const name = canonicalQueryRegion(entity.name);
        if (name) return { ...entity, code: name, name };
      }
      throw new BadRequestException(
        `未识别年度需求中的实体「${entity.name}」。`,
      );
    });
    if (new Set(entities.map((entity) => entity.code)).size !== entities.length)
      throw new BadRequestException('年度需求中包含重复实体。');
    if (
      scope.sources.some((source) => {
        const url = new URL(source);
        return (
          !['http:', 'https:'].includes(url.protocol) ||
          !!url.username ||
          !!url.password ||
          !!url.port
        );
      })
    )
      throw new BadRequestException(
        '年度需求来源须为公开 HTTP 或 HTTPS 地址。',
      );
    return {
      ...scope,
      entities,
      years: [...new Set(scope.years)].sort((a, b) => a - b),
      metrics: [...new Set(scope.metrics)],
    };
  }

  private async searchAnnual(
    userId: string,
    query: string,
    filters: ResearchFilters,
    scope: AnnualRequirements,
    fingerprint: string,
    model?: string,
    jobId?: string,
    planSupplementalSources?: () => Promise<ResearchSourcePlan | undefined>,
  ): Promise<ResearchSearchResponse> {
    const service = this.annualResearch!;
    const id = jobId ? `annual-${jobId}` : undefined;
    const scopeFingerprint = createHash('sha256')
      .update(JSON.stringify([fingerprint, scope]))
      .digest('hex');
    const checkpoint = id
      ? `search:annual-retrieval:v1:${id}:${scopeFingerprint}`
      : undefined;
    const runId = await this.repository.createRun({
      id,
      query,
      fingerprint: scopeFingerprint,
      filters,
      userId,
    });
    try {
      let stored:
        Awaited<ReturnType<AnnualResearchService['retrieve']>> | undefined;
      if (checkpoint) {
        try {
          const saved = await this.redis.get(checkpoint);
          if (saved) stored = JSON.parse(saved) as typeof stored;
        } catch {
          this.logger.warn(
            `Annual retrieval checkpoint unavailable for ${runId}`,
          );
        }
      }
      const retrieved =
        stored ??
        (await service.retrieve(userId, scope, planSupplementalSources));
      if (checkpoint && !stored) {
        await this.redis
          .set(checkpoint, JSON.stringify(retrieved), this.searchJobTtlSeconds)
          .catch(() =>
            this.logger.warn(
              `Annual retrieval checkpoint could not be saved for ${runId}`,
            ),
          );
      }
      const { coverage, observations, sources, trace } = retrieved;
      const snapshot = await service.saveObservations(
        userId,
        scope,
        observations,
      );
      const relationships = annualRelationshipQuery.test(query)
        ? describeAnnualRelationship(scope, observations)
        : [];
      const officialGroup = officialCountryGroup(query);
      const group =
        officialGroup &&
        officialGroup.countryCodes.length === scope.entities.length &&
        scope.entities.every(
          (entity) =>
            entity.kind === 'country' &&
            officialGroup.countryCodes.includes(entity.code),
        )
          ? officialGroup.group
          : undefined;
      const answer = [
        `已核验 ${coverage.verified} / ${coverage.expected} 项年度数据。各年份的数值、来源与缺口见年度覆盖。`,
        ...(observations.some(
          (row) =>
            row.citation &&
            'periodSelection' in row.citation &&
            row.citation.periodSelection === 'Q4_year_end',
        )
          ? [
              '外债补充来源为世界银行 QEDS SDDS：使用各年第四季度末的全经济体外债总额（美元）。原始频率为季度，本次按年末余额比较，未对季度求和或平均。',
            ]
          : []),
        ...(observations.some(
          (row) =>
            row.citation &&
            'evidence' in row.citation &&
            row.citation.evidence &&
            typeof row.citation.evidence === 'object' &&
            'periodSelection' in row.citation.evidence &&
            row.citation.evidence.periodSelection === 'year_end_stock',
        )
          ? [
              '部分存量指标由模型识别原始季度/月度字段并选取年末余额；各项保留原始期间与单元格引用，未对季度求和或平均。',
            ]
          : []),
        ...(group ? [`${group.basis}，包括${group.members.join('、')}。`] : []),
        ...relationships,
        ...(relationships.length
          ? ['长期共同趋势会影响水平相关性。因果关系需要另外验证。']
          : []),
      ].join('\n\n');
      const published = service.toSources(
        snapshot ? [snapshot, ...sources] : sources,
      );
      const usedExa = trace.rounds.some((round) => round.queries.length > 0);
      const result: ResearchSearchResponse = {
        runId,
        query,
        mode: 'mixed',
        filters,
        model,
        requirements: scope,
        coverage,
        retrievalTrace: trace,
        cacheHit: false,
        cachedAt: null,
        usedExa,
        exaConfigured: usedExa,
        matchedLocally: (trace.rounds[0]?.hits ?? 0) > 0,
        answer,
        sources: published,
        plan: {
          ...(group ? { entityGroups: [group] } : {}),
          countries: scope.entities
            .filter((item) => item.kind === 'country')
            .map((item) => item.name),
          regions: scope.entities
            .filter((item) => item.kind === 'region')
            .map((item) => item.name),
          entities: scope.entities.map((item) => item.name),
          timeRanges: scope.years.map(String),
          indicators: scope.metrics.map((metric) => annualMetricLabels[metric]),
          sources: scope.sources,
          confidence: 1,
          intent: 'lookup',
          explanation: '按明确的年度、实体、指标和来源范围取数。',
        },
        stages: [
          {
            key: 'plan',
            label: '年度数据需求',
            status: 'completed',
            detail: '已按实体、年度和指标展开查询范围。',
          },
          {
            key: 'database',
            label: '年度数据核验',
            status: 'completed',
            detail: answer,
          },
        ],
        dataStatus: {
          status: observations.length === coverage.expected ? 'ready' : 'partial',
          structuredSourceCount: sources.length,
          structuredRecordCount: observations.length,
          reasons: coverage.cells
            .filter((cell) => cell.status !== 'verified')
            .slice(0, 5)
            .map((cell) => `${cell.entity} ${cell.year} ${cell.metric}：${cell.status}`),
        },
      };
      await this.repository.completeRun({
        id: runId,
        matchedLocally: result.matchedLocally,
        usedExa,
        sourceIds: published.map((source) => source.id),
        sourceScores: {},
        cacheExpiresAt: new Date(
          Date.now() + this.retrievalCacheTtlSeconds * 1000,
        ),
        reportMarkdown: answer,
        resultJson: result,
      });
      if (checkpoint) await this.redis.del(checkpoint).catch(() => undefined);
      return result;
    } catch (error) {
      await this.repository
        .failRun(runId, error instanceof Error ? error.message : String(error))
        .catch(() => undefined);
      throw error;
    }
  }

  private async summarizeMixedAnswer(
    query: string,
    knowledge: string,
    external: string,
  ) {
    try {
      return await this.aiQuery.summarizeBranchAnswers(
        query,
        knowledge,
        external,
      );
    } catch {
      return '已检索到相关资料，但暂未完成答案合成。请先查看来源原文，或稍后重试生成回答。';
    }
  }

  private failedStage(
    branch: 'knowledge' | 'exa',
    outcome: PromiseSettledResult<ResearchSearchResponse>,
  ): ResearchStage {
    const message =
      outcome.status === 'rejected' && outcome.reason instanceof Error
        ? outcome.reason.message
        : '分支未返回结果。';
    return {
      key: branch === 'exa' ? 'exa' : 'vector',
      label: branch === 'exa' ? '外部搜索补充' : '知识库检索',
      status: 'failed',
      reasonCode: 'RETRIEVAL_FAILED',
      detail: message,
    };
  }

  private branchError(
    knowledge: PromiseSettledResult<ResearchSearchResponse>,
    external: PromiseSettledResult<ResearchSearchResponse>,
  ) {
    const messages = [knowledge, external]
      .filter(
        (item): item is PromiseRejectedResult => item.status === 'rejected',
      )
      .map((item) =>
        item.reason instanceof Error
          ? item.reason.message
          : String(item.reason),
      );
    return new Error(`知识库与 Exa 搜索均失败：${messages.join('；')}`);
  }

  history(userId: string) {
    return this.repository.listUserRuns(userId);
  }

  deleteHistory(userId: string, runId: string) {
    return this.repository.deleteUserRun(userId, runId);
  }

  async getFilePreview(userId: string, sourceId: string, _apiBaseUrl: string) {
    const source = await this.repository.getSourceById(sourceId);
    if (!source) throw new NotFoundException('该来源没有可预览的原始文件。');

    // Exa / external pages often set X-Frame-Options, so iframe embed fails in
    // the web app even though the URL opens fine in a normal browser tab.
    // Hydrate full text (Exa Contents → direct HTTP) and return a document pane.
    if (source.origin === 'exa') {
      const [hydrated] = await this.exaContent.ensureFullText([source]);
      const text = (hydrated?.textContent ?? source.textContent ?? '').trim();
      if (
        !text ||
        hydrated?.metadata?.extractionUnavailable ||
        isLowQualityPageText(source.title, text)
      ) {
        throw new NotFoundException(
          '未能获取该网页正文，请使用「在新窗口打开原文」。',
        );
      }
      const truncated = text.length > EXA_PREVIEW_MAX_CHARS;
      return {
        kind: 'document' as const,
        fileName: `${source.title || 'exa-source'}.txt`,
        text: truncated ? text.slice(0, EXA_PREVIEW_MAX_CHARS) : text,
        truncated,
        sourceUrl: source.sourceUrl ?? undefined,
      };
    }

    const knowledgeItemId =
      typeof source.metadata?.knowledgeItemId === 'string'
        ? source.metadata.knowledgeItemId
        : null;
    if (!knowledgeItemId)
      throw new NotFoundException('该来源没有可预览的原始文件。');
    const accessible =
      await this.accessScope.resolveAccessibleKnowledgeIds(userId);
    if (!accessible.has(knowledgeItemId))
      throw new ForbiddenException('无权预览该知识库文件。');
    const item = await this.prisma.knowledgeItem.findFirst({
      where: { id: knowledgeItemId, deletedAt: null },
      select: { fileKey: true, fileName: true, mimeType: true },
    });
    if (!item?.fileKey || !item.fileName)
      throw new NotFoundException('知识库原始文件不存在。');

    const isPdf =
      item.mimeType === 'application/pdf' ||
      item.fileName.toLowerCase().endsWith('.pdf');
    if (isPdf) {
      return {
        kind: 'pdf' as const,
        fileName: item.fileName,
        mimeType: 'application/pdf' as const,
        sourceUrl: await this.minio.createPresignedGetUrl(item.fileKey),
      };
    }

    return buildDatasetFilePreview(
      await this.minio.getObject(item.fileKey),
      item.fileName,
    );
  }

  async getPreviewFile(sourceId: string, expiresAt: number, token: string) {
    if (
      !Number.isSafeInteger(expiresAt) ||
      expiresAt < Date.now() ||
      !this.verifyFileToken(sourceId, expiresAt, token)
    )
      throw new ForbiddenException('预览链接已失效。');
    const source = await this.repository.getSourceById(sourceId);
    const knowledgeItemId =
      typeof source?.metadata?.knowledgeItemId === 'string'
        ? source.metadata.knowledgeItemId
        : null;
    if (!knowledgeItemId) throw new NotFoundException('原始文件不存在。');
    const item = await this.prisma.knowledgeItem.findFirst({
      where: { id: knowledgeItemId, deletedAt: null },
      select: { fileKey: true, fileName: true, mimeType: true },
    });
    if (!item?.fileKey || !item.fileName)
      throw new NotFoundException('原始文件不存在。');
    return {
      buffer: await this.minio.getObject(item.fileKey),
      fileName: item.fileName,
      mimeType: item.mimeType || 'application/octet-stream',
    };
  }

  private signFileToken(sourceId: string, expiresAt: number) {
    return createHmac('sha256', this.config.getOrThrow<string>('JWT_SECRET'))
      .update(`${sourceId}.${expiresAt}`)
      .digest('hex');
  }
  private verifyFileToken(sourceId: string, expiresAt: number, token: string) {
    const expected = this.signFileToken(sourceId, expiresAt);
    return (
      token.length === expected.length &&
      timingSafeEqual(Buffer.from(token), Buffer.from(expected))
    );
  }

  private mixedFingerprint(
    query: string,
    filters: Partial<ResearchFilters> | undefined,
    userId: string,
  ) {
    const normalized = normalizeFilters(filters);
    return createHash('sha256')
      .update(
        JSON.stringify({
          scope: 'mixed-search',
          userId,
          query: query.replace(/\s+/g, ' ').trim().toLowerCase(),
          filters: Object.fromEntries(
            Object.entries(normalized).map(([key, values]) => [
              key,
              [...new Set(values)].sort(),
            ]),
          ),
        }),
      )
      .digest('hex');
  }

  private cacheKey(
    userId: string,
    query: string,
    filters: Partial<ResearchFilters> | undefined,
    mode: ResearchSearchMode,
    model?: string,
  ) {
    return (
      this.mixedFingerprint(query, filters, userId) +
      `:${mode}:${model ?? 'default'}` +
      (mode === 'mixed' ? ':coverage-fallback-v2' : '') +
      (entityGroupName(query) ? ':country-groups-v1' : '')
    );
  }

  private async readCachedResult(
    key: string,
  ): Promise<ResearchSearchResponse | null> {
    try {
      const raw = await this.redis.get(`search:result:v12:${key}`);
      const result = raw ? (JSON.parse(raw) as ResearchSearchResponse) : null;
      return result?.sources?.length ? result : null;
    } catch {
      return null;
    }
  }

  private async writeCachedResult(
    key: string,
    result: ResearchSearchResponse,
  ): Promise<void> {
    try {
      await this.redis.set(
        `search:result:v12:${key}`,
        JSON.stringify(result),
        this.retrievalCacheTtlSeconds,
      );
    } catch {
      // Cache is an optimization; a Redis outage must not fail a search.
    }
  }
}
