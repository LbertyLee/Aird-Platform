import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { Logger } from '@nestjs/common';
import { reportResearchProgress } from './research-progress';
import type { ExaSourceSearchSummary } from '../../research/exa-search.service';
import type {
  ResearchEvaluation,
  ResearchSourcePlan,
} from '../semantic/semantic.types';

export type ResearchIteration = {
  round: number;
  sources: ResearchSourcePlan['sources'];
  evaluation: ResearchEvaluation;
  retrieval: {
    attempted: number;
    succeeded: number;
    failed: number;
    hits: number;
  };
  error?: string;
};

/** Keep distinct page entry points: site-data discovery crawls those paths later. */
function searchIdentity(source: ResearchSourcePlan['sources'][number]): string {
  let scope = source.websiteUrl.trim().toLowerCase();
  try {
    const url = new URL(scope);
    url.hash = '';
    url.search = '';
    url.hostname = url.hostname.replace(/^www\./, '');
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    scope = url.toString();
  } catch {
    // Empty scope denotes an explicitly permitted discovery query.
  }
  const query = source.query
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  return `${scope}\n${query}`;
}

/** Planner -> Searcher -> Evaluator -> Planner; Writer runs only after termination. */
export async function runResearchRetrievalGraph(input: {
  initialPlan: ResearchSourcePlan;
  replan: (
    feedback: ResearchEvaluation,
    previousQueries: string[],
  ) => Promise<ResearchSourcePlan | null>;
  retrieve: (plan: ResearchSourcePlan) => Promise<ExaSourceSearchSummary>;
  evaluate: (
    summary: ExaSourceSearchSummary,
  ) => Promise<ResearchEvaluation | null>;
  maxRounds?: number;
}) {
  const maxRounds = Math.min(5, Math.max(1, Math.floor(input.maxRounds || 3)));
  const logger = new Logger('ResearchRetrievalGraph');
  const State = Annotation.Root({
    summary: Annotation<ExaSourceSearchSummary>,
    plan: Annotation<ResearchSourcePlan>,
    evaluation: Annotation<ResearchEvaluation>,
    round: Annotation<number>,
    history: Annotation<ResearchIteration[]>,
    previousQueries: Annotation<string[]>,
    stopReason: Annotation<string>,
  });
  const graph = new StateGraph(State)
    .addNode('planner', async (state) => {
      await reportResearchProgress({
        stage: state.round === 0 ? 'planning' : 'replanning',
        round: state.round + 1,
        message:
          state.round === 0
            ? '正在规划查询与目标网站'
            : '证据尚不充分，正在规划补充查询',
      });
      let proposed: ResearchSourcePlan | null;
      const startedAt = Date.now();
      try {
        proposed =
          state.round === 0
            ? input.initialPlan
            : await input.replan(state.evaluation, state.previousQueries);
      } catch {
        proposed = null;
      } finally {
        logger.log(
          `Research planner round=${state.round + 1} durationMs=${Date.now() - startedAt}`,
        );
      }
      if (!proposed || proposed.status !== 'ready')
        return { stopReason: 'planning_unavailable' };
      const allowDiscovery =
        input.initialPlan.allowDiscovery && proposed.allowDiscovery;
      const sources = [
        ...proposed.sources.filter(
          (source) =>
            source.query.trim() && (source.websiteUrl || allowDiscovery),
        ),
        ...(allowDiscovery
          ? [proposed.discoveryQueries?.zh, proposed.discoveryQueries?.en]
              .filter((query): query is string => Boolean(query))
              .map((query) => ({
                websiteUrl: '',
                query,
                reason: '在定向查询用完后查找补充来源',
              }))
          : []),
      ].filter((source) => source.query.trim());
      const previous = new Set(
        state.previousQueries.map((value) => {
          const [websiteUrl, ...query] = value.split('\n');
          return searchIdentity({
            websiteUrl,
            query: query.join('\n'),
            reason: '',
          });
        }),
      );
      const fresh = sources.filter((source) => {
        const identity = searchIdentity(source);
        if (previous.has(identity)) return false;
        previous.add(identity);
        return true;
      });
      // After an insufficient round, reserve capacity for new-site discovery.
      // A planned site returning pages is not proof that the data gaps are filled.
      const scoped = fresh.filter((source) => source.websiteUrl);
      const discovery = fresh.filter((source) => !source.websiteUrl);
      const batch =
        state.round > 0 && discovery.length
          ? [...scoped.slice(0, 3), ...discovery.slice(0, 2)]
          : (scoped.length ? scoped : discovery).slice(0, 5);
      if (!batch.length) return { stopReason: 'no_new_queries' };
      return {
        plan: { ...proposed, sources: batch },
        previousQueries: [
          ...state.previousQueries,
          ...batch.map(
            (source) =>
              `${source.websiteUrl}\n${source.query.trim().toLowerCase()}`,
          ),
        ],
      };
    })
    .addNode('searcher', async (state) => {
      await reportResearchProgress({
        stage: 'searching',
        round: state.round + 1,
        message: '正在从选定来源检索证据',
      });
      let extra: ExaSourceSearchSummary;
      let error: string | undefined;
      const startedAt = Date.now();
      try {
        extra = await input.retrieve(state.plan);
      } catch {
        extra = {
          results: [],
          attempted: 1,
          succeeded: 0,
          failed: 1,
          skipped: 0,
        };
        error = '本轮检索失败';
      } finally {
        logger.log(
          `Research searcher round=${state.round + 1} durationMs=${Date.now() - startedAt}`,
        );
      }
      const previous = state.summary;
      return {
        round: state.round + 1,
        summary: {
          results: [...previous.results, ...extra.results],
          attempted: previous.attempted + extra.attempted,
          succeeded: previous.succeeded + extra.succeeded,
          failed: previous.failed + extra.failed,
          skipped: previous.skipped + extra.skipped,
        },
        history: [
          ...state.history,
          {
            round: state.round + 1,
            sources: state.plan.sources,
            retrieval: {
              attempted: extra.attempted,
              succeeded: extra.succeeded,
              failed: extra.failed,
              hits: extra.results.reduce(
                (total, group) => total + group.results.length,
                0,
              ),
            },
            evaluation: {
              sufficient: false,
              reason: '',
              gaps: [],
              coveredNeeds: [],
              evidenceUrls: [],
            },
            error,
          },
        ],
      };
    })
    .addNode('evaluator', async (state) => {
      await reportResearchProgress({
        stage: 'evaluating',
        round: state.round,
        message: '正在评估证据是否足以回答问题',
      });
      let evaluation: ResearchEvaluation | null = null;
      const startedAt = Date.now();
      try {
        evaluation = await input.evaluate(state.summary);
      } catch {
        /* Fail closed. */
      } finally {
        logger.log(
          `Research evaluator round=${state.round} durationMs=${Date.now() - startedAt}`,
        );
      }
      const evaluationUnavailable = !evaluation;
      if (!evaluation)
        evaluation = {
          sufficient: false,
          reason: '充分性评估暂不可用',
          gaps: ['尚未确认全部数据需求是否有可靠证据'],
          coveredNeeds: [],
          evidenceUrls: [],
        };
      const history = state.history.map((item, index) =>
        index === state.history.length - 1 ? { ...item, evaluation } : item,
      );
      const stopReason = evaluation.sufficient
        ? 'sufficient'
        : state.round >= maxRounds
          ? evaluationUnavailable
            ? 'evaluation_unavailable'
            : 'max_rounds'
          : '';
      return { evaluation, history, stopReason };
    })
    .addEdge(START, 'planner')
    .addConditionalEdges('planner', (state) =>
      state.stopReason ? END : 'searcher',
    )
    .addEdge('searcher', 'evaluator')
    .addConditionalEdges('evaluator', (state) =>
      state.stopReason ? END : 'planner',
    )
    .compile();
  const result = await graph.invoke(
    {
      round: 0,
      history: [],
      previousQueries: [],
      stopReason: '',
      summary: {
        results: [],
        attempted: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
      },
    },
    { recursionLimit: maxRounds * 3 + 3 },
  );
  await reportResearchProgress({
    stage: 'writing',
    message: '正在汇总证据并整理中文回答',
  });
  return result;
}
