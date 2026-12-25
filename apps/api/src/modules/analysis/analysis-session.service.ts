import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  UnWppDataService,
  isWppSource,
} from '../../research/un-wpp-data.service';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import ExcelJS from 'exceljs';
import { RESEARCH_NUMBER_EXCEL_FORMAT } from '@agent/contracts';
import { StructuredDataStore } from '../../research/structured-data-store';
import {
  collectDisplayNames,
  localizeDisplayNames,
} from './display-name-localization';
import { inferQueryCountries } from '../../common/utils/query-countries';
import {
  AnalysisSessionStatus,
  CommonStatus,
  Prisma,
  ResearchRunStatus,
} from '@prisma/client';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { ResearchRepository } from '../../research/research.repository';
import {
  ExaContentHydrationService,
  isLowQualityPageText,
  isTitleOnly,
} from '../../research/exa-content-hydration.service';
import type { SourceEntity } from '../../research/research.types';
import { KnowledgeAccessScopeService } from '../knowledge/knowledge-access-scope.service';
import type {
  CreateAnalysisSessionDto,
  AnalysisReportEditDto,
} from './dto/analysis-session.dto';
import { DeepSeekChatService } from '../../infrastructure/ai/deepseek-chat.service';
import type { LlmExtractionTrace } from '../../infrastructure/ai/deepseek-chat.service';
import type {
  AnalysisPresentation,
  AnalysisVisualReport,
  AnnualCoverage,
  AnnualRequirements,
  ResearchTableMapping,
} from '@agent/contracts';
import {
  annualCoverageSchema,
  annualMetricLabels,
  annualRequirementsSchema,
  researchTableMappingSchema,
} from '@agent/contracts';
import {
  researchEntityKey,
  requestedStructuredMetrics,
  scopeStructuredSource,
  checkStructuredCoverage,
  selectScopedRows,
} from '../../research/structured-coverage';
import {
  buildVisualDatasets,
  buildVisualReport,
  validatePresentation,
} from './analysis-visualization';
import {
  selectIndicatorsForExtraction,
  inferQueryDimensionHints,
} from './indicator-query-rank';
import { buildResearchQueryPlanLite } from '../search/research-query-plan';
import {
  BEA_STATE_GDP_URL,
  scopeBeaStateGdpGrowthPlan,
} from '../../research/bea-state-gdp';
import {
  scopeUnWupUrbanizationPlan,
  UN_WUP_URBANIZATION_FORMAT,
} from '../../research/un-wup-urbanization';
import type { ResearchQueryPlan } from '../search/research-query-plan';
import { metricTranslationKey } from '../search/research-metric-aliases';
import {
  explicitYearRangePeriods,
  periodsFromRecentYearPhrase,
  sortYearStrings,
} from '../../common/utils/recent-years';
import { writeLlmExtractionTraces } from './llm-extraction-trace.store';
import {
  browsableExternalUrl,
  publicResearchWebsite,
} from '../../common/utils/external-search-domain';
import { normalizeObservationUnits } from './unit-normalize';
import { extractNominalGdpFallback } from '../../infrastructure/ai/gdp-text-fallback';
import { WorldBankDataService } from '../../research/world-bank-data.service';
import { OurWorldInDataService } from '../../research/our-world-in-data.service';
import { SiteDataDiscoveryService } from '../../research/site-data-discovery.service';

type AnalysisRow = Record<string, unknown> & {
  __source: string;
  __sourceId: string;
  __indicators?: Array<{
    id: string;
    code: string;
    name: string;
    field: string;
    unit: string;
  }>;
};

/** One canonical metric observation. A source may produce any number of these. */
type AnalysisObservation = {
  sourceId: string;
  source: string;
  indicatorId: string;
  indicatorCode: string;
  indicatorName: string;
  value: number | null;
  originalValue: unknown;
  originalUnit?: string;
  unit: string;
  normalizedValue?: number | null;
  normalizationStatus?: 'same' | 'converted' | 'unknown';
  period?: string;
  entity?: string;
  category?: string;
  citation: {
    rowIndex: number;
    field: string;
    evidence?: unknown;
  };
};

type AnalysisSummaryRow = {
  key: string;
  indicatorId: string;
  indicatorCode: string;
  indicatorName: string;
  unit: string;
  category?: string;
  entity?: string;
  period?: string;
  value: number | null;
  observationCount: number;
  sourceCount: number;
  duplicateCount: number;
  conflict: boolean;
  sourceIds: string[];
};

type SourceSummary = {
  id: string;
  title: string;
  origin: SourceEntity['origin'];
  capability: 'structured' | 'extractable' | 'reference-only';
  rowCount: number;
  observationCount: number;
  indicatorNames: string[];
  message: string;
};

type IndicatorOption = {
  id: string;
  code: string;
  name: string;
  unit: string;
  definition: string;
  mappedSourceIds: string[];
};

const ANALYSIS_PIPELINE_VERSION = 19;

type AnalysisResult = {
  coverage?: AnnualCoverage;
  tableMapping?: ResearchTableMapping;
  tableMappingSourceVersion?: string;
  displayTranslations?: Record<string, string>;
  pipelineVersion?: number;
  runId?: string;
  presentation?: AnalysisPresentation;
  visualReport?: AnalysisVisualReport;
  query: string;
  status: 'ready' | 'partial';
  selectedSourceIds: string[];
  preferredIndicatorIds: string[];
  /** Dimensions inferred from the research question (not from page text). */
  queryDimensions: {
    entities: string[];
    periods: string[];
    preferredIndicatorCodes: string[];
  };
  sources: SourceSummary[];
  availableIndicators: IndicatorOption[];
  rows: AnalysisRow[];
  observations: AnalysisObservation[];
  summary: AnalysisSummaryRow[];
  llmSummary?: string;
  warnings: string[];
  /** Dev/debug: full prompts + document excerpts sent to the extraction model. */
  llmExtractionTraces?: LlmExtractionTrace[];
};

function isUsableObservation(item: AnalysisObservation) {
  return (
    item.normalizationStatus !== 'unknown' &&
    Number.isFinite(item.normalizedValue ?? item.value)
  );
}

// Annual snapshots and manual mappings have their own interpretation of the data.
function reextractionReason(result: Partial<AnalysisResult>) {
  if (result.coverage || result.tableMapping) return undefined;
  if (!result.observations?.some(isUsableObservation)) return 'empty';
  if (result.pipelineVersion !== ANALYSIS_PIPELINE_VERSION) return 'outdated';
}

function reextractionFor(
  result: Partial<AnalysisResult>,
  sessionId: string,
  sourceIds: string[],
  indicatorIds: string[],
) {
  const reason = reextractionReason(result);
  if (!reason || !result.runId || !result.query || !sourceIds.length)
    return undefined;
  return {
    reason,
    input: {
      reextractFromSessionId: sessionId,
      runId: result.runId,
      query: result.query,
      sourceIds,
      ...(indicatorIds.length ? { indicatorIds } : {}),
    },
  };
}

/** Builds a persisted, server-validated analysis context from selected search sources. */
@Injectable()
export class AnalysisSessionService {
  private readonly logger = new Logger(AnalysisSessionService.name);
  private readonly structuredStore: StructuredDataStore;

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: ResearchRepository,
    private readonly accessScope: KnowledgeAccessScopeService,
    private readonly chat: DeepSeekChatService,
    private readonly exaContent: ExaContentHydrationService,
    private readonly worldBank: WorldBankDataService,
    private readonly unWpp: UnWppDataService = new UnWppDataService(),
    private readonly ourWorldInData: OurWorldInDataService = new OurWorldInDataService(),
    private readonly siteDataDiscovery?: SiteDataDiscoveryService,
  ) {
    this.structuredStore = new StructuredDataStore(
      undefined,
      undefined,
      (message) => this.logger.warn(message),
      prisma,
    );
  }

  async create(userId: string, dto: CreateAnalysisSessionDto) {
    const startedAt = Date.now();
    const analysisTrace = `analysis=${dto.runId ?? 'unknown'} user=${userId}`;
    const logStage = (stage: string, extra = '') => {
      this.logger.log(
        `analysis_timing ${analysisTrace} phase=${stage} elapsedMs=${Date.now() - startedAt}${extra ? ` ${extra}` : ''}`,
      );
    };
    logStage('start', `requestedSources=${dto.sourceIds?.length ?? 0}`);
    const sourceIds = uniqueIds(dto.sourceIds);
    if (sourceIds.length === 0) {
      throw new BadRequestException('请至少选择一个来源生成数据分析表。');
    }
    if (sourceIds.length > 100) {
      throw new BadRequestException('单次分析最多选择 100 个来源。');
    }

    const run = await this.prisma.researchRun.findFirst({
      where: { id: dto.runId, userId, status: ResearchRunStatus.COMPLETED },
      select: { query: true, sourceIds: true, filters: true, resultJson: true },
    });
    if (!run) throw new NotFoundException('未找到本人的已完成检索记录。');

    const runSourceIds = jsonStringArray(run.sourceIds);
    if (sourceIds.some((id) => !runSourceIds.includes(id))) {
      throw new ForbiddenException('所选来源不属于本次检索结果。');
    }

    if (dto.reextractFromSessionId) {
      const original = await this.readSession(
        userId,
        dto.reextractFromSessionId,
      );
      const input = original.reextraction?.input;
      if (
        !input ||
        dto.tableMapping ||
        dto.runId !== input.runId ||
        dto.query.trim() !== input.query ||
        !isDeepStrictEqual(dto.sourceIds, input.sourceIds) ||
        !isDeepStrictEqual(dto.indicatorIds ?? [], input.indicatorIds ?? [])
      )
        throw new BadRequestException(
          '请按原分析会话的检索条件和选择重新提取。',
        );
    }

    const sources = await this.repository.getSourcesByIds(sourceIds);
    if (sources.length !== sourceIds.length) {
      throw new NotFoundException('部分已选来源已失效，请重新检索。');
    }
    await this.assertKnowledgeAccess(userId, sources);
    const mapping = dto.tableMapping
      ? researchTableMappingSchema.safeParse(dto.tableMapping)
      : undefined;
    if (
      mapping &&
      (!mapping.success || !sourceIds.includes(mapping.data.sourceId))
    )
      throw new BadRequestException('表格映射无效，或来源未被选中。');
    const selectedSources = mapping?.success
      ? sources.map((source) =>
          source.id === mapping.data.sourceId
            ? applyResearchTableMapping(source, mapping.data)
            : source,
        )
      : sources;

    const indicatorIds = uniqueIds(dto.indicatorIds ?? []).sort();
    const existing =
      mapping || dto.reextractFromSessionId
        ? null
        : await this.prisma.analysisSession.findFirst({
            where: {
              userId,
              selectedSourceIds: { equals: sourceIds },
              selectedIndicatorIds: { equals: indicatorIds },
              AND: [
                { resultJson: { path: ['runId'], equals: dto.runId } },
                { resultJson: { path: ['query'], equals: dto.query.trim() } },
              ],
            },
            orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
            select: { id: true, createdAt: true, resultJson: true },
          });
    if (existing?.resultJson && typeof existing.resultJson === 'object') {
      const result = existing.resultJson as unknown as AnalysisResult;
      if (
        !result.tableMapping &&
        !result.coverage &&
        result.status === 'ready' &&
        !reextractionReason(result)
      )
        return {
          id: existing.id,
          createdAt: existing.createdAt.toISOString(),
          ...result,
          visualDatasets: buildVisualDatasets(result),
        };
    }

    const hydrateStartedAt = Date.now();
    const stored = run.resultJson as Record<string, unknown> | null;
    const annualScope = annualRequirementsSchema.safeParse(
      stored?.requirements,
    );
    const annualCoverage = annualCoverageSchema.safeParse(stored?.coverage);
    const annual = annualScope.success && annualCoverage.success;
    if (annual && mapping)
      throw new BadRequestException(
        '手动字段映射用于普通表格分析。年度已核验数据保留原始口径。',
      );
    const context = searchContext(run.filters, run.resultJson);
    const queryPlan = scopeUnWupUrbanizationPlan(
      scopeBeaStateGdpGrowthPlan(
        withSavedResearchSemantics(
          buildResearchQueryPlanLite(dto.query.trim(), context),
          selectedSources,
          searchContext(run.filters, {}).indicators,
        ),
        searchContext(run.filters, {}),
      ),
    );
    const scopedSources = annual
      ? selectedSources
      : selectedSources.flatMap((source) =>
          source.id ===
            (mapping?.success ? mapping.data.sourceId : undefined) ||
          source.origin === 'upload' ||
          // Annual snapshots were already verified and scoped when the search
          // run created them. The lightweight re-analysis plan has no semantic
          // metric resolution, so applying its label filter here can discard
          // every row when a canonical code and the user's wording differ.
          source.metadata?.annualSnapshot === true
            ? [source]
            : scopeStructuredSource(source, queryPlan),
        );
    const hydratedSources = annual
      ? scopedSources
      : await this.exaContent.ensureFullText(scopedSources);
    logStage(
      'ensureFullText',
      `stageMs=${Date.now() - hydrateStartedAt} sources=${sources.length}`,
    );
    const prepareStartedAt = Date.now();
    const result = annual
      ? this.prepareAnnual(
          dto.query.trim(),
          hydratedSources,
          annualScope.data,
          annualCoverage.data,
          dto.indicatorIds,
        )
      : await this.prepare(
          dto.query.trim(),
          hydratedSources,
          dto.indicatorIds,
          context,
          queryPlan,
        );
    logStage(
      'prepare',
      `stageMs=${Date.now() - prepareStartedAt} status=${result.status}`,
    );
    const persistStartedAt = Date.now();
    result.runId = dto.runId;
    if (mapping?.success) {
      result.tableMapping = mapping.data;
      const source = sources.find((item) => item.id === mapping.data.sourceId)!;
      result.tableMappingSourceVersion =
        typeof source.metadata?.checksum === 'string'
          ? source.metadata.checksum
          : createHash('sha256')
              .update(JSON.stringify(source.structuredData))
              .digest('hex');
    }
    const session = await this.prisma.analysisSession.create({
      data: {
        userId,
        query: dto.query.trim(),
        status:
          result.status === 'ready'
            ? AnalysisSessionStatus.READY
            : AnalysisSessionStatus.PARTIAL,
        selectedSourceIds: sourceIds,
        selectedIndicatorIds: indicatorIds,
        sourceSummary: result.sources as unknown as Prisma.InputJsonValue,
        resultJson: result as unknown as Prisma.InputJsonValue,
      },
    });
    logStage(
      'persist',
      `stageMs=${Date.now() - persistStartedAt} sessionId=${session.id}`,
    );
    logStage(
      'complete',
      `totalMs=${Date.now() - startedAt} sessionId=${session.id}`,
    );
    return {
      id: session.id,
      createdAt: session.createdAt.toISOString(),
      ...result,
      reextraction: reextractionFor(
        result,
        session.id,
        sourceIds,
        indicatorIds,
      ),
      visualDatasets: buildVisualDatasets(result),
    };
  }

  private prepareAnnual(
    query: string,
    sources: SourceEntity[],
    scope: AnnualRequirements,
    coverage: AnnualCoverage,
    requestedIndicatorIds?: string[],
  ): AnalysisResult {
    const rows: AnalysisRow[] = [];
    const observations: AnalysisObservation[] = [];
    const selected = new Set(requestedIndicatorIds);
    const indicators = new Map<string, IndicatorOption>();
    const summaries: SourceSummary[] = [];
    for (const source of sources) {
      const start = observations.length;
      if (
        source.metadata?.annualSnapshot === true &&
        Array.isArray(source.structuredData)
      ) {
        structuredValues(source.structuredData).forEach((row, rowIndex) => {
          if (
            row.verification !== 'verified' ||
            typeof row.value !== 'number' ||
            !Number.isFinite(row.value)
          )
            return;
          const metric = scope.metrics.find(
            (code) => code === row.indicatorCode,
          );
          if (
            !metric ||
            typeof row.unit !== 'string' ||
            !coverage.cells.some(
              (cell) =>
                cell.metric === metric &&
                cell.entity === row.entity &&
                cell.year === row.year &&
                cell.status === 'verified' &&
                cell.value === row.value &&
                cell.unit === row.unit,
            )
          )
            return;
          const id = `annual:${metric}:${row.unit}`;
          if (selected.size && !selected.has(id)) return;
          const name = annualMetricLabels[metric];
          const indicator = indicators.get(id);
          if (!indicator)
            indicators.set(id, {
              id,
              code: metric,
              name,
              unit: row.unit,
              definition: name,
              mappedSourceIds: [source.id],
            });
          else if (!indicator.mappedSourceIds.includes(source.id))
            indicator.mappedSourceIds.push(source.id);
          rows.push({ ...row, __source: source.title, __sourceId: source.id });
          observations.push({
            sourceId: source.id,
            source: source.title,
            indicatorId: id,
            indicatorCode: metric,
            indicatorName: name,
            value: row.value,
            originalValue: row.originalValue ?? row.value,
            originalUnit:
              typeof row.originalUnit === 'string'
                ? row.originalUnit
                : row.unit,
            unit: row.unit,
            period: String(row.year),
            entity: String(row.entity),
            normalizationStatus: 'same',
            normalizedValue: row.value,
            citation: { rowIndex, field: 'value' },
          });
        });
      }
      const included = observations.slice(start);
      summaries.push({
        id: source.id,
        title: source.title,
        origin: source.origin,
        capability: included.length ? 'structured' : 'reference-only',
        rowCount: included.length,
        observationCount: included.length,
        indicatorNames: [...new Set(included.map((row) => row.indicatorName))],
        message: included.length
          ? `使用检索已核验的 ${included.length} 条数值。`
          : '当前来源没有纳入年度核验的数值。',
      });
    }
    const selectedCells = coverage.cells.map((cell) => {
      if (
        cell.status !== 'verified' ||
        observations.some(
          (row) =>
            row.entity === cell.entity &&
            row.period === String(cell.year) &&
            row.indicatorCode === cell.metric &&
            row.value === cell.value &&
            row.unit === cell.unit,
        )
      )
        return cell;
      return {
        entity: cell.entity,
        year: cell.year,
        metric: cell.metric,
        status: 'missing' as const,
        sourceUrls: [],
      };
    });
    const verified = selectedCells.filter(
      (cell) => cell.status === 'verified',
    ).length;
    const selectedCoverage: AnnualCoverage = {
      cells: selectedCells,
      expected: coverage.expected,
      verified,
      status:
        verified === coverage.expected
          ? 'complete'
          : verified
            ? 'partial'
            : 'unavailable',
    };
    return {
      pipelineVersion: 14,
      query,
      status: selectedCoverage.status === 'complete' ? 'ready' : 'partial',
      coverage: selectedCoverage,
      selectedSourceIds: sources.map((source) => source.id),
      preferredIndicatorIds: [...indicators.keys()],
      queryDimensions: {
        entities: scope.entities.map((item) => item.name),
        periods: scope.years.map(String),
        preferredIndicatorCodes: scope.metrics,
      },
      sources: summaries,
      availableIndicators: [...indicators.values()],
      rows,
      observations,
      summary: summarizeObservations(observations),
      warnings:
        verified < coverage.expected
          ? [`所选来源覆盖 ${verified} / ${coverage.expected} 项，缺口留空。`]
          : [],
    };
  }

  async get(userId: string, id: string) {
    const result = await this.readSession(userId, id);
    return { ...result, visualDatasets: buildVisualDatasets(result) };
  }

  private async readSession(userId: string, id: string) {
    const session = await this.prisma.analysisSession.findFirst({
      where: { id, userId },
      select: {
        id: true,
        createdAt: true,
        resultJson: true,
        selectedSourceIds: true,
        selectedIndicatorIds: true,
      },
    });
    if (!session) throw new NotFoundException('分析会话不存在或无权访问。');
    if (!session.resultJson || typeof session.resultJson !== 'object') {
      throw new NotFoundException('分析会话结果不存在。');
    }
    const stored = session.resultJson as unknown as Partial<AnalysisResult>;
    const result = {
      ...stored,
      observations: Array.isArray(stored.observations)
        ? stored.observations
        : [],
      summary: Array.isArray(stored.summary) ? stored.summary : [],
    };
    return {
      ...result,
      id: session.id,
      createdAt: session.createdAt.toISOString(),
      // The result contains only sources remaining after scoping. A retry needs
      // the original selection, even if the previous filter removed every row.
      reextraction: reextractionFor(
        result,
        session.id,
        jsonStringArray(session.selectedSourceIds),
        jsonStringArray(session.selectedIndicatorIds),
      ),
    };
  }

  async recent(userId: string, runIds: string[]) {
    if (!runIds.length || runIds.length > 4)
      throw new BadRequestException('仅支持最近四条检索记录。');
    const sessions = await Promise.all(
      [...new Set(runIds)].map((runId) =>
        this.prisma.analysisSession.findFirst({
          where: { userId, resultJson: { path: ['runId'], equals: runId } },
          orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
          select: { id: true },
        }),
      ),
    );
    return Promise.all(
      sessions
        .filter((item): item is { id: string } => Boolean(item))
        .map((item) => this.get(userId, item.id)),
    );
  }

  async savePresentation(
    userId: string,
    id: string,
    presentation: AnalysisPresentation,
    generateReport = false,
  ) {
    const session = await this.get(userId, id);
    if (
      presentation.sourceIds?.some(
        (sourceId) => !session.selectedSourceIds?.includes(sourceId),
      )
    ) {
      throw new BadRequestException('筛选来源不属于当前分析会话。');
    }
    const scopedDatasets = presentation.sourceIds
      ? buildVisualDatasets({
          ...session,
          observations: session.observations.filter((item) =>
            presentation.sourceIds!.includes(item.sourceId),
          ),
        })
      : session.visualDatasets;
    const dataset = validatePresentation(scopedDatasets, presentation);
    let visualReport: AnalysisVisualReport | undefined = session.visualReport;
    if (generateReport) {
      visualReport = buildVisualReport(
        dataset,
        presentation,
        session.warnings,
        scopedDatasets.find(
          (item) => item.id === presentation.comparisonDatasetIds?.[0],
        ),
        {
          query: session.query,
          status: session.status,
          sources: (session.sources ?? [])
            .filter(
              (source) =>
                !presentation.sourceIds ||
                presentation.sourceIds.includes(source.id),
            )
            .map((source) => ({
              id: source.id,
              title: source.title,
              observationCount: source.observationCount,
            })),
        },
      );
    }
    const {
      id: _id,
      createdAt: _createdAt,
      visualDatasets: _datasets,
      visualReport: _previousReport,
      ...result
    } = session;
    delete result.reextraction;
    const next = {
      ...result,
      presentation,
      ...(visualReport ? { visualReport } : {}),
    };
    const saved = await this.prisma.analysisSession.updateMany({
      where: { id, userId },
      data: { resultJson: next as unknown as Prisma.InputJsonValue },
    });
    if (saved.count === 0)
      throw new NotFoundException('分析会话不存在或无权访问。');
    return { ...session, ...next, visualReport };
  }

  async editReport(userId: string, id: string, dto: AnalysisReportEditDto) {
    const session = await this.get(userId, id);
    const report = session.visualReport;
    if (!report) throw new BadRequestException('请先生成分析报告。');
    const datasets = report.presentation.sourceIds
      ? buildVisualDatasets({
          ...session,
          observations: session.observations.filter((item) =>
            report.presentation.sourceIds!.includes(item.sourceId),
          ),
        })
      : session.visualDatasets;
    const allowedIds = [
      report.presentation.datasetId,
      ...(report.presentation.comparisonDatasetIds ?? []),
    ];
    const primary = datasets.find(
      (item) => item.id === report.presentation.datasetId,
    );
    const periods =
      report.presentation.periods ??
      primary?.periods.slice(
        primary.periods.indexOf(report.presentation.startPeriod),
        primary.periods.indexOf(report.presentation.endPeriod) + 1,
      ) ??
      [];
    const keys = new Set<string>();
    for (const edit of dto.edits) {
      const key = JSON.stringify([edit.datasetId, edit.entity, edit.period]);
      if (
        !allowedIds.includes(edit.datasetId) ||
        !report.presentation.entities.includes(edit.entity) ||
        !periods.includes(edit.period) ||
        keys.has(key)
      )
        throw new BadRequestException('报告表格修改包含无效或重复的单元格。');
      keys.add(key);
    }
    const {
      id: _id,
      createdAt: _createdAt,
      visualDatasets: _datasets,
      ...result
    } = session;
    delete result.reextraction;
    const visualReport = {
      ...report,
      title: dto.title,
      sections: dto.sections,
      edits: dto.edits,
    };
    const saved = await this.prisma.analysisSession.updateMany({
      where: { id, userId },
      data: {
        resultJson: {
          ...result,
          visualReport,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    if (!saved.count) throw new NotFoundException('分析会话不存在或无权访问。');
    return { ...session, visualReport };
  }

  async exportXlsx(
    userId: string,
    id: string,
    requestedColumns?: string[],
    presentation?: AnalysisPresentation,
  ) {
    const session = await this.get(userId, id);
    let rows: Array<Record<string, unknown>> = Array.isArray(session.rows)
      ? session.rows
      : [];
    if (presentation) {
      if (
        presentation.sourceIds?.some(
          (sourceId) => !session.selectedSourceIds?.includes(sourceId),
        )
      ) {
        throw new BadRequestException('筛选来源不属于当前分析会话。');
      }
      const datasets = presentation.sourceIds
        ? buildVisualDatasets({
            ...session,
            observations: session.observations.filter((item) =>
              presentation.sourceIds!.includes(item.sourceId),
            ),
          })
        : session.visualDatasets;
      const dataset = validatePresentation(datasets, presentation);
      const periods =
        presentation.periods ??
        dataset.periods.slice(
          dataset.periods.indexOf(presentation.startPeriod),
          dataset.periods.indexOf(presentation.endPeriod) + 1,
        );
      rows = presentation.entities.map((entity) => {
        const points = dataset.points.filter(
          (point) => point.entity === entity && periods.includes(point.period),
        );
        const sourceIds = new Set(points.flatMap((point) => point.sourceIds));
        return {
          __source: (session.sources ?? [])
            .filter((source) => sourceIds.has(source.id))
            .map((source) => source.title)
            .join('、'),
          entity,
          ...Object.fromEntries(
            periods.map((period) => {
              const point = points.find((item) => item.period === period);
              return [period, point?.conflict ? null : (point?.value ?? null)];
            }),
          ),
        };
      });
      requestedColumns = ['entity', ...periods];
    }
    if (!rows.length) {
      throw new BadRequestException('当前分析会话没有可导出的结构化记录。');
    }
    const availableColumns = collectExportColumns(rows);
    const selectedColumns = uniqueIds(requestedColumns ?? []).filter((column) =>
      availableColumns.includes(column),
    );
    const columns = selectedColumns.length ? selectedColumns : availableColumns;
    if (!columns.length) {
      throw new BadRequestException('当前分析会话没有可导出的数据字段。');
    }

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'AI Data Research Platform';
    workbook.created = new Date();
    const worksheet = workbook.addWorksheet('分析数据', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    const headers = ['数据源', ...columns];
    const headerRow = worksheet.addRow(headers);
    headerRow.font = { bold: true, color: { argb: 'FF183762' } };
    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFEDF5FF' },
    };
    headerRow.alignment = { vertical: 'middle' };
    rows.forEach((row) => {
      const dataRow = worksheet.addRow([
        exportCellValue(row.__source),
        ...columns.map((column) => exportCellValue(row[column])),
      ]);
      dataRow.eachCell((cell, columnNumber) => {
        if (columnNumber > 1 && typeof cell.value === 'number') {
          cell.numFmt = RESEARCH_NUMBER_EXCEL_FORMAT;
        }
      });
    });
    worksheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: headers.length },
    };
    worksheet.columns.forEach((column, index) => {
      const header = headers[index] ?? '';
      const widest = Math.max(
        String(header).length,
        ...rows
          .slice(0, 200)
          .map(
            (row) =>
              String(
                index === 0
                  ? exportCellValue(row.__source)
                  : exportCellValue(row[columns[index - 1]]),
              ).length,
          ),
      );
      column.width = Math.min(Math.max(widest + 2, 12), 36);
    });

    return {
      buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
      fileName: `research-data-${new Date().toISOString().slice(0, 10)}.xlsx`,
    };
  }

  private async assertKnowledgeAccess(userId: string, sources: SourceEntity[]) {
    const accessible =
      await this.accessScope.resolveAccessibleKnowledgeIds(userId);
    for (const source of sources) {
      const knowledgeItemId = source.metadata?.knowledgeItemId;
      if (
        typeof knowledgeItemId === 'string' &&
        !accessible.has(knowledgeItemId)
      ) {
        throw new ForbiddenException(`无权使用来源「${source.title}」。`);
      }
    }
  }

  private async prepare(
    query: string,
    sources: SourceEntity[],
    requestedIndicatorIds?: string[],
    context: Record<string, string[]> = {},
    queryPlan: ResearchQueryPlan = buildResearchQueryPlanLite(query, context),
  ): Promise<AnalysisResult> {
    const prepareStartedAt = Date.now();
    const logPrepareStage = (stage: string, extra = '') => {
      this.logger.log(
        `analysis_timing phase=prepare.${stage} elapsedMs=${Date.now() - prepareStartedAt}${extra ? ` ${extra}` : ''}`,
      );
    };
    const versionIds = uniqueIds(
      sources
        .flatMap((source) => [
          source.metadata?.datasetVersionId ??
            source.metadata?.structuredDatasetVersionId,
          ...structuredValues(source.structuredData).map(
            (row) => row.datasetVersionId,
          ),
        ])
        .filter((id): id is string => typeof id === 'string'),
    );
    const mappings = versionIds.length
      ? await this.prisma.indicatorFieldMapping.findMany({
          where: {
            status: CommonStatus.active,
            datasetField: {
              datasetSchema: { datasetVersionId: { in: versionIds } },
            },
            indicator: { status: CommonStatus.active, deletedAt: null },
          },
          include: {
            indicator: {
              select: {
                id: true,
                code: true,
                name: true,
                unit: true,
                definition: true,
              },
            },
            datasetField: { include: { datasetSchema: true } },
          },
          orderBy: [{ priority: 'desc' }, { confidence: 'desc' }],
        })
      : [];

    // Rank the active indicator catalog against the research question so
    // "GDP数据" prefers level series over growth %, and extraction is narrowed.
    const configuredIndicators = await this.prisma.indicator.findMany({
      where: { status: CommonStatus.active, deletedAt: null },
      select: {
        id: true,
        code: true,
        name: true,
        unit: true,
        definition: true,
        aliases: { select: { alias: true } },
      },
      orderBy: { name: 'asc' },
    });
    const rankable = configuredIndicators.map((indicator) => ({
      id: indicator.id,
      code: indicator.code,
      name: indicator.name,
      unit: indicator.unit,
      definition: indicator.definition,
      aliases: indicator.aliases.map((alias) => alias.alias),
    }));
    const selection = selectIndicatorsForExtraction(query, rankable, {
      indicatorHints: context.indicators,
    });
    const explicit = rankable.filter((item) =>
      requestedIndicatorIds?.includes(item.id),
    );
    // F02 categories define their own percentage series. A broad catalog match
    // for urbanization rate must not add an unobserved national-definition series.
    const usesWupCategories =
      sources.length > 0 && sources.every(
        (source) => source.metadata?.format === UN_WUP_URBANIZATION_FORMAT,
      );
    const usesBeaStateGrowth = sources.length > 0 && sources.every(
      (source) => source.sourceUrl === BEA_STATE_GDP_URL &&
        source.metadata?.format === 'bea-sagdp11',
    );
    const usesOfficialTable = usesWupCategories || usesBeaStateGrowth;
    const selectedCatalogIndicators = usesOfficialTable
      ? []
      : selection.selected;
    const extractionCatalog = [
      ...selectedCatalogIndicators,
      ...explicit.filter(
        (item) =>
          !selectedCatalogIndicators.some((selected) => selected.id === item.id),
      ),
    ];
    const preferredCodes = uniqueIds([
      ...(usesOfficialTable
        ? []
        : [...selection.preferredCodes, ...queryPlan.preferredIndicatorCodes]),
      ...explicit.map((item) => item.code),
    ]);
    const dimensionHints = inferQueryDimensionHints(query);
    const contextEntities = uniqueIds(
      [
        ...queryPlan.entities,
        ...(context.countries ?? []),
        ...(context.regions ?? []),
        ...(context.entities ?? []),
      ].map(normalizeDisplayEntity),
    );
    if (contextEntities.length) dimensionHints.entities = contextEntities;
    if (usesBeaStateGrowth) dimensionHints.entities = [...queryPlan.entities];
    const recentPeriods =
      periodsFromRecentYearPhrase(query) ?? explicitYearRangePeriods(query);
    if (recentPeriods) {
      dimensionHints.periods = recentPeriods;
    } else {
      const contextPeriods = sortYearStrings(
        uniqueIds([
          ...queryPlan.periods,
          ...inferQueryDimensionHints((context.timeRanges ?? []).join(' '))
            .periods,
        ]),
      );
      if (contextPeriods.length) dimensionHints.periods = contextPeriods;
    }
    const metricHint =
      queryPlan.metrics.length > 0
        ? queryPlan.metrics.join('、')
        : '（未指定）';
    dimensionHints.promptBlock = [
      `用户研究问题：${queryPlan.originalQuery}`,
      `期望实体/国家：${dimensionHints.entities.join('、') || '（未指定）'}`,
      `期望指标/主题：${metricHint}`,
      `期望年份：${dimensionHints.periods.join('、') || '（未指定）'}`,
      '只抽取原文明确支持的实体、年份及数值；实体或年份与上述期望明显不符时跳过该条，不要编造。',
    ].join('\n');
    const requestedPreferredIndicatorIds = extractionCatalog
      .filter((item) => preferredCodes.includes(item.code))
      .map((item) => item.id);
    const configuredByCode = new Map(
      configuredIndicators.map((indicator) => [indicator.code, indicator]),
    );

    const worldBankStartedAt = Date.now();
    sources = await this.worldBank.hydrateSources(
      sources,
      {
        countries: uniqueIds([
          ...inferQueryCountries(query),
          ...(context.countries ?? []),
          ...dimensionHints.entities,
        ]),
        regions: context.regions ?? [],
        entities: context.entities ?? [],
        indicators: extractionCatalog.map((indicator) => indicator.name),
        timeRanges: dimensionHints.periods,
        sources: [],
        intent: 'lookup',
        confidence: 1,
        explanation:
          'Selected World Bank sources use official structured observations.',
      },
      query,
      configuredIndicators.map((indicator) => indicator.code),
    );
    logPrepareStage(
      'worldBank',
      `stageMs=${Date.now() - worldBankStartedAt} sources=${sources.length}`,
    );
    const wppStartedAt = Date.now();
    sources = await this.unWpp.hydrateSources(
      sources,
      query,
      dimensionHints.entities,
      dimensionHints.periods,
      extractionCatalog.map((indicator) => indicator.code),
    );
    logPrepareStage(
      'unWpp',
      `stageMs=${Date.now() - wppStartedAt} sources=${sources.length}`,
    );
    const owidStartedAt = Date.now();
    sources = await this.ourWorldInData.hydrateSources(
      sources,
      dimensionHints.entities,
      dimensionHints.periods,
      context.regions ?? [],
    );
    logPrepareStage(
      'ourWorldInData',
      `stageMs=${Date.now() - owidStartedAt} sources=${sources.length}`,
    );
    if (
      this.siteDataDiscovery &&
      !checkStructuredCoverage(sources, queryPlan).complete &&
      sources.some((source) => source.sourceUrl) &&
      /\b(?:BEA|Bureau of Economic Analysis)\b|经济分析局|GDP.{0,10}(?:州|state)|(?:州|state).{0,10}GDP/i.test(query)
    ) {
      const discoveryStartedAt = Date.now();
      const discovered = await this.siteDataDiscovery.discover(
        sources
          .filter((source) => source.sourceUrl)
          .map((source) => ({ sourceUrl: source.sourceUrl })),
        query,
        {
          structuredIntent: true,
          context: {
            ...queryPlan,
            metrics: requestedStructuredMetrics(queryPlan),
            periods: dimensionHints.periods,
          },
        },
      );
      const discoveredSources = discovered.flatMap((input, index) => {
        const scopedRows = selectScopedRows(input.structuredData, queryPlan);
        if (!scopedRows.length) return [];
        const existingSource = sources.find(
          (source) => input.sourceUrl && source.sourceUrl === input.sourceUrl,
        );
        return [{
          ...input,
          structuredData: scopedRows,
          recordCount: scopedRows.length,
          id: existingSource?.id ?? `analysis-discovery-${createHash('sha256')
            .update(input.sourceUrl ?? input.title)
            .digest('hex')
            .slice(0, 20)}-${index}`,
          createdAt: existingSource?.createdAt ?? new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          excerpt: input.textContent.slice(0, 500),
          score: 1,
          metadata: input.metadata ?? {},
        }];
      }) as SourceEntity[];
      sources = [...new Map(
        [...sources, ...discoveredSources].map((source) => [
          source.sourceUrl ?? source.id, source,
        ]),
      ).values()];
      logPrepareStage(
        'siteDataDiscovery',
        `stageMs=${Date.now() - discoveryStartedAt} sources=${discoveredSources.length}`,
      );
    }
    const wppRows = sources
      .filter((source) => source.metadata?.analysisProvider === 'un-wpp-2024')
      .flatMap((source) => structuredValues(source.structuredData));
    const wppCodes = new Set(wppRows.map((row) => row.indicatorCode));

    // Each textual source is independent, but an unbounded Promise.all can trigger
    // provider rate limits when a search returns dozens of Exa/knowledge documents.
    // Keep a small worker pool so the request remains predictable and retryable.
    const extractSourceIndicators = async (source: SourceEntity) => {
      const content = source.textContent?.trim() ?? '';
      const structuredRows = structuredValues(source.structuredData);
      const isOfficial =
        source.metadata?.analysisProvider === 'world-bank-api' ||
        (typeof source.metadata?.analysisProvider === 'string' &&
          source.metadata.analysisProvider.endsWith('-api')) ||
        source.metadata?.analysisProvider === 'un-wpp-2024';
      const remainingCatalog = isOfficial
        ? extractionCatalog.filter(
            (indicator) =>
              !structuredRows.some(
                (row) => row.indicatorCode === indicator.code,
              ),
          )
        : isWppSource(source) && wppRows.length
          ? extractionCatalog.filter(
              (indicator) => !wppCodes.has(indicator.code),
            )
          : extractionCatalog;
      if (isWppSource(source) && wppRows.length && !remainingCatalog.length) {
        return {
          sourceId: source.id,
          attempted: false,
          items: [],
          failed: false,
          unavailable: false,
          officialReference: true,
        };
      }
      if (
        (structuredRows.length && (!isOfficial || !remainingCatalog.length)) ||
        !content
      ) {
        return {
          sourceId: source.id,
          attempted: false,
          items: [],
          failed: false,
          unavailable: false,
        };
      }
      // Title-only deferred Exa rows have nothing numeric to extract.
      if (
        isTitleOnly(source.title, content) ||
        (source.origin === 'exa' &&
          isLowQualityPageText(source.title, content)) ||
        source.metadata?.extractionUnavailable === true ||
        source.metadata?.contentMode === 'unavailable'
      ) {
        return {
          sourceId: source.id,
          attempted: false,
          items: [],
          failed: false,
          titleOnly: true,
          unavailable:
            source.metadata?.extractionUnavailable === true ||
            source.metadata?.contentMode === 'unavailable',
        };
      }
      // An empty active catalog is a supported fallback: the extractor will
      // identify indicatorCode/indicatorName from the question and evidence.
      const extractionIndicators = remainingCatalog.map((indicator) => ({
        id: indicator.id,
        code: indicator.code,
        name: indicator.name,
        unit: indicator.unit,
        definition: indicator.definition,
        aliases: indicator.aliases,
      }));
      const fallbackItems = extractNominalGdpFallback(
        content,
        extractionIndicators,
        queryPlan,
      );
      if (!this.chat.isReady()) {
        return fallbackItems.length
          ? {
              sourceId: source.id,
              attempted: true,
              items: fallbackItems,
              failed: false,
              unavailable: false,
            }
          : {
              sourceId: source.id,
              attempted: false,
              items: [],
              failed: false,
              unavailable: true,
            };
      }
      const isPublicSource =
        source.origin === 'exa' &&
        Boolean(publicResearchWebsite(source.sourceUrl ?? ''));
      const extractionContext = {
        title: source.title,
        origin: source.origin,
        sourceUrl: source.sourceUrl,
        content,
        indicators: extractionIndicators,
        query,
        preferredCodes,
        dimensionHints: dimensionHints.promptBlock,
        plan: queryPlan,
        model: process.env.OPENAI_MODEL,
        endpoint: process.env.OPENAI_BASE_URL,
      };
      const legacyExtractionKey = this.structuredStore.fingerprint({
        version: 1,
        sourceId: source.id,
        ...extractionContext,
      });
      const extractionKey = this.structuredStore.fingerprint({
        version: 2,
        ...(isPublicSource ? {} : { sourceId: source.id }),
        ...extractionContext,
      });
      const scopeForCache = (
        value: Awaited<ReturnType<DeepSeekChatService['extractIndicators']>>,
      ): Awaited<ReturnType<DeepSeekChatService['extractIndicators']>> =>
        Object.assign(value, {
          isPublic:
            isPublicSource ||
            source.metadata?.knowledgeScope === 'platform_public',
          dataOwner: source.metadata?.dataOwner,
          sourceId: source.id,
          title: source.title,
          sourceUrl: source.sourceUrl,
          origin: source.origin,
          metadata: source.metadata,
        });
      // Access to the selected source was checked before prepare(); source IDs isolate private evidence.
      const runExtraction = () =>
        this.structuredStore.getOrLoad(
          'extractions',
          extractionKey,
          async () => {
            const legacy = await this.structuredStore.read<
              Awaited<ReturnType<DeepSeekChatService['extractIndicators']>>
            >('extractions', legacyExtractionKey);
            if (
              legacy &&
              Array.isArray(legacy.items) &&
              legacy.items.length > 0 &&
              !legacy.trace?.error
            ) {
              return scopeForCache(legacy);
            }
            const extracted = await this.chat.extractIndicators(
              {
                title: source.title,
                origin: source.origin,
                sourceUrl: source.sourceUrl
                  ? browsableExternalUrl(source.sourceUrl)
                  : undefined,
                content,
              },
              extractionIndicators,
              {
                query,
                preferredCodes,
                dimensionHints: dimensionHints.promptBlock,
                plan: queryPlan,
              },
            );
            return scopeForCache(extracted);
          },
          (result) =>
            Array.isArray(result.items) &&
            result.items.length > 0 &&
            !result.trace?.error,
        );
      let extraction = await runExtraction();
      let attemptCount = 1;
      if (
        !extraction.trace?.passes &&
        (extraction.items === null ||
          extraction.trace?.error ||
          (extraction.items.length === 0 &&
            fallbackItems.length === 0 &&
            shouldRetryEmptyExtraction(
              content,
              extractionIndicators,
              preferredCodes,
            )))
      ) {
        this.logger.warn(
          `指标抽取首次未得到可用结果，自动重试：${source.title}`,
        );
        extraction = await runExtraction();
        attemptCount = 2;
      }
      const mergedItems = mergeExtractedItems(
        extraction.items ?? [],
        fallbackItems,
      );
      const trace = extraction.trace
        ? {
            ...extraction.trace,
            itemCount: mergedItems.length,
            attemptCount: extraction.trace.attemptCount ?? attemptCount,
            fallbackItemCount: fallbackItems.length,
          }
        : extraction.trace;
      return {
        sourceId: source.id,
        attempted: true,
        items: mergedItems,
        failed:
          mergedItems.length === 0 &&
          (extraction.items === null || Boolean(trace?.error)),
        unavailable: false,
        trace,
      };
    };
    const extractionResults: Array<
      Awaited<ReturnType<typeof extractSourceIndicators>>
    > = [];
    const concurrency = Math.min(6, Math.max(1, sources.length));
    let nextSourceIndex = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (nextSourceIndex < sources.length) {
        const source = sources[nextSourceIndex++];
        const sourceStartedAt = Date.now();
        try {
          const extraction = await extractSourceIndicators(source);
          extractionResults.push(extraction);
          this.logger.log(
            `analysis_timing phase=prepare.extract sourceId=${source.id} stageMs=${Date.now() - sourceStartedAt} attempted=${extraction.attempted} items=${extraction.items.length} failed=${extraction.failed}`,
          );
        } catch (error) {
          this.logger.warn(
            `Indicator extraction worker failed for ${source.title}: ${String(error)}`,
          );
          extractionResults.push({
            sourceId: source.id,
            attempted: true,
            items: [],
            failed: true,
            unavailable: false,
          });
          this.logger.warn(
            `analysis_timing phase=prepare.extract sourceId=${source.id} stageMs=${Date.now() - sourceStartedAt} failed=true error=${String(error).slice(0, 240)}`,
          );
        }
      }
    });
    await Promise.all(workers);
    logPrepareStage(
      'extract',
      `sources=${sources.length} completed=${extractionResults.length}`,
    );
    const llmExtractionTraces: LlmExtractionTrace[] = extractionResults.flatMap(
      (result) => (result.trace ? [result.trace] : []),
    );
    const extractionBySource = new Map(
      extractionResults.map((result) => [result.sourceId, result]),
    );

    const mappingByVersion = new Map<string, (typeof mappings)[number][]>();
    for (const mapping of mappings) {
      const versionId = mapping.datasetField.datasetSchema.datasetVersionId;
      const versionMappings = mappingByVersion.get(versionId) ?? [];
      versionMappings.push(mapping);
      mappingByVersion.set(versionId, versionMappings);
    }

    const inferredCodes = uniqueIds(
      sources.flatMap((source) =>
        structuredValues(source.structuredData)
          .map((row) => row.indicatorCode ?? row.indicator_code)
          .filter(
            (code): code is string | number =>
              typeof code === 'string' || typeof code === 'number',
          )
          .map(String),
      ),
    );
    const inferredLabels = uniqueIds(
      sources.flatMap((source) =>
        structuredValues(source.structuredData)
          .flatMap((row) =>
            [
              row.indicator,
              row.indicatorName,
              row.indicatorChinese,
              row.indicatorEnglish,
              row.metric,
              row['指标'],
              row['指标名称'],
            ].filter(
              (label): label is string | number =>
                typeof label === 'string' || typeof label === 'number',
            ),
          )
          .flatMap((label) => {
            const text = String(label);
            const translation = queryPlan.translations?.find(({ zh, en }) =>
              [zh, en].some(
                (term) =>
                  metricTranslationKey(term) === metricTranslationKey(text),
              ),
            );
            return translation
              ? [text, translation.zh, translation.en]
              : [text];
          }),
      ),
    );
    const inferredIndicators = inferredCodes.length
      ? await this.prisma.indicator.findMany({
          where: {
            code: { in: inferredCodes },
            status: CommonStatus.active,
            deletedAt: null,
          },
          select: {
            id: true,
            code: true,
            name: true,
            unit: true,
            definition: true,
            aliases: { select: { alias: true } },
          },
        })
      : [];
    const labelMatches = inferredLabels.length
      ? await this.prisma.indicator.findMany({
          where: {
            OR: [
              { name: { in: inferredLabels } },
              { aliases: { some: { alias: { in: inferredLabels } } } },
            ],
            status: CommonStatus.active,
            deletedAt: null,
          },
          select: {
            id: true,
            code: true,
            name: true,
            unit: true,
            definition: true,
            aliases: { select: { alias: true } },
          },
        })
      : [];
    const allInferredIndicators = [
      ...inferredIndicators,
      ...labelMatches.filter(
        (candidate) =>
          !inferredIndicators.some(
            (indicator) => indicator.id === candidate.id,
          ),
      ),
    ];
    const inferredByCode = new Map(
      allInferredIndicators.map((indicator) => [indicator.code, indicator]),
    );
    const inferredByLabel = new Map<
      string,
      (typeof allInferredIndicators)[number]
    >();
    allInferredIndicators.forEach((indicator) => {
      inferredByLabel.set(normalizeLabel(indicator.name), indicator);
      indicator.aliases?.forEach((alias) =>
        inferredByLabel.set(normalizeLabel(alias.alias), indicator),
      );
    });
    for (const { zh, en } of queryPlan.translations ?? []) {
      const candidates = allInferredIndicators.filter((indicator) =>
        [
          indicator.name,
          ...(indicator.aliases?.map((alias) => alias.alias) ?? []),
        ].some((label) =>
          [zh, en].some(
            (term) =>
              metricTranslationKey(term) === metricTranslationKey(label),
          ),
        ),
      );
      if (candidates.length !== 1) continue;
      for (const label of [zh, en]) {
        const key = normalizeLabel(label);
        const existing = inferredByLabel.get(key);
        if (!existing || existing.id === candidates[0].id)
          inferredByLabel.set(key, candidates[0]);
      }
    }
    const inferredIndicatorFor = (value: Record<string, unknown>) => {
      const rawCode = value.indicatorCode ?? value.indicator_code;
      const code = inferredByCode.get(
        typeof rawCode === 'string' || typeof rawCode === 'number'
          ? String(rawCode)
          : '',
      );
      if (code) return code;
      const candidates = uniqueIds(
        [
          value.indicator,
          value.indicatorName,
          value.indicatorChinese,
          value.indicatorEnglish,
          value.metric,
          value['指标'],
          value['指标名称'],
        ]
          .filter(
            (label): label is string | number =>
              typeof label === 'string' || typeof label === 'number',
          )
          .map((label) => inferredByLabel.get(normalizeLabel(String(label))))
          .filter(
            (indicator): indicator is (typeof allInferredIndicators)[number] =>
              indicator !== undefined,
          )
          .map((indicator) => indicator.id),
      );
      return candidates.length === 1
        ? allInferredIndicators.find(
            (indicator) => indicator.id === candidates[0],
          )
        : undefined;
    };

    const rows: AnalysisRow[] = [];
    const observations: AnalysisObservation[] = [];
    const summaries: SourceSummary[] = [];
    const indicatorSources = new Map<string, Set<string>>();
    const observationCounts = new Map<string, number>();
    const uploadedIndicators = new Map<
      string,
      Omit<IndicatorOption, 'mappedSourceIds'>
    >();
    let truncatedSources = 0;
    const tableRecognitionWarnings: string[] = [];
    let nativeUnitFallbackCount = 0;
    const sourceSeriesCatalogCodes = new Map<string, string>();
    for (const source of sources) {
      let values = structuredValues(source.structuredData);
      if (
        source.origin === 'upload' &&
        !source.metadata?.tableMapping &&
        values.length &&
        typeof this.chat.identifyUploadedTable === 'function' &&
        this.chat.isReady()
      ) {
        try {
          const fields = [
            ...new Set(values.flatMap((row) => Object.keys(row))),
          ].filter((field) => !field.startsWith('__'));
          const plan = await this.chat.identifyUploadedTable(
            query,
            fields,
            values.slice(0, 12),
          );
          if (!plan || typeof plan !== 'object')
            throw new Error('invalid plan');
          const candidate = plan as {
            entityField?: unknown;
            periodField?: unknown;
            unitField?: unknown;
            valueFields?: unknown;
          };
          const entity =
            typeof candidate.entityField === 'string' &&
            fields.includes(candidate.entityField)
              ? candidate.entityField
              : '';
          const period =
            typeof candidate.periodField === 'string' &&
            fields.includes(candidate.periodField)
              ? candidate.periodField
              : '';
          const measures = Array.isArray(candidate.valueFields)
            ? candidate.valueFields.filter(
                (field): field is string =>
                  typeof field === 'string' &&
                  fields.includes(field) &&
                  field !== entity &&
                  field !== period,
              )
            : [];
          if (!entity || !period || !measures.length)
            throw new Error('missing fields');
          const unit =
            typeof candidate.unitField === 'string' &&
            fields.includes(candidate.unitField)
              ? candidate.unitField
              : '';
          values = values.map((row) => ({
            ...Object.fromEntries(
              Object.entries(row).filter(([key]) => key.startsWith('__')),
            ),
            entity: row[entity],
            year: row[period],
            ...(unit ? { unit: row[unit] } : {}),
            ...Object.fromEntries(measures.map((field) => [field, row[field]])),
          }));
        } catch {
          tableRecognitionWarnings.push(
            `「${source.title}」的大模型表格识别未完成，已保留原始解析结果，请核对字段和数据。`,
          );
        }
      }
      const versionId =
        source.metadata?.datasetVersionId ??
        source.metadata?.structuredDatasetVersionId;
      const sourceMappings =
        typeof versionId === 'string'
          ? (mappingByVersion.get(versionId) ?? [])
          : [];
      if (values.length) {
        const uploadedNames = new Set<string>();
        const rowLimit =
          source.metadata?.analysisProvider === 'un-wpp-2024' ||
          source.metadata?.analysisProvider === 'owid-grapher' ||
          source.metadata?.format === 'bea-sagdp11' ||
          source.metadata?.format === UN_WUP_URBANIZATION_FORMAT
            ? 25_000
            : 1_000;
        if (values.length > rowLimit) truncatedSources += 1;
        values.slice(0, rowLimit).forEach((value, rowIndex) => {
          const rowMappings =
            typeof value.datasetVersionId === 'string'
              ? (mappingByVersion.get(value.datasetVersionId) ?? [])
              : sourceMappings;
          const matchedMappings = rowMappings.filter((mapping) =>
            Object.prototype.hasOwnProperty.call(
              value,
              mapping.datasetField.fieldName,
            ),
          );
          const isModelLayout =
            value.extractionMethod === 'model_layout' &&
            typeof value.indicator === 'string' &&
            value.indicator.trim().length > 0 &&
            value.citation !== null &&
            typeof value.citation === 'object' &&
            typeof (value.citation as Record<string, unknown>).valueRef ===
              'string';
          const catalogIndicator = inferredIndicatorFor(value);
          const isWupUrbanization =
            source.metadata?.format === UN_WUP_URBANIZATION_FORMAT;
          // A label match alone cannot establish a conversion. Keep the
          // original unit in its own series, separate from catalog totals.
          const originalUnit = sourceUnit(value);
          const useSourceUnit =
            isModelLayout &&
            source.origin === 'exa' &&
            !matchedMappings.length &&
            catalogIndicator &&
            originalUnit &&
            normalizeObservationUnits({
              value: numericValue(value.value),
              originalUnit,
              targetUnit: catalogIndicator.unit,
              period: periodAndEntity(value).period,
            }).normalizationStatus === 'unknown';
          if (useSourceUnit) nativeUnitFallbackCount += 1;
          // A catalog label does not identify a particular source category.
          // Keep verified layout categories in independent original-unit series.
          const preserveLayoutCategory =
            (isModelLayout || isWupUrbanization) &&
            !matchedMappings.length &&
            Boolean(categoryOf(value).category);
          const inferredIndicator =
            useSourceUnit || preserveLayoutCategory
              ? undefined
              : catalogIndicator;
          const hasInferredMapping = inferredIndicator
            ? matchedMappings.some(
                (mapping) => mapping.indicator.id === inferredIndicator.id,
              )
            : false;
          rows.push({
            ...value,
            __source: source.title,
            __sourceId: source.id,
            ...(matchedMappings.length
              ? {
                  __indicators: matchedMappings.map((mapping) => ({
                    id: mapping.indicator.id,
                    code: mapping.indicator.code,
                    name: mapping.indicator.name,
                    field: mapping.datasetField.fieldName,
                    unit: mapping.indicator.unit,
                  })),
                }
              : {}),
          });
          matchedMappings.forEach((mapping) => {
            const ids =
              indicatorSources.get(mapping.indicator.id) ?? new Set<string>();
            ids.add(source.id);
            indicatorSources.set(mapping.indicator.id, ids);
            const originalValue = value[mapping.datasetField.fieldName];
            observations.push({
              sourceId: source.id,
              source: source.title,
              indicatorId: mapping.indicator.id,
              indicatorCode: mapping.indicator.code,
              indicatorName: mapping.indicator.name,
              value: numericValue(originalValue),
              originalValue,
              originalUnit:
                sourceUnit(value) ?? mapping.datasetField.unit ?? undefined,
              unit: mapping.indicator.unit,
              ...periodAndEntity(value),
              ...categoryOf(value),
              citation: {
                rowIndex,
                field: mapping.datasetField.fieldName,
                ...(value.citation ? { evidence: value.citation } : {}),
              },
            });
            observationCounts.set(
              source.id,
              (observationCounts.get(source.id) ?? 0) + 1,
            );
          });
          if (
            inferredIndicator &&
            !hasInferredMapping &&
            Object.prototype.hasOwnProperty.call(value, 'value')
          ) {
            const ids =
              indicatorSources.get(inferredIndicator.id) ?? new Set<string>();
            ids.add(source.id);
            indicatorSources.set(inferredIndicator.id, ids);
            const originalValue = value.value;
            observations.push({
              sourceId: source.id,
              source: source.title,
              indicatorId: inferredIndicator.id,
              indicatorCode: inferredIndicator.code,
              indicatorName: inferredIndicator.name,
              value: numericValue(originalValue),
              originalValue,
              originalUnit: sourceUnit(value),
              unit: inferredIndicator.unit,
              ...periodAndEntity(value),
              ...categoryOf(value),
              citation: {
                rowIndex,
                field: 'value',
                ...(value.citation ? { evidence: value.citation } : {}),
              },
            });
            observationCounts.set(
              source.id,
              (observationCounts.get(source.id) ?? 0) + 1,
            );
          }
          if (
            (isModelLayout ||
              isWupUrbanization ||
              ((source.origin === 'upload' ||
                source.metadata?.provider === 'site-navigation') &&
                /^(xlsx?|csv|json|bea-sagdp11)$/.test(
                  String(source.metadata?.format ?? ''),
                ))) &&
            !inferredIndicator &&
            !matchedMappings.length
          ) {
            const dimensions = periodAndEntity(value);
            const valueColumnOnly =
              isModelLayout ||
              isWupUrbanization ||
              source.metadata?.format === 'bea-sagdp11';
            const cells = uploadedNumericCells(value, dimensions.period).filter(
              (cell) => !valueColumnOnly || cell.field === 'value',
            );
            for (const cell of cells) {
              const category = categoryOf(value);
              const name =
                source.metadata?.tableMapping === undefined
                  ? (isModelLayout || isWupUrbanization) && category.category
                    ? `${cell.label} · ${category.category}`
                    : cell.label
                  : (source.metadata.tableMapping as ResearchTableMapping)
                      .label;
              const unit = cell.unit ?? '未标注';
              const prefix =
                source.origin === 'upload' ? 'uploaded' : 'downloaded';
              const code = `${prefix}:${JSON.stringify([source.id, value.__sheet ?? '', name, unit])}`;
              if (catalogIndicator)
                sourceSeriesCatalogCodes.set(code, catalogIndicator.code);
              uploadedIndicators.set(code, {
                id: code,
                code,
                name,
                unit,
                definition: '来自原始表格的数值字段',
              });
              uploadedNames.add(name);
              indicatorSources.set(code, new Set([source.id]));
              observations.push({
                sourceId: source.id,
                source: source.title,
                indicatorId: code,
                indicatorCode: code,
                indicatorName: name,
                value: cell.value,
                originalValue: value[cell.field],
                originalUnit: cell.unit,
                unit,
                ...dimensions,
                ...categoryOf(value),
                period: cell.period,
                citation: {
                  rowIndex:
                    typeof value.__originalRow === 'number'
                      ? value.__originalRow
                      : rowIndex,
                  field:
                    typeof value.__originalField === 'string'
                      ? value.__originalField
                      : cell.field,
                  ...(value.citation ? { evidence: value.citation } : {}),
                },
              });
              observationCounts.set(
                source.id,
                (observationCounts.get(source.id) ?? 0) + 1,
              );
            }
          }
        });
        const mappedNames = uniqueIds(
          sourceMappings
            .filter((mapping) =>
              values.some((value) =>
                Object.prototype.hasOwnProperty.call(
                  value,
                  mapping.datasetField.fieldName,
                ),
              ),
            )
            .map((mapping) => mapping.indicator.name),
        );
        for (const indicator of allInferredIndicators) {
          if (
            values.some(
              (value) => inferredIndicatorFor(value)?.id === indicator.id,
            ) &&
            !mappedNames.includes(indicator.name)
          )
            mappedNames.push(indicator.name);
        }
        mappedNames.push(
          ...[...uploadedNames].filter((name) => !mappedNames.includes(name)),
        );
        summaries.push({
          id: source.id,
          title: source.title,
          origin: source.origin,
          capability: 'structured',
          rowCount: values.length,
          observationCount: observationCounts.get(source.id) ?? 0,
          indicatorNames: mappedNames,
          message:
            source.metadata?.analysisProvider === 'un-wpp-2024'
              ? `已读取联合国 WPP 2024 官方年度数据（中方案），载入 ${Math.min(values.length, rowLimit)} 条记录，关联 ${mappedNames.length} 个指标；数据文件链接、原始字段和单位保留在数据行中。`
              : source.metadata?.analysisProvider === 'owid-grapher'
                ? `已读取 Our World in Data 的 Maddison Project Database 2023 人均 GDP 历史序列，载入 ${Math.min(values.length, rowLimit)} 条记录；年份、实体代码、2011 年国际元单位及数据引用均保留在数据行中。`
                : typeof source.metadata?.analysisProvider === 'string' &&
                    source.metadata.analysisProvider.endsWith('-api')
                  ? `已通过 ${source.metadata.analysisProvider.replace(/-api$/, '')} 官方 API 载入 ${values.length} 条结构化记录，已关联 ${mappedNames.length} 个指标；原始 API 地址保留在数据行中。`
                  : mappedNames.length
                    ? `已按 ${mappedNames.length} 个指标载入 ${values.length} 条结构化记录。`
                    : `已载入 ${values.length} 条结构化记录，尚未关联后台指标。`,
        });
        if (
          (source.metadata?.analysisProvider !== 'world-bank-api' &&
            !(
              typeof source.metadata?.analysisProvider === 'string' &&
              source.metadata.analysisProvider.endsWith('-api')
            )) ||
          !extractionBySource.get(source.id)?.items.length
        )
          continue;
      }

      const isExa = source.origin === 'exa';
      const extraction = extractionBySource.get(source.id);
      const extractedItems = extraction?.items ?? [];
      const extractedNames: string[] = [];
      extractedItems.forEach((item, itemIndex) => {
        const configured = configuredByCode.get(item.indicatorCode);
        const indicator =
          configured ??
          (configuredIndicators.length === 0
            ? {
                id: `dynamic:${item.indicatorCode}`,
                code: item.indicatorCode,
                name: item.indicatorName?.trim() || item.indicatorCode,
                unit: item.unit?.trim() || '原文单位',
                definition: '由模型根据用户问题和来源证据识别的指标',
              }
            : undefined);
        if (!indicator) return;
        if (!extractedNames.includes(indicator.name))
          extractedNames.push(indicator.name);
        const extractedCategory = (item as unknown as Record<string, unknown>)
          .category;
        const extractedEvidence = (item as unknown as Record<string, unknown>)
          .evidence;
        const observation: AnalysisObservation = {
          sourceId: source.id,
          source: source.title,
          indicatorId: indicator.id,
          indicatorCode: indicator.code,
          indicatorName: indicator.name,
          value: numericValue(item.value),
          originalValue: item.value,
          originalUnit: item.unit,
          unit: indicator.unit,
          ...(item.period ? { period: item.period } : {}),
          ...(item.entity
            ? { entity: normalizeDisplayEntity(item.entity) }
            : {}),
          ...(typeof extractedCategory === 'string' && extractedCategory.trim()
            ? { category: extractedCategory.trim() }
            : {}),
          citation: {
            rowIndex: itemIndex,
            field: `llm:${indicator.code}`,
            ...(extractedEvidence !== undefined
              ? { evidence: extractedEvidence }
              : {}),
          },
        };
        observations.push(observation);
        const ids = indicatorSources.get(indicator.id) ?? new Set<string>();
        ids.add(source.id);
        indicatorSources.set(indicator.id, ids);
        observationCounts.set(
          source.id,
          (observationCounts.get(source.id) ?? 0) + 1,
        );
        rows.push({
          indicatorCode: indicator.code,
          indicatorName: indicator.name,
          value: item.value,
          // Rows are displayed/exported to Chinese users. Keep the source
          // unit separately and consistently display the catalog's Chinese
          // canonical unit after normalization.
          unit: indicator.unit,
          ...(item.unit ? { originalUnit: item.unit } : {}),
          ...(item.period ? { period: item.period } : {}),
          ...(item.entity
            ? { entity: normalizeDisplayEntity(item.entity) }
            : {}),
          ...(typeof extractedCategory === 'string' && extractedCategory.trim()
            ? { category: extractedCategory.trim() }
            : {}),
          ...(extractedEvidence ? { evidence: extractedEvidence } : {}),
          __source: source.title,
          __sourceId: source.id,
        });
      });
      const extractionMessage = source.metadata?.officialDataUnavailable
        ? '联合国官方年度数据下载失败，当前仅保留文档抽取结果，请重试。'
        : extraction &&
            'officialReference' in extraction &&
            extraction.officialReference
          ? '年度观测已由所选联合国来源关联的官方数据文件提供，本文保留为参考资料。'
          : !extraction?.attempted
            ? extraction?.titleOnly
              ? '未获取到可用于指标抽取的有效正文，请重试分析或换用数据文件。'
              : extraction?.unavailable
                ? '大模型未就绪，未执行指标抽取；当前仅保留来源正文。'
                : '该文档没有可供模型抽取的正文内容。'
            : extraction?.failed
              ? '大模型指标抽取失败，已保留来源，可重试分析。'
              : extraction?.trace?.error && extractedNames.length
                ? `已提取 ${extractedItems.length} 条观测，但部分正文抽取失败，结果可能不完整；请重试分析。`
                : extractedNames.length
                  ? configuredIndicators.length
                    ? `已按 ${extractedNames.length} 个后台指标完成逐篇抽取，共 ${extractedItems.length} 条观测。`
                    : `已由模型识别 ${extractedNames.length} 个指标并完成逐篇抽取，共 ${extractedItems.length} 条观测。`
                  : extraction?.trace?.rejectedItemCount
                    ? `模型返回的 ${extraction.trace.rejectedItemCount} 条候选未通过原文、数值或统计口径校验，未计入分析。`
                    : '已完成逐篇指标抽取，但正文中未发现后台指标目录内的明确数值。';
      const structuredSummary = summaries.find(
        (summary) => summary.id === source.id,
      );
      if (structuredSummary) {
        structuredSummary.rowCount += extractedItems.length;
        structuredSummary.observationCount =
          observationCounts.get(source.id) ?? 0;
        structuredSummary.indicatorNames = uniqueIds([
          ...structuredSummary.indicatorNames,
          ...extractedNames,
        ]);
        structuredSummary.message += ` 另从网页正文提取 ${extractedItems.length} 条观测。`;
      } else {
        summaries.push({
          id: source.id,
          title: source.title,
          origin: source.origin,
          capability: extraction?.attempted ? 'extractable' : 'reference-only',
          rowCount: extractedItems.length,
          observationCount: observationCounts.get(source.id) ?? 0,
          indicatorNames: extractedNames,
          message: extractionMessage,
        });
      }
    }

    const requested = uniqueIds(requestedIndicatorIds ?? []);
    // Keep requested catalog indicators first and expose numeric upload fields below.
    const indicatorIds = uniqueIds([
      ...requestedPreferredIndicatorIds,
      ...requested,
    ]);
    const indicators = indicatorIds.length
      ? await this.prisma.indicator.findMany({
          where: {
            id: { in: indicatorIds },
            status: CommonStatus.active,
            deletedAt: null,
          },
          select: {
            id: true,
            code: true,
            name: true,
            unit: true,
            definition: true,
          },
        })
      : [];
    const indicatorOrder = new Map(
      indicatorIds.map((id, index) => [id, index]),
    );
    indicators.sort(
      (left, right) =>
        (indicatorOrder.get(left.id) ?? 999) -
        (indicatorOrder.get(right.id) ?? 999),
    );
    const observedCatalogIndicators = allInferredIndicators.filter(
      (indicator) =>
        indicatorSources.has(indicator.id) &&
        !indicators.some((item) => item.id === indicator.id),
    );
    const availableIndicators = [
      ...indicators,
      ...observedCatalogIndicators,
      ...uploadedIndicators.values(),
    ].map((indicator) => ({
      ...indicator,
      mappedSourceIds: [...(indicatorSources.get(indicator.id) ?? new Set())],
    }));
    const allNormalizedObservations = observations.map((observation) =>
      normalizeObservation(observation),
    );
    const uploadIds = new Set(
      sources
        .filter((source) => source.origin === 'upload')
        .map((source) => source.id),
    );
    const matchesRequestedPeriod = (period: string) =>
      dimensionHints.periods.includes(period) ||
      dimensionHints.periods.includes(period.match(/^\d{4}/)?.[0] ?? '');
    const normalizedObservations = allNormalizedObservations.filter(
      (item) =>
        !uploadIds.has(item.sourceId) ||
        !dimensionHints.periods.length ||
        !item.period ||
        matchesRequestedPeriod(item.period),
    );
    const preferredIndicatorIds = choosePreferredObservationSeries(
      extractionCatalog,
      availableIndicators,
      normalizedObservations,
      queryPlan,
      requestedPreferredIndicatorIds,
      sourceSeriesCatalogCodes,
    );
    // The detail table and exports must use the same values as charts.
    const normalizedRows = rows.map((row) => {
      if (!row.indicatorCode && !citationValueRef(row.citation)) return row;
      const dimensions = periodAndEntity(row);
      const sameValueAndDimensions = (item: AnalysisObservation) =>
        item.sourceId === row.__sourceId &&
        (item.period ?? '') === (dimensions.period ?? '') &&
        (item.entity ?? '') === (dimensions.entity ?? '') &&
        String(item.originalValue) === String(row.value);
      const rowValueRef = citationValueRef(row.citation);
      const observation =
        normalizedObservations.find(
          (item) =>
            sameValueAndDimensions(item) &&
            item.indicatorCode === row.indicatorCode,
        ) ??
        (rowValueRef
          ? normalizedObservations.find(
              (item) =>
                sameValueAndDimensions(item) &&
                citationValueRef(item.citation.evidence) === rowValueRef,
            )
          : undefined);
      return observation
        ? {
            ...row,
            value: observation.value,
            unit: observation.unit,
            ...(Object.prototype.hasOwnProperty.call(row, 'metric_value')
              ? { metric_value: observation.value }
              : {}),
            originalValue: observation.originalValue,
            originalUnit: observation.originalUnit,
            normalizationStatus: observation.normalizationStatus,
          }
        : row;
    });
    const summary = summarizeObservations(normalizedObservations);
    const summaryStartedAt = Date.now();
    const officialWppOnly =
      wppRows.length > 0 &&
      extractionCatalog.every((indicator) => wppCodes.has(indicator.code));
    const llmSummary =
      normalizedObservations.length === 0
        ? undefined
        : officialWppOnly
          ? `已从联合国 WPP 2024 中方案官方年度文件读取 ${normalizedObservations.length} 条观测，覆盖 ${[...new Set(normalizedObservations.map((item) => item.entity))].join('、')}；人口总量为7月1日人口，出生人数与净迁移人数为年度人数，具体年份、单位及缺失情况见明细与提示。`
          : usesWupCategories
            ? `已从联合国 WUP 2025 F02 官方原表读取 ${normalizedObservations.length} 条年度观测，覆盖 ${[...new Set(normalizedObservations.map((item) => item.entity))].join('、')}。数据采用 Degree of Urbanization 分类口径，保留 Rural（农村）、Towns（城镇）、Cities（城市）与 Cities and Towns（城市和城镇合计）的人口占比，单位为百分比。Cities and Towns 是合计类别，各类数据可按原表单元格引用核查。`
          : usesBeaStateGrowth
            ? `已从 BEA SAGDP11 全行业原表读取 ${normalizedObservations.length} 条各州实际 GDP 年度增长率观测，覆盖 ${new Set(normalizedObservations.map((item) => item.entity)).size} 个州，单位为百分比。每条观测保留原始年度、数值及来源引用。`
          : await this.chat.summarizeAnalysis(
              query,
              normalizedObservations.map((item) => ({
                source: item.source,
                indicatorCode: item.indicatorCode,
                indicatorName: item.indicatorName,
                value: item.normalizedValue ?? item.value,
                unit: item.unit,
                originalUnit: item.originalUnit,
                period: item.period,
                entity: item.entity,
              })),
            );
    logPrepareStage(
      'summarize',
      `stageMs=${Date.now() - summaryStartedAt} observations=${normalizedObservations.length}`,
    );
    const observedPeriods = uniqueIds(
      normalizedObservations.flatMap((item) =>
        item.period ? [item.period] : [],
      ),
    );
    const queryDimensions = {
      entities: dimensionHints.entities,
      periods: observedPeriods.some((period) => !/^\d{4}年?$/.test(period))
        ? observedPeriods.sort((left, right) =>
            left.localeCompare(right, undefined, { numeric: true }),
          )
        : dimensionHints.periods,
      preferredIndicatorCodes: preferredCodes,
    };
    const requestedMetricLabels = preferredCodes.length
      ? preferredCodes
      : requestedStructuredMetrics(queryPlan);
    const warnings = summaries
      .filter(
        (source) =>
          source.capability !== 'structured' && source.observationCount === 0,
      )
      .map((source) => `「${source.title}」${source.message}`);
    warnings.push(...tableRecognitionWarnings);
    if (nativeUnitFallbackCount) {
      warnings.push(
        `${nativeUnitFallbackCount} 条观测无法换算为目录单位，已按原单位单独展示并保留来源引用。`,
      );
    }
    for (const source of sources.filter((item) => item.origin === 'upload')) {
      const periods = [
        ...new Set(
          allNormalizedObservations
            .filter((item) => item.sourceId === source.id)
            .map((item) => item.period)
            .filter((item): item is string => Boolean(item)),
        ),
      ];
      if (
        periods.length &&
        dimensionHints.periods.length &&
        !periods.some(matchesRequestedPeriod)
      )
        warnings.push(
          `「${source.title}」数据年份为 ${periods.join('、')}，与问题要求的 ${dimensionHints.periods.join('、')} 不符，不能用于该年份排名。`,
        );
    }
    const coverageEntities = [
      ...new Map(
        (queryPlan.regions?.length
          ? queryPlan.regions
          : dimensionHints.entities
        ).map((entity) => [researchEntityKey(entity), entity]),
      ),
    ];
    const missingTargets = extractionCatalog.flatMap((indicator) =>
      (coverageEntities.length ? coverageEntities : [['', '']]).flatMap(
        ([entityKey, entity]) =>
          dimensionHints.periods
            .filter(
              (period) =>
                !normalizedObservations.some(
                  (item) =>
                    (item.indicatorCode === indicator.code ||
                      sourceSeriesCatalogCodes.get(item.indicatorId) ===
                        indicator.code) &&
                    item.period?.match(/[12]\d{3}/)?.[0] === period &&
                    (!entityKey ||
                      researchEntityKey(item.entity ?? '') === entityKey) &&
                    item.value != null,
                ),
            )
            .map(
              (period) =>
                `${indicator.name}${entity ? ` × ${entity}` : ''} × ${period}`,
            ),
      ),
    );
    const incompleteSources = extractionResults.filter(
      (result) => result.trace?.error,
    ).length;
    if (missingTargets.length)
      warnings.push(
        `以下指标/年份尚无可用观测，保留为空：${missingTargets.slice(0, 20).join('、')}${missingTargets.length > 20 ? `等 ${missingTargets.length} 项` : ''}。`,
      );
    if (incompleteSources)
      warnings.push(
        `${incompleteSources} 个来源存在抽取失败的正文分段，结果可能不完整。`,
      );
    const unknownUnitCount = normalizedObservations.filter(
      (item) => item.normalizationStatus === 'unknown',
    ).length;
    const conflictCount = summary.filter((item) => item.conflict).length;
    if (unknownUnitCount > 0) {
      warnings.push(
        `${unknownUnitCount} 条观测的原始单位无法自动换算，已保留原始数值并标记。`,
      );
    }
    const convertedFxCount = normalizedObservations.filter(
      (item) =>
        item.normalizationStatus === 'converted' &&
        item.originalUnit &&
        /元/.test(item.originalUnit) &&
        !/美元|usd|us\$/i.test(item.originalUnit) &&
        /美元|usd/i.test(item.unit),
    ).length;
    if (convertedFxCount > 0) {
      warnings.push(
        `已将 ${convertedFxCount} 条人民币金额按对应年份平均汇率换算为目录美元单位（如「万亿美元」；保留 originalUnit 便于核对）。`,
      );
    }
    if (conflictCount > 0) {
      warnings.push(
        `${conflictCount} 个指标/实体/期间组合存在不同来源数值冲突，未静默覆盖。`,
      );
    }
    const hasUsableObservations =
      normalizedObservations.some(isUsableObservation);
    if (!hasUsableObservations) {
      warnings.unshift(
        '所选来源暂未形成结构化观测值，当前仅可查看来源与生成研究报告。',
      );
    }
    if (truncatedSources) {
      warnings.push(
        `${truncatedSources} 个来源超过记录上限（普通来源 1,000 条，联合国年度数据 20,000 条），当前结果已截断。`,
      );
    }
    if (wppRows.length) {
      warnings.push(
        '联合国 WPP 2024：人口总量采用7月1日人口；1950—2023年为估计值，2024—2100年为中方案预测值；出生人数和人口总量由千人换算为人。',
      );
      if (wppCodes.has('net_migration'))
        warnings.push(
          '移民人口采用净迁移人数（迁入减迁出），不是移民存量或迁入人数；负值表示净迁出。',
        );
    }
    if (
      queryDimensions.entities.length ||
      queryDimensions.periods.length ||
      requestedMetricLabels.length
    ) {
      warnings.unshift(
        `已按研究问题填充筛选维度：实体 ${queryDimensions.entities.join('、') || '（未识别）'}；年份 ${queryDimensions.periods.join('、') || '（未识别）'}；指标 ${requestedMetricLabels.join('、') || '（未识别）'}。数值仍以来源抽取为准。`,
      );
    }
    if (llmExtractionTraces.length) {
      warnings.push(
        `开发调试：已记录 ${llmExtractionTraces.length} 条大模型抽取交互（提示词/原文），可在工作台「LLM 抽取调试」查看。`,
      );
      void writeLlmExtractionTraces(query, llmExtractionTraces).catch(
        (error) => {
          this.logger.warn(
            `Failed to write LLM extraction traces: ${String(error)}`,
          );
        },
      );
    }
    const display = {
      sources: summaries,
      availableIndicators,
      rows: normalizedRows,
      observations: normalizedObservations,
      summary,
      queryDimensions,
    };
    const names = collectDisplayNames(display);
    const translationStartedAt = Date.now();
    const translations: Record<string, string> = usesOfficialTable
      ? {}
      : await this.chat.translateDisplayNames(names);
    logPrepareStage(
      'translate',
      `stageMs=${Date.now() - translationStartedAt} names=${names.length}`,
    );
    if (!usesOfficialTable && names.some((name) => !translations[name]))
      warnings.push('部分英文名称暂未获得可靠中文译名，已保留原名。');
    logPrepareStage(
      'complete',
      `totalMs=${Date.now() - prepareStartedAt} observations=${normalizedObservations.length}`,
    );
    return {
      pipelineVersion: ANALYSIS_PIPELINE_VERSION,
      query,
      status:
        hasUsableObservations &&
        !missingTargets.length &&
        !incompleteSources &&
        !truncatedSources
          ? 'ready'
          : 'partial',
      selectedSourceIds: sources.map((source) => source.id),
      preferredIndicatorIds,
      ...localizeDisplayNames(display, translations),
      displayTranslations: translations,
      ...(llmSummary ? { llmSummary } : {}),
      warnings,
      ...(llmExtractionTraces.length ? { llmExtractionTraces } : {}),
    };
  }
}

function uniqueIds(values: string[]) {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function mergeExtractedItems(
  primary: import('../../infrastructure/ai/deepseek-chat.service').ExtractedIndicatorValue[],
  fallback: import('../../infrastructure/ai/deepseek-chat.service').ExtractedIndicatorValue[],
) {
  const seen = new Set<string>();
  return [...primary, ...fallback].filter((item) => {
    const key = [
      item.indicatorCode,
      item.period ?? '',
      item.entity ?? '',
      String(item.value),
      item.unit ?? '',
    ].join('\u0001');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function shouldRetryEmptyExtraction(
  content: string,
  indicators: Array<{
    code: string;
    name: string;
    aliases?: string[];
  }>,
  preferredCodes: string[],
): boolean {
  if (
    !/\d+(?:\.\d+)?\s*(?:亿元|万亿元|亿美元|万亿美元|美元|%|％)/i.test(content)
  ) {
    return false;
  }
  const preferred = new Set(preferredCodes);
  const needles = indicators
    .filter(
      (indicator) => preferred.size === 0 || preferred.has(indicator.code),
    )
    .flatMap((indicator) => [indicator.name, ...(indicator.aliases ?? [])])
    .map((value) => value.replace(/\s+/g, '').toLowerCase())
    .filter((value) => value.length >= 2);
  const normalizedContent = content.replace(/\s+/g, '').toLowerCase();
  return needles.some((needle) => normalizedContent.includes(needle));
}

function choosePreferredObservationSeries(
  requestedMetrics: Array<{
    id: string;
    code: string;
    name: string;
    aliases?: string[];
  }>,
  availableIndicators: Array<{ id: string; code: string; name: string }>,
  observations: AnalysisObservation[],
  plan: ResearchQueryPlan,
  fallbackIds: string[],
  sourceSeriesCatalogCodes: ReadonlyMap<string, string>,
): string[] {
  const keyFor = (value: string) => {
    const key = metricTranslationKey(value);
    const translation = plan.translations?.find(
      ({ zh, en }) =>
        key === metricTranslationKey(zh) || key === metricTranslationKey(en),
    );
    return metricTranslationKey(translation?.zh ?? value);
  };
  return uniqueIds(
    requestedMetrics.map((metric) => {
      const aliases = [metric.name, metric.code, ...(metric.aliases ?? [])];
      const keys = new Set(aliases.map(keyFor));
      const matches = availableIndicators.filter((indicator) => {
        const catalogCode =
          sourceSeriesCatalogCodes.get(indicator.id) ??
          (!/^(?:uploaded|downloaded):/.test(indicator.code)
            ? indicator.code
            : undefined);
        return catalogCode
          ? catalogCode === metric.code
          : keys.has(keyFor(indicator.name));
      });
      const scored = matches
        .map((indicator, index) => ({
          indicator,
          index,
          count: new Set(
            observations
              .filter(
                (item) =>
                  item.indicatorId === indicator.id &&
                  isUsableObservation(item),
              )
              .map((item) =>
                JSON.stringify([item.entity ?? '', item.period ?? '']),
              ),
          ).size,
        }))
        .filter(({ count }) => count > 0)
        .sort(
          (left, right) =>
            right.count - left.count ||
            Number(!fallbackIds.includes(left.indicator.id)) -
              Number(!fallbackIds.includes(right.indicator.id)) ||
            left.index - right.index,
        );
      return (
        scored[0]?.indicator.id ??
        fallbackIds.find((id) => matches.some((item) => item.id === id)) ??
        metric.id
      );
    }),
  );
}

function withSavedResearchSemantics(
  plan: ResearchQueryPlan,
  sources: SourceEntity[],
  explicitMetrics: string[] = [],
): ResearchQueryPlan {
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const stringList = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter(
          (item): item is string => typeof item === 'string' && !!item.trim(),
        )
      : [];
  const discoveries = [
    record(plan.discovery),
    ...sources.map((source) => record(source.metadata?.researchDiscovery)),
  ];
  const savedRequested = sources.flatMap((source) =>
    stringList(source.metadata?.researchRequestedMetrics),
  );
  const savedMappings = discoveries.flatMap((discovery) =>
    Array.isArray(discovery.metricMappings)
      ? discovery.metricMappings.flatMap((item) => {
          const mapping = record(item);
          return typeof mapping.code === 'string' &&
            mapping.code.trim() &&
            typeof mapping.name === 'string' &&
            mapping.name.trim()
            ? [{ code: mapping.code, name: mapping.name }]
            : [];
        })
      : [],
  );
  const translations = sources.flatMap((source) => {
    const value = record(source.metadata?.researchSourcePlan).translations;
    return Array.isArray(value)
      ? value.flatMap((item) => {
          const pair = record(item);
          return typeof pair.zh === 'string' &&
            typeof pair.en === 'string' &&
            pair.zh.trim() &&
            pair.en.trim()
            ? [{ zh: pair.zh, en: pair.en }]
            : [];
        })
      : [];
  });
  const candidates = [...(plan.translations ?? []), ...translations].filter(
    ({ zh, en }) =>
      [
        ...plan.metrics,
        ...explicitMetrics,
        ...savedRequested,
        ...savedMappings.map(({ name }) => name),
      ].some((metric) =>
        [zh, en].some(
          (label) =>
            metricTranslationKey(metric) === metricTranslationKey(label),
        ),
      ),
  );
  // Conflicting saved translations cannot establish indicator equivalence.
  const relevantTranslations = candidates.filter(
    (pair) =>
      !candidates.some(
        (other) =>
          (metricTranslationKey(pair.zh) === metricTranslationKey(other.zh) &&
            metricTranslationKey(pair.en) !== metricTranslationKey(other.en)) ||
          (metricTranslationKey(pair.en) === metricTranslationKey(other.en) &&
            metricTranslationKey(pair.zh) !== metricTranslationKey(other.zh)),
      ),
  );
  const keyFor = (value: string) => {
    const key = metricTranslationKey(value);
    const translation = relevantTranslations.find(
      ({ zh, en }) =>
        key === metricTranslationKey(zh) || key === metricTranslationKey(en),
    );
    return metricTranslationKey(translation?.zh ?? value);
  };
  const discoveryPhrases = new Set(
    discoveries.flatMap((item) => stringList(item.metrics)).map(keyFor),
  );
  const specific = plan.metrics.filter(
    (metric) => !discoveryPhrases.has(keyFor(metric)),
  );
  // Explicit user filters remain authoritative. For a historical lightweight
  // plan containing only discovery phrases, restore the saved canonical scope.
  const requested = explicitMetrics.length
    ? explicitMetrics
    : plan.requestedMetrics?.length
      ? plan.requestedMetrics
      : specific.length
        ? specific
        : savedRequested.length
          ? savedRequested
          : savedMappings.length
            ? savedMappings.map(({ name }) => name)
            : plan.metrics;
  const mappings = savedMappings.filter(({ code, name }) =>
    requested.some((metric) =>
      [code, name].some((label) => keyFor(metric) === keyFor(label)),
    ),
  );
  const metricMappings = mappings.filter(
    (mapping, index) =>
      !mappings.some(
        (other) =>
          other.code === mapping.code &&
          keyFor(other.name) !== keyFor(mapping.name),
      ) &&
      mappings.findIndex(
        (other) =>
          other.code === mapping.code &&
          keyFor(other.name) === keyFor(mapping.name),
      ) === index,
  );
  const merged: ResearchQueryPlan = {
    ...plan,
    translations: relevantTranslations,
    ...(metricMappings.length
      ? {
          discovery: {
            metricMappings,
            metrics: uniqueIds(
              discoveries.flatMap((item) => stringList(item.metrics)),
            ),
            entities: [],
            dataNeeds: [],
            websites: [],
          },
        }
      : {}),
  };
  return {
    ...merged,
    requestedMetrics: uniqueIds(
      requested.map(
        (metric) =>
          metricMappings.find(({ code }) => keyFor(code) === keyFor(metric))
            ?.name ?? metric,
      ),
    ),
  };
}

function searchContext(
  filters: unknown,
  result: unknown,
): Record<string, string[]> {
  const stored =
    result && typeof result === 'object'
      ? (result as Record<string, unknown>).plan
      : undefined;
  const plan =
    stored && typeof stored === 'object'
      ? (stored as Record<string, unknown>)
      : {};
  const selected =
    filters && typeof filters === 'object'
      ? (filters as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    ['countries', 'regions', 'entities', 'indicators', 'timeRanges'].map(
      (key) => {
        const values = (value: unknown): string[] =>
          Array.isArray(value)
            ? value.filter((item): item is string => typeof item === 'string')
            : [];
        const explicit = values(selected[key]);
        return [key, explicit.length ? explicit : values(plan[key])];
      },
    ),
  );
}

function jsonStringArray(value: Prisma.JsonValue | null) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function collectExportColumns(rows: Array<Record<string, unknown>>) {
  const columns = new Set<string>();
  rows.forEach((row) => {
    Object.keys(row)
      .filter((column) => !column.startsWith('__'))
      .forEach((column) => columns.add(column));
  });
  return [...columns];
}

function exportCellValue(value: unknown): string | number | boolean | null {
  if (value == null) return null;
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  return JSON.stringify(value);
}

function citationValueRef(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const ref = (value as Record<string, unknown>).valueRef;
  return typeof ref === 'string' ? ref : undefined;
}

function structuredValues(value: unknown): Record<string, unknown>[] {
  const rows = Array.isArray(value) ? value : value ? [value] : [];
  return rows.filter(
    (row): row is Record<string, unknown> =>
      Boolean(row) && typeof row === 'object' && !Array.isArray(row),
  );
}

function applyResearchTableMapping(
  source: SourceEntity,
  mapping: ResearchTableMapping,
): SourceEntity {
  if (
    source.origin !== 'upload' &&
    !(
      source.origin === 'exa' && source.metadata?.provider === 'site-navigation'
    )
  )
    throw new BadRequestException('表格映射仅适用于上传或下载的数据表。');
  const rows = structuredValues(source.structuredData);
  const mapped = rows.flatMap((row, rowIndex) => {
    if (
      mapping.sheet &&
      mapping.sheet !== (row.__sheet ?? source.metadata?.sheet)
    )
      return [];
    if (
      mapping.entityField &&
      !Object.prototype.hasOwnProperty.call(row, mapping.entityField)
    )
      return [];
    const cells = mapping.yearColumns
      ? mapping.yearColumns.map((field) => ({ field, yearText: field }))
      : [{ field: mapping.valueField!, yearText: row[mapping.yearField!] }];
    return cells.flatMap(({ field, yearText }) => {
      const year = /^((?:19|20|21)\d{2})年?$/.exec(
        String(yearText ?? '')
          .normalize('NFKC')
          .trim(),
      )?.[1];
      const value = row[field];
      if (!year || numericValue(value) == null) return [];
      return [
        {
          __sheet: row.__sheet,
          __originalRow: rowIndex,
          __originalField: field,
          year,
          entity: mapping.entityField ? row[mapping.entityField] : undefined,
          [mapping.label + '（' + mapping.unit + '）']: value,
          unit: mapping.unit,
        },
      ];
    });
  });
  if (!mapped.length)
    throw new BadRequestException('所选列中没有可读取的年份和数值。');
  return {
    ...source,
    structuredData: mapped,
    recordCount: mapped.length,
    metadata: {
      ...source.metadata,
      format: source.metadata?.format ?? 'json',
      tableMapping: mapping,
    },
  };
}

function numericValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value.replace(/,/g, '').replace(/%$/, '').trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function sourceUnit(value: Record<string, unknown>): string | undefined {
  const key = Object.keys(value).find((item) =>
    /^(unit|units|单位|计量单位)$/i.test(item),
  );
  return key && value[key] != null ? String(value[key]).trim() : undefined;
}

function uploadedNumericCells(row: Record<string, unknown>, period?: string) {
  const labelEntry = Object.entries(row).find(
    ([field, label]) =>
      /^(指标|指标名称|项目|indicator|metric)$/i.test(field) &&
      typeof label === 'string' &&
      label.trim(),
  );
  return Object.entries(row).flatMap(([field, raw]) => {
    if (
      /^__|^(year|date|time|period|年份|年度|时间|日期|地区代码|行政区划代码|序号|id|code|区划码|countryCode|unit|单位|地区|国家|地区编码|指标代码|city|country|region)$/i.test(
        field,
      )
    )
      return [];
    const year = field.match(/^((?:19|20|21)\d{2})年?$/)?.[1];
    const cellPeriod = year ?? /^(\d{4})年?$/.exec(period ?? '')?.[1] ?? period;
    if (!cellPeriod || (year && !labelEntry)) return [];
    const usesRowLabel = year || /^(value|数值|值)$/i.test(field);
    const label =
      usesRowLabel && labelEntry ? String(labelEntry[1]).trim() : field;
    const normalized =
      typeof raw === 'string' ? raw.normalize('NFKC').trim() : raw;
    if (
      typeof normalized === 'string' &&
      !/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:e[+-]?\d+)?%?$/i.test(
        normalized,
      )
    )
      return [];
    const number = numericValue(normalized);
    if (number == null) return [];
    const unit =
      label
        .match(
          /[（(]((?:人民币)?(?:万亿|亿|百万|万|千)?(?:元|美元|人|吨)|[%％‰]|USD|CNY)[）)]$/i,
        )?.[1]
        ?.normalize('NFKC') ??
      (typeof raw === 'string' && /[%％]\s*$/.test(raw) ? '%' : undefined) ??
      sourceUnit(row);
    return [{ label, field, value: number, unit, period: cellPeriod }];
  });
}

function normalizeObservation(
  observation: AnalysisObservation,
): AnalysisObservation {
  const normalized = normalizeObservationUnits({
    value: observation.value,
    originalUnit: observation.originalUnit,
    targetUnit: observation.unit,
    period: observation.period,
  });
  return {
    ...observation,
    ...normalized,
  };
}

function normalizeLabel(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_\-./()（）]/g, '')
    .replace(/[：:]/g, '');
}

/** Convert common English entity labels from external sources into chart labels. */
export function normalizeDisplayEntity(value: string): string {
  const normalized = value.trim().toLocaleLowerCase().replace(/[.]/g, '');
  const names: Record<string, string> = {
    china: '中国',
    "people's republic of china": '中国',
    'pr china': '中国',
    'united states': '美国',
    'united states of america': '美国',
    usa: '美国',
    us: '美国',
    japan: '日本',
    india: '印度',
    'united kingdom': '英国',
    uk: '英国',
    germany: '德国',
    france: '法国',
    canada: '加拿大',
    australia: '澳大利亚',
    'south korea': '韩国',
    'republic of korea': '韩国',
    brazil: '巴西',
    russia: '俄罗斯',
    'russian federation': '俄罗斯',
    mexico: '墨西哥',
    indonesia: '印度尼西亚',
  };
  return names[normalized] ?? value.trim();
}

export function summarizeObservations(
  observations: AnalysisObservation[],
): AnalysisSummaryRow[] {
  const groups = new Map<string, AnalysisObservation[]>();
  observations.forEach((observation) => {
    const key = [
      observation.indicatorId,
      observation.category ?? '',
      observation.entity ?? '',
      observation.period ?? '',
    ].join('|');
    groups.set(key, [...(groups.get(key) ?? []), observation]);
  });
  return [...groups.entries()].map(([key, group]) => {
    const preferred = group.filter(
      (item) => item.normalizationStatus !== 'unknown',
    );
    const pool = preferred;
    const numeric = pool
      .map((item) => item.normalizedValue ?? item.value)
      .filter(
        (value): value is number =>
          typeof value === 'number' && Number.isFinite(value),
      );
    const distinct = new Set(numeric.map((value) => value.toPrecision(12)));
    const sourceIds = [...new Set(group.map((item) => item.sourceId))];
    return {
      key,
      indicatorId: group[0].indicatorId,
      indicatorCode: group[0].indicatorCode,
      indicatorName: group[0].indicatorName,
      unit: group[0].unit,
      ...(group[0].category ? { category: group[0].category } : {}),
      ...(group[0].entity ? { entity: group[0].entity } : {}),
      ...(group[0].period ? { period: group[0].period } : {}),
      value: numeric.length && distinct.size === 1 ? numeric[0] : null,
      observationCount: group.length,
      sourceCount: sourceIds.length,
      duplicateCount: Math.max(group.length - distinct.size, 0),
      conflict: distinct.size > 1,
      sourceIds,
    };
  });
}

function categoryOf(value: Record<string, unknown>): { category?: string } {
  const key = Object.keys(value).find((item) =>
    /^(category|categoryName|分类|类别)$/i.test(item),
  );
  const category = key && value[key] != null ? String(value[key]).trim() : '';
  return category ? { category } : {};
}

function periodAndEntity(value: Record<string, unknown>) {
  const periodEntries = Object.entries(value).filter(
    (entry): entry is [string, string | number] =>
      /^(year|date|period|年份|年度|时间|日期)$/i.test(entry[0]) &&
      ((typeof entry[1] === 'string' && !!entry[1].trim()) ||
        (typeof entry[1] === 'number' && Number.isFinite(entry[1]))),
  );
  // A declared year-end selection deliberately has an annual year alongside
  // its source period. Otherwise preserve the more precise observed period.
  const periodEntry =
    value.periodSelection === 'year_end_stock'
      ? periodEntries.find(([key]) => /^year$/i.test(key))
      : periodEntries.find(
          ([, period]) =>
            /\d{4}/.test(String(period)) &&
            !/^\d{4}年?$/.test(String(period).trim()),
        );
  const period = (periodEntry ?? periodEntries[0])?.[1];
  const entityKey = Object.keys(value).find((key) =>
    /^(entity|entityName|country|countryName|region|province|city|地区|区域|省份|城市|国家|公司|主体)$/i.test(
      key.replace(/\s+/g, ''),
    ),
  );
  return {
    ...(period != null ? { period: String(period) } : {}),
    ...(entityKey && value[entityKey] != null
      ? { entity: normalizeDisplayEntity(String(value[entityKey])) }
      : {}),
  };
}
