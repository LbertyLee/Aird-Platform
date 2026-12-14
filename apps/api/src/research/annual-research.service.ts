import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { annualMetricLabels } from '@agent/contracts';
import type {
  AnnualRequirements,
  ResearchSearchResponse,
  RetrievalAction,
  RetrievalTrace,
} from '@agent/contracts';
import { ResearchRepository } from './research.repository';
import {
  WorldBankDataService,
  worldBankObservationUrl,
  worldBankWorkbookUrl,
} from './world-bank-data.service';
import type { OfficialStructuredDataset } from './world-bank-data.service';
import { worldBankAnnualIndicator, QEDS_EXTERNAL_DEBT } from './world-bank-indicators';
import {
  ChinaYearbookDataService,
  htmlYearbookEditions,
} from './china-yearbook-data.service';
import { isProvinceLevelRegion } from '../common/utils/query-regions';
import {
  annualRow,
  annualSourceAllowed,
  assessAnnualCoverage,
  readAnnualTableRows,
} from './annual-observations';
import type { AnnualExchangeRate, AnnualRow } from './annual-observations';
import { reportResearchProgress } from '../modules/search/research-progress';
import { toResearchSourceResponse } from './query-evidence-sources.mapper';
import type { CreateSourceInput, SourceEntity } from './research.types';
import { SiteDataDiscoveryService } from './site-data-discovery.service';
import { ExaSearchService } from './exa-search.service';
import type { ExaSourceSearchSummary } from './exa-search.service';
import type { ResearchSourcePlan } from '../modules/semantic/semantic.types';
import { chinaStatisticsSites } from '../modules/search/china-regional-series-plan';
import { publicResearchWebsite } from '../common/utils/external-search-domain';
import { countryEnglishName } from '../common/utils/query-countries';

@Injectable()
export class AnnualResearchService {
  constructor(
    private readonly repository: ResearchRepository,
    private readonly bank: WorldBankDataService,
    private readonly yearbook: ChinaYearbookDataService,
    private readonly config: ConfigService,
    private readonly discovery: SiteDataDiscoveryService,
    private readonly exa: ExaSearchService,
  ) {}

  async retrieve(
    userId: string,
    scope: AnnualRequirements,
    planSupplementalSources?: () => Promise<ResearchSourcePlan | undefined>,
  ) {
    const rows: AnnualRow[] = [];
    const rates: AnnualExchangeRate[] = [];
    const sources: SourceEntity[] = [];
    const rounds: RetrievalTrace['rounds'] = [];
    const reviewTables: Array<{
      metric: 'regional_gdp_current_cny' | 'regional_goods_trade_total';
      year: number;
      sourceUrl: string;
    }> = [];
    let deadline = Date.now() + 60_000;
    const status = () => assessAnnualCoverage(scope, rows, reviewTables, rates);
    const gapLabels = () =>
      status()
        .coverage.cells.filter((cell) => cell.status !== 'verified')
        .slice(0, 20)
        .map(
          (cell) =>
            `${cell.entity} ${cell.year} ${annualMetricLabels[cell.metric]}`,
        );
    await reportResearchProgress({
      stage: 'searching',
      message: '正在检查已保存年度观测及官方来源',
    });
    let cacheFailed = false;
    const cached = await this.repository
      .findCachedStructuredSources({
        userId,
        indicators: [
          ...scope.metrics,
          ...scope.metrics.map((metric) => annualMetricLabels[metric]),
        ],
        regions: scope.entities.map((entity) => entity.name),
        timeRanges: scope.years.map(String),
      })
      .catch(() => {
        cacheFailed = true;
        return [];
      });
    for (const source of cached) {
      if (
        source.metadata?.annualSnapshot !== true ||
        source.metadata.dataOwner !== userId ||
        !Array.isArray(source.structuredData)
      )
        continue;
      for (const value of source.structuredData) {
        if (!value || typeof value !== 'object' || Array.isArray(value))
          continue;
        const row = value as Record<string, unknown>;
        if (
          row.verification !== 'verified' ||
          !scope.metrics.includes(
            row.indicatorCode as AnnualRow['indicatorCode'],
          )
        )
          continue;
        const entity = scope.entities.find(
          (item) => item.code === row.entityCode,
        );
        if (
          !entity ||
          !scope.years.includes(Number(row.year)) ||
          typeof row.sourceUrl !== 'string' ||
          !annualSourceAllowed(scope, row.sourceUrl)
        )
          continue;
        const parsed = annualRow(
          row.indicatorCode as AnnualRow['indicatorCode'],
          entity,
          Number(row.year),
          row.value,
          row.unit,
          row.sourceUrl,
          typeof row.citation === 'object' && row.citation
            ? row.citation
            : undefined,
        );
        if (parsed)
          rows.push({
            ...parsed,
            originalValue:
              typeof row.originalValue === 'number'
                ? row.originalValue
                : parsed.originalValue,
            originalUnit:
              typeof row.originalUnit === 'string'
                ? row.originalUnit
                : parsed.originalUnit,
          });
      }
    }
    rounds.push({
      round: 1,
      queries: [],
      attempted: 1,
      failed: Number(cacheFailed),
      hits: rows.length,
      gaps: gapLabels(),
      verified: status().coverage.verified,
      actions: [
        {
          kind: 'cache',
          target: '结构化观测缓存',
          status: cacheFailed ? '读取失败' : `取得 ${rows.length} 条数值`,
        },
      ],
    });
    const countryGaps = status().coverage.cells.filter(
      (cell) =>
        cell.status === 'missing' && worldBankAnnualIndicator(cell.metric),
    );
    const bankActions: RetrievalAction[] = [];
    if (countryGaps.length) {
      await reportResearchProgress({
        stage: 'searching',
        message: '正在向世界银行查询缺失的指标和年份',
      });
      const before = rows.length;
      const missing = new Set(
        countryGaps.map((cell) =>
          JSON.stringify([cell.entity, cell.year, cell.metric]),
        ),
      );
      await Promise.all(
        scope.metrics.map(async (metric) => {
          const indicator = worldBankAnnualIndicator(metric);
          const gaps = countryGaps.filter((cell) => cell.metric === metric);
          if (!indicator || !gaps.length) return;
          const names = new Set(gaps.map((cell) => cell.entity));
          const countries = scope.entities.filter(
            (entity) => entity.kind === 'country' && names.has(entity.name),
          );
          const years = [...new Set(gaps.map((cell) => cell.year))].sort(
            (a, b) => a - b,
          );
          const target = worldBankObservationUrl(
            countries.map((item) => item.code),
            indicator.code,
            years[0],
            years.at(-1)!,
          );
          const workbook = worldBankWorkbookUrl(indicator.code);
          if (
            ![target.href, workbook.href].some((url) =>
              annualSourceAllowed(scope, url),
            )
          )
            return;
          const datasets = await this.bank
            .fetch(
              {
                countries: countries.map((entity) => entity.code),
                regions: [],
                entities: [],
                indicators: [indicator.code],
                timeRanges: years.map(String),
                sources: ['World Bank'],
                intent: 'lookup',
                confidence: 1,
                explanation: '按指标请求存在缺口的国家与年份。',
              },
              '',
              ...(scope.sourcePolicy === 'only'
                ? [(url: string) => annualSourceAllowed(scope, url)]
                : []),
            )
            .catch((): OfficialStructuredDataset[] => []);
          const verified: AnnualRow[] = [];
          for (const dataset of datasets) {
            for (const item of dataset.structuredData) {
              const entity = countries.find(
                (country) => country.code === item.countryCode,
              );
              const sourceUrl =
                typeof item.sourceUrl === 'string'
                  ? item.sourceUrl
                  : dataset.sourceUrl;
              const yearEndDebt = metric === QEDS_EXTERNAL_DEBT.catalogCode &&
                item.indicatorCode === QEDS_EXTERNAL_DEBT.code &&
                item.catalogIndicatorCode === metric && item.sourceDatabase === QEDS_EXTERNAL_DEBT.sourceId &&
                item.sourcePeriod === `${item.year}Q4` && item.sourceFrequency === 'quarterly' &&
                item.periodSelection === QEDS_EXTERNAL_DEBT.periodSelection;
              if (
                !entity ||
                (item.indicatorCode !== indicator.code && !yearEndDebt) ||
                !missing.has(
                  JSON.stringify([entity.name, item.year, metric]),
                ) ||
                !annualSourceAllowed(scope, sourceUrl)
              )
                continue;
              const row = annualRow(
                metric,
                entity,
                Number(item.year),
                item.value,
                item.unit,
                sourceUrl,
                {
                  indicator: item.indicatorCode,
                  country: entity.code,
                  year: item.year,
                  ...(yearEndDebt ? { sourcePeriod: item.sourcePeriod, sourceFrequency: item.sourceFrequency,
                    sourceDatabase: item.sourceDatabase, periodSelection: item.periodSelection,
                    sourceLastUpdated: item.sourceLastUpdated,
                    definition: QEDS_EXTERNAL_DEBT.label } : {}),
                },
              );
              if (row) verified.push(row);
            }
          }
          return {
            rows: verified,
            action: {
              kind:
                datasets[0]?.sourceUrl === workbook.href
                  ? ('download' as const)
                  : ('api' as const),
              target: datasets[0]?.sourceUrl ?? target.href,
              status: verified.length
                ? '取得 ' + verified.length + ' 条数值' + (datasets.some((dataset) => dataset.metadata?.provider === 'world-bank-qeds-api')
                  ? '；QEDS 季度外债存量按各年 Q4 年末余额取值，未加总或换汇' : '')
                : '未返回可用数值',
            },
          };
        }),
      ).then((results) => {
        for (const result of results) {
          if (!result) continue;
          rows.push(...result.rows);
          bankActions.push(result.action);
        }
      });
      if (bankActions.length)
        rounds.push({
          round: rounds.length + 1,
          queries: [],
          attempted: bankActions.length,
          hits: rows.length - before,
          failed: bankActions.filter(
            (action) => action.status === '未返回可用数值',
          ).length,
          verified: status().coverage.verified,
          gaps: gapLabels(),
          actions: bankActions,
        });
    }
    if (
      scope.entities.some((entity) => entity.kind === 'region') &&
      status().coverage.status !== 'complete'
    ) {
      const roots = scope.sources.filter(
        (url) =>
          isStatisticsSite(url) &&
          /\.(?:xlsx?|csv|json)$/i.test(new URL(url).pathname),
      );
      if (roots.length) {
        const files = await this.discovery
          .discover(
            roots.map((sourceUrl) => ({ sourceUrl })),
            '年度数据表 下载',
            { deadline, allowUrl: (url) => annualSourceAllowed(scope, url) },
          )
          .catch((): CreateSourceInput[] => []);
        const before = rows.length;
        for (const file of files) {
          if (file.sourceUrl)
            rows.push(
              ...readAnnualTableRows(
                scope,
                file.structuredData,
                file.sourceUrl,
              ),
            );
        }
        rounds.push({
          round: rounds.length + 1,
          queries: [],
          attempted: roots.length,
          failed: roots.length - files.length,
          hits: rows.length - before,
          verified: status().coverage.verified,
          gaps: gapLabels(),
          actions: roots.map((target) => ({
            kind: 'download',
            target,
            status: files.some((file) => file.sourceUrl === target)
              ? '已解析并核对年度字段'
              : '未取得表格',
          })),
        });
      }
      const defaultRounds = Number(this.config.get('RESEARCH_MAX_ROUNDS') ?? 3);
      const limit = Math.min(
        5,
        Math.max(
          2,
          Number.isFinite(defaultRounds) ? Math.floor(defaultRounds) : 3,
        ),
      );
      const years = [
        ...new Set(
          status()
            .coverage.cells.filter(
              (cell) =>
                cell.status === 'missing' &&
                [
                  'regional_gdp_current_cny',
                  'regional_goods_trade_total',
                ].includes(cell.metric) &&
                isProvinceLevelRegion(cell.entity),
            )
            .map((cell) => cell.year),
        ),
      ].sort((a, b) => b - a);
      const historicalYears = years.filter(
        (year) => year < htmlYearbookEditions.last,
      );
      if (
        historicalYears.length &&
        Date.now() < deadline &&
        rounds.length < limit &&
        annualSourceAllowed(scope, 'https://www.stats.gov.cn/sj/ndsj/')
      ) {
        const archiveYears = [
          ...new Set(
            historicalYears.map((year) =>
              Math.max(htmlYearbookEditions.first - 1, year),
            ),
          ),
        ];
        await reportResearchProgress({
          stage: 'discovering',
          message: '正在读取历年统计年鉴 HTML 和 Excel 原表',
        });
        const archiveDeadline = Math.min(deadline, Date.now() + 16_000);
        const results: Awaited<
          ReturnType<ChinaYearbookDataService['inspect']>
        >[] = [];
        for (
          let start = 0;
          start < archiveYears.length && Date.now() < archiveDeadline;
          start += 4
        ) {
          results.push(
            ...(await Promise.all(
              archiveYears
                .slice(start, start + 4)
                .map((year) =>
                  this.yearbook.inspect(
                    scope,
                    year,
                    archiveDeadline,
                    false,
                    true,
                  ),
                ),
            )),
          );
        }
        const before = rows.length;
        const seen = new Set(
          rows
            .filter((row) => row.verification === 'verified')
            .map((row) =>
              JSON.stringify([row.entityCode, row.year, row.indicatorCode]),
            ),
        );
        // Read later releases first and use one edition per observation.
        for (const result of results) {
          for (const row of result.observations) {
            const key = JSON.stringify([
              row.entityCode,
              row.year,
              row.indicatorCode,
            ]);
            if (seen.has(key)) continue;
            seen.add(key);
            rows.push(row);
          }
        }
        const actions = results.flatMap((result) => result.actions);
        rounds.push({
          round: rounds.length + 1,
          queries: [],
          attempted: actions.length,
          failed: actions.filter((action) =>
            /HTTP [45]|失败/.test(action.status),
          ).length,
          hits: rows.length - before,
          verified: status().coverage.verified,
          gaps: gapLabels(),
          actions,
        });
      }
      // The newest observation may not yet have an annual yearbook. Check it
      // together with the previous edition before spending a round on search.
      const yearbookYears = years
        .filter((year) => year >= htmlYearbookEditions.last)
        .slice(
          0,
          Math.max(0, limit - rounds.length - Number(this.exa.configured)) * 2,
        );
      for (
        let offset = 0;
        offset < yearbookYears.length && rounds.length < limit;
        offset += 2
      ) {
        if (Date.now() >= deadline) break;
        const batch = yearbookYears.slice(offset, offset + 2);
        await reportResearchProgress({
          stage: 'discovering',
          message: `正在核对 ${batch.join('、')} 年对应的统计年鉴原表`,
        });
        const actions: RetrievalAction[] = [];
        let hits = 0;
        for (const year of batch) {
          const found = await this.yearbook.inspect(
            scope,
            year,
            deadline,
            !reviewTables.length,
          );
          actions.push(...found.actions);
          hits += found.candidates.length;
          for (const item of found.candidates) {
            reviewTables.push({
              year,
              sourceUrl: item.sourceUrl,
              metric: /地区生产总值/.test(item.label)
                ? 'regional_gdp_current_cny'
                : 'regional_goods_trade_total',
            });
            const text = item.excerpt || item.label;
            sources.push(
              await this.repository.createSource({
                title: `中国统计年鉴 ${item.edition} · ${item.label} · 待复核`,
                origin: 'exa',
                storageType: 'knowledge',
                sourceUrl: item.sourceUrl,
                mimeType: 'image/jpeg',
                textContent: text,
                searchText: item.label,
                recordCount: 0,
                metadata: {
                  annualReview: true,
                  originalImage: item.checksum,
                  edition: item.edition,
                  year,
                },
              }),
            );
          }
        }
        if (actions.length)
          rounds.push({
            round: rounds.length + 1,
            queries: [],
            attempted: actions.length,
            failed: actions.filter((action) =>
              /HTTP [45]|失败/.test(action.status),
            ).length,
            hits,
            verified: status().coverage.verified,
            gaps: gapLabels(),
            actions,
          });
        if (this.exa.configured) break;
      }
      if (
        rounds.length < limit &&
        this.exa.configured &&
        Date.now() < deadline &&
        status().coverage.status !== 'complete'
      ) {
        const gaps = status().coverage.cells.filter(
          (cell) => cell.status === 'missing',
        );
        const planningStartedAt = Date.now();
        const sourcePlan =
          gaps.length && planSupplementalSources
            ? await planSupplementalSources()
            : undefined;
        // Preserve the retrieval budget when source planning is deferred.
        deadline += Date.now() - planningStartedAt;
        const sites = [
          ...new Set([
            ...scope.sources.filter(isStatisticsSite),
            ...(sourcePlan?.sources ?? [])
              .map((site) => site.websiteUrl)
              .filter(isStatisticsSite),
            ...chinaStatisticsSites,
          ]),
        ].filter((url) => annualSourceAllowed(scope, url));
        if (sites.length && gaps.length && Date.now() < deadline) {
          const queries = scope.metrics.flatMap((metric) => {
            const cells = gaps.filter((gap) => gap.metric === metric);
            if (!cells.length) return [];
            const labels = [...new Set(cells.map((cell) => cell.entity))];
            const years = cells.map((cell) => cell.year);
            const lower = Math.min(...years);
            const upper = Math.max(...years);
            const period =
              lower === upper ? String(lower) : lower + '—' + upper;
            return [
              labels.join(' ') +
                ' ' +
                period +
                ' ' +
                annualMetricLabels[metric] +
                ' 统计年鉴 历年原表 数据下载',
            ];
          });
          const targets = sites
            .slice(0, 4)
            .map((websiteUrl) => ({ id: websiteUrl, name: '', websiteUrl }));
          const results = await Promise.all(
            queries.map((query) =>
              this.exa
                .searchSources(query, targets)
                .catch((): ExaSourceSearchSummary => ({
                  results: [],
                  attempted: targets.length,
                  succeeded: 0,
                  failed: targets.length,
                  skipped: 0,
                })),
            ),
          );
          const urls = [
            ...new Set(
              results.flatMap((result) =>
                result.results
                  .slice(0, 4)
                  .flatMap((group) =>
                    group.results.slice(0, 2).map((item) => item.url),
                  ),
              ),
            ),
          ]
            .filter(
              (url) =>
                annualSourceAllowed(scope, url) &&
                annualSourceAllowed(
                  {
                    ...scope,
                    sourcePolicy: 'only',
                    sources: targets.map(({ websiteUrl }) => websiteUrl),
                  },
                  url,
                ),
            )
            .slice(0, 8);
          const files =
            Date.now() < deadline && urls.length
              ? await this.discovery
                  .discover(
                    urls.map((sourceUrl) => ({ sourceUrl })),
                    '年度数据表 下载',
                    {
                      deadline,
                      allowUrl: (url) =>
                        isStatisticsSite(url) &&
                        annualSourceAllowed(scope, url),
                    },
                  )
                  .catch((): CreateSourceInput[] => [])
              : [];
          const before = rows.length;
          for (const file of files) {
            if (file.sourceUrl)
              rows.push(
                ...readAnnualTableRows(
                  scope,
                  file.structuredData,
                  file.sourceUrl,
                ),
              );
          }
          rounds.push({
            round: rounds.length + 1,
            queries: queries.flatMap((query) =>
              targets.map(({ websiteUrl }) => ({ websiteUrl, query })),
            ),
            attempted: results.reduce(
              (count, result) => count + result.attempted,
              0,
            ),
            failed: results.reduce((count, result) => count + result.failed, 0),
            hits: rows.length - before,
            verified: status().coverage.verified,
            gaps: gapLabels(),
            actions: [
              ...queries.map((target, index): RetrievalAction => ({
                kind: 'search',
                target,
                status:
                  '取得 ' +
                  results[index].results.reduce(
                    (count, group) => count + group.results.length,
                    0,
                  ) +
                  ' 个候选入口',
              })),
              ...files.flatMap((file): RetrievalAction[] =>
                file.sourceUrl
                  ? [
                      {
                        kind: 'download',
                        target: file.sourceUrl,
                        status: '已解析，按指标与单位校验',
                      },
                    ]
                  : [],
              ),
            ],
          });
        }
      }
    }
    const inputCells = status().coverage.cells;
    const fxYears = scope.years.filter((year) =>
      scope.entities.some((entity) => {
        const coverage = inputCells;
        return (
          coverage.some(
            (cell) =>
              cell.year === year &&
              cell.entity === entity.name &&
              cell.metric === 'regional_goods_trade_to_gdp' &&
              cell.status === 'insufficient_inputs',
          ) &&
          coverage.some(
            (cell) =>
              cell.year === year &&
              cell.entity === entity.name &&
              cell.metric === 'regional_gdp_current_cny' &&
              cell.status === 'verified',
          ) &&
          coverage.some(
            (cell) =>
              cell.year === year &&
              cell.entity === entity.name &&
              cell.metric === 'regional_goods_trade_total' &&
              cell.status === 'verified' &&
              cell.unit === '美元',
          )
        );
      }),
    );
    if (
      fxYears.length &&
      rounds.length < 5 &&
      Date.now() + 34_000 < deadline &&
      annualSourceAllowed(scope, 'https://api.worldbank.org/v2/')
    ) {
      const datasets = await this.bank
        .fetch(
          {
            countries: ['CHN'],
            regions: [],
            entities: [],
            indicators: ['PA.NUS.FCRF'],
            timeRanges: fxYears.map(String),
            sources: ['World Bank'],
            intent: 'lookup',
            confidence: 1,
            explanation: '核对同年人民币兑美元官方年均汇率。',
          },
          '',
          (url) => annualSourceAllowed(scope, url),
        )
        .catch(() => []);
      for (const dataset of datasets) {
        for (const row of dataset.structuredData) {
          if (
            row.countryCode === 'CHN' &&
            row.indicatorCode === 'PA.NUS.FCRF' &&
            typeof row.value === 'number' &&
            row.value > 0 &&
            fxYears.includes(Number(row.year)) &&
            annualSourceAllowed(scope, dataset.sourceUrl)
          )
            rates.push({
              year: Number(row.year),
              cnyPerUsd: row.value,
              sourceUrl: dataset.sourceUrl,
              indicatorCode: 'PA.NUS.FCRF',
            });
        }
      }
      rounds.push({
        round: rounds.length + 1,
        queries: [],
        attempted: 1,
        failed: rates.length ? 0 : 1,
        hits: rates.length,
        verified: status().coverage.verified,
        gaps: gapLabels(),
        actions: [
          {
            kind: 'api',
            target:
              datasets[0]?.sourceUrl ??
              'https://data.worldbank.org/indicator/PA.NUS.FCRF',
            status: `取得 ${rates.length} 条官方年均汇率`,
          },
        ],
      });
    }
    // Supplement every annual metric/entity combination by remaining coverage,
    // including cases where a source returned pages but no valid observations.
    const configuredRounds = Number(this.config.get('RESEARCH_MAX_ROUNDS') ?? 3);
    const supplementLimit = Math.min(5, Math.max(1, Number.isFinite(configuredRounds) ? Math.floor(configuredRounds) : 3));
    const visitedSupplementUrls = new Set(sources.map((source) => source.sourceUrl).filter(Boolean));
    const metricAttempts = new Map<string, number>();
    const adaptiveBudget = { calls: 8 };
    let supplementalPlan: ResearchSourcePlan | undefined;
    for (let supplementRound = 0; supplementRound < supplementLimit &&
        status().coverage.status !== 'complete' && Date.now() < deadline; supplementRound++) {
      const provider = this.exa.configured ? 'exa' : this.exa.isConfigured?.('deepseek') ? 'deepseek' : undefined;
      const actions: RetrievalAction[] = [];
      const queries: RetrievalTrace['rounds'][number]['queries'] = [];
      let attempted = 0;
      let failed = 0;
      let hits = 0;
      if (provider) {
        if (!supplementRound) {
          const planningStarted = Date.now();
          supplementalPlan = await planSupplementalSources?.().catch(() => undefined);
          deadline += Date.now() - planningStarted;
        }
        const planned = supplementalPlan?.sources ?? [];
        const gaps = status().coverage.cells.filter((cell) => cell.status !== 'verified');
        const missingMetrics = scope.metrics.filter((metric) => gaps.some((cell) => cell.metric === metric));
        // Prioritize least-attempted metrics, including when earlier gaps close.
        const batchSize = Math.max(3, Math.ceil(scope.metrics.length / supplementLimit));
        const batchMetrics = [...missingMetrics].sort((a, b) =>
          (metricAttempts.get(a) ?? 0) - (metricAttempts.get(b) ?? 0)).slice(0, batchSize);
        const tasks = batchMetrics.map((metric) => {
          metricAttempts.set(metric, (metricAttempts.get(metric) ?? 0) + 1);
          const metricGaps = gaps.filter((cell) => cell.metric === metric);
          const gapEntities = scope.entities.filter((entity) => metricGaps.some((cell) => cell.entity === entity.name));
          const gapYears = [...new Set(metricGaps.map((cell) => cell.year))];
          const query = [gapEntities.map((entity) => entity.kind === 'country' ? countryEnglishName(entity.code) : entity.name).join(' '),
            worldBankAnnualIndicator(metric)?.label ?? annualMetricLabels[metric],
            gapYears.join(' '), supplementRound === 0 ? 'annual data table download'
              : supplementRound === 1 ? 'official national statistics historical series csv excel'
                : 'statistical yearbook alternative sources annual observations'].join(' ');
          const sites = [...new Set([...scope.sources, ...planned.map((source) => source.websiteUrl)])]
            .filter((url) => publicResearchWebsite(url) && annualSourceAllowed(scope, url));
          // A preferred site returning an irrelevant page must not keep all
          // later attempts bound to that site. Only explicit restrictions persist.
          const targets = scope.sourcePolicy === 'only' || !supplementRound ? sites : [];
          queries.push(...(targets.length ? targets : ['']).map((websiteUrl) => ({ websiteUrl, query })));
          return scope.sourcePolicy === 'only'
            ? this.exa.searchSources(query, targets.map((websiteUrl) => ({ id: websiteUrl, name: '', websiteUrl })), provider)
            : this.exa.discoverSources(query, targets, provider);
        });
        const settled = await Promise.allSettled(tasks);
        const urls = new Set<string>();
        for (const item of settled) {
          if (item.status === 'rejected') { attempted++; failed++; continue; }
          attempted += item.value.attempted;
          failed += item.value.failed;
          const candidates = item.value.results.flatMap((group) => group.results)
            .filter((candidate) => publicResearchWebsite(candidate.url) && annualSourceAllowed(scope, candidate.url));
          hits += candidates.length;
          candidates.filter((candidate) => !visitedSupplementUrls.has(candidate.url)).forEach((candidate) => urls.add(candidate.url));
        }
        actions.push({ kind: 'search', target: '年度数据跨来源补查', status: urls.size
          ? `取得 ${urls.size} 个候选页面；继续下载并核对统计口径`
          : failed ? '网站补查请求未成功，未取得可用于下载的页面'
            : '本轮网站补查未找到候选页面' });
        const downloadUrls = [...urls].slice(0, 4);
        downloadUrls.forEach((url) => visitedSupplementUrls.add(url));
        const files = urls.size && Date.now() < deadline ? await this.discovery.discover(
          downloadUrls.map((sourceUrl) => ({ sourceUrl })),
          queries[0]?.query ?? 'annual data table download',
          { deadline, adaptiveBudget, allowUrl: (url) => annualSourceAllowed(scope, url), structuredIntent: true,
            context: { metrics: missingMetrics.map((metric) => worldBankAnnualIndicator(metric)?.label ?? annualMetricLabels[metric]),
              metricCodes: missingMetrics.map((metric) => ({ code: metric, label: annualMetricLabels[metric], unit: worldBankAnnualIndicator(metric)?.unit })),
              entityCodes: scope.entities.map((entity) => ({ code: entity.code, name: entity.name })),
              allowYearEndStock: true,
              periods: scope.years.map(String), intent: 'metric_query' } },
        ).catch((): CreateSourceInput[] => []) : [];
        for (const file of files) {
          if (!file.sourceUrl || !annualSourceAllowed(scope, file.sourceUrl)) continue;
          if (sources.some((source) => source.sourceUrl === file.sourceUrl)) continue;
          const verified = readAnnualTableRows(scope, file.structuredData, file.sourceUrl);
          rows.push(...verified);
          // Keep original tables available even when their frequency/currency or
          // headings do not satisfy the requested annual metric contract.
          sources.push(await this.repository.createSource({ ...file, metadata: {
            ...file.metadata, annualReview: true, dataOwner: userId,
            annualVerifiedRows: verified.length,
          } }));
          actions.push({ kind: 'download', target: file.sourceUrl, status: verified.length
            ? `已核验 ${verified.length} 条年度数值`
            : file.metadata?.adaptiveExtraction && typeof file.metadata.adaptiveExtraction === 'object'
              ? `已取得来源；模型提取 ${(file.metadata.adaptiveExtraction as { accepted?: number }).accepted ?? 0} 条原始观测，年度/单位/指标口径未通过核验。${String((file.metadata.adaptiveExtraction as { reason?: string }).reason ?? '').slice(0, 300)}`
              : '已取得原始表格，年度、单位或指标口径待核验；未计入有效观测' });
        }
      } else {
        actions.push({ kind: 'search', target: '年度数据跨来源补查', status: '未配置可用联网搜索服务，未执行网站补查' });
      }
      rounds.push({ round: rounds.length + 1, queries, attempted, failed, hits,
        verified: status().coverage.verified, gaps: gapLabels(), actions });
      if (!provider) break;
    }
    const result = status();
    return {
      ...result,
      sources,
      trace: {
        rounds,
        stopReason:
          result.coverage.status === 'complete'
            ? 'sufficient'
            : Date.now() >= deadline
              ? 'budget_exhausted'
              : sources.length
                ? 'review_required'
                : rounds.length > 1 &&
                    rounds
                      .slice(1)
                      .every(
                        (round) =>
                          round.attempted > 0 &&
                          round.failed === round.attempted,
                      )
                  ? 'sources_unavailable'
                  : 'no_new_queries',
      } satisfies RetrievalTrace,
    };
  }

  async saveObservations(
    userId: string,
    scope: AnnualRequirements,
    rows: AnnualRow[],
  ) {
    if (!rows.length) return;
    const checksum = createHash('sha256')
      .update(JSON.stringify([userId, rows]))
      .digest('hex');
    const title = '已核验年度数据';
    return this.repository.createSource(
      {
        title,
        origin: 'local',
        storageType: 'structured',
        mimeType: 'application/json',
        textContent: rows
          .map(
            (row) =>
              `${row.entity} ${row.year} ${row.indicator} ${row.value} ${row.unit}`,
          )
          .join('\n'),
        searchText: scope.metrics.join(' '),
        structuredData: rows,
        recordCount: rows.length,
        metadata: {
          annualSnapshot: true,
          contentMode: 'structured',
          isPublic: false,
          dataOwner: userId,
          checksum,
        },
      },
      `annual-${checksum}`,
    );
  }

  toSources(sources: SourceEntity[]): ResearchSearchResponse['sources'] {
    return sources.map(toResearchSourceResponse);
  }
}

function isStatisticsSite(url: string) {
  try {
    return /\.gov\.cn$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}
