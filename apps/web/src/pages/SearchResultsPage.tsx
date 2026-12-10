import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  AlertCircle,
  CheckCircle2,
  Database,
  ExternalLink,
  FileText,
  Link2,
  Globe2,
  Search,
  Upload,
  LoaderCircle,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import type {
  LoginResponse,
  ResearchSearchResponse,
  ResearchSource,
  ResearchSearchProgress,
  ResearchTableMapping,
} from '@agent/contracts';
import {
  annualMetricLabels,
  formatResearchNumber,
  researchTableMappingSchema,
} from '@agent/contracts';
import ResearchReport from '../components/ResearchReport';
import ReanalysisProgress from '../components/ReanalysisProgress';
import DepositKnowledgeModal from '../components/DepositKnowledgeModal';
import { knowledgeSourceAttribution } from '../utils/knowledge-source';
import { sourceBodyText, sourceCardTitle, sourceDisplayText } from '../utils/source-display-text';
import ConfirmDialog from '../components/ConfirmDialog';
import ResearchLayout from '../layouts/ResearchLayout';
import {
  createAnalysisSession,
  getRecentAnalysisSessions,
  getKnowledgeSourcePreview,
  type KnowledgeSourcePreview,
  getResearchHistory,
  deleteResearchHistory,
  SearchClientTimeoutError,
  searchDataAnalysisAsync,
  SEARCH_MAX_WAIT_MS,
  type ResearchHistoryItem,
  type AnalysisSession,
} from '../api/data-analysis';
import {
  addResearchSourceLink,
  carryResearchSources,
  apiErrorMessage,
  generateResearchReport,
  uploadSupplementalResearchFiles,
} from '../api/research';
import { isMembershipRequiredError } from '../api/membership';
import {
  buildSearchWorkflowSteps,
  type PendingSearchJob,
} from '../search-progress';
import { renderMarkdown } from '../utils/markdown';
import { browsableExternalUrl } from '../utils/browsable-external-url';
import { rememberResearchCustomOptions } from '../research-custom-options';
import {
  buildSemanticParseSummary,
  formatSemanticList,
} from '../semantic-parse-summary';
import './SearchResultsPage.css';

type SearchFailureKind = 'client_timeout' | 'cancelled' | 'server' | null;

const ANALYSIS_RECOVERY_WINDOW_MS = 90_000;
const ANALYSIS_RECOVERY_POLL_MS = 3_000;
const MAX_ANALYSIS_SOURCES = 100; // AnalysisSessionService request limit.
const annualCellStatus = {
  missing: '缺失',
  pending_review: '待复核',
  conflict: '来源数值冲突',
  insufficient_inputs: '缺少同口径计算输入',
};
const annualStopReason: Record<string, string> = {
  sufficient: '年度数据已齐全',
  budget_exhausted: '已达到查询预算',
  review_required: '已找到原表，仍需复核',
  sources_unavailable: '本次无法从数据来源取得可用结果',
  no_new_queries: '没有更多符合条件的取数路径',
};

function TableMappingForm({
  source,
  disabled,
  onApply,
}: {
  source: ResearchSource;
  disabled: boolean;
  onApply: (mapping: ResearchTableMapping) => void;
}) {
  const [mapping, setMapping] = useState({
    sourceId: source.id,
    entityField: '',
    yearField: '',
    valueField: '',
    label: '',
    unit: '',
  });
  const [activeSheet, setActiveSheet] = useState('');
  const [wideYears, setWideYears] = useState(false);
  const rows = (
    Array.isArray(source.structuredData) ? source.structuredData : []
  ).filter(
    (row): row is Record<string, unknown> =>
      Boolean(row) && typeof row === 'object' && !Array.isArray(row),
  );
  const sheets = [
    ...new Set(
      rows.flatMap((row) =>
        typeof row.__sheet === 'string' ? [row.__sheet] : [],
      ),
    ),
  ];
  const sheet = activeSheet || sheets[0];
  const sample = (
    sheet ? rows.filter((row) => row.__sheet === sheet) : rows
  ).slice(0, 5);
  const columns = [
    ...new Set(sample.flatMap((row) => Object.keys(row))),
  ].filter((key) => !key.startsWith('__'));
  const parsed = researchTableMappingSchema.safeParse({
    ...mapping,
    sheet,
    entityField: mapping.entityField || undefined,
    ...(wideYears
      ? {
          yearField: undefined,
          valueField: undefined,
          yearColumns: columns.filter((key) =>
            /^(?:19|20|21)\d{2}年?$/.test(key),
          ),
        }
      : {}),
  });
  if (columns.length < 2) return null;
  return (
    <details className="result-query-card">
      <summary>确认表格字段 · {sourceCardTitle(source.title, source.sourceUrl)}</summary>
      {sheets.length > 1 && (
        <label>
          工作表{' '}
          <select
            value={sheet}
            onChange={(event) => {
              setActiveSheet(event.target.value);
              setWideYears(false);
              setMapping({
                ...mapping,
                entityField: '',
                yearField: '',
                valueField: '',
              });
            }}
          >
            {sheets.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </label>
      )}
      <div className="research-table-scroll">
        <table>
          <thead>
            <tr>
              {columns.map((key) => (
                <th key={key}>{key}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sample.map((row, index) => (
              <tr key={index}>
                {columns.map((key) => (
                  <td key={key}>{String(row[key] ?? '')}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="research-table-mapping">
        {columns.some((key) => /^(?:19|20|21)\d{2}年?$/.test(key)) && (
          <label>
            <input
              type="checkbox"
              checked={wideYears}
              onChange={(event) => setWideYears(event.target.checked)}
            />
            年份横向排列
          </label>
        )}
        {(
          [
            ['entityField', '地区列（可选）'],
            ['yearField', '年份列'],
            ['valueField', '数值列'],
          ] as const
        )
          .filter(([key]) => !wideYears || key === 'entityField')
          .map(([key, label]) => (
            <label key={key}>
              {label}
              <select
                value={mapping[key]}
                onChange={(event) =>
                  setMapping({ ...mapping, [key]: event.target.value })
                }
              >
                <option value="">请选择</option>
                {columns.map((column) => (
                  <option key={column}>{column}</option>
                ))}
              </select>
            </label>
          ))}
        <label>
          指标名称
          <input
            value={mapping.label}
            onChange={(event) =>
              setMapping({ ...mapping, label: event.target.value })
            }
          />
        </label>
        <label>
          单位
          <input
            value={mapping.unit}
            onChange={(event) =>
              setMapping({ ...mapping, unit: event.target.value })
            }
          />
        </label>
        <button
          type="button"
          disabled={disabled || !parsed.success}
          onClick={() => {
            if (parsed.success) onApply(parsed.data);
          }}
        >
          应用映射并分析
        </button>
      </div>
    </details>
  );
}

export default function SearchResultsPage({
  session,
  result,
  pendingSearch,
  selectedIds,
  onSelectionChange,
  onResult,
  onClearPending,
  onHistorySelect,
  onAnalysisPending,
  onAnalysisReady,
  onSearchFailed,
  onLogout,
  onBack,
}: {
  session: LoginResponse | null;
  result: ResearchSearchResponse | null;
  pendingSearch: PendingSearchJob | null;
  selectedIds: string[];
  onSelectionChange: (ids: string[]) => void;
  onResult: (result: ResearchSearchResponse) => void;
  onClearPending: () => void;
  onHistorySelect: (result: ResearchSearchResponse) => void;
  onAnalysisPending: (pending: boolean) => void;
  onAnalysisReady: (id: string | null) => void;
  onSearchFailed: (failed: boolean) => void;
  onLogout: () => void;
  onBack: () => void;
}) {
  const navigate = useNavigate();
  const { key: locationKey } = useLocation();
  const [tab, setTab] = useState<'all' | 'exa' | 'local'>('all');
  const [active, setActive] = useState<ResearchSource | undefined>(undefined);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [knowledgePreview, setKnowledgePreview] =
    useState<KnowledgeSourcePreview>();
  const [history, setHistory] = useState<ResearchHistoryItem[]>([]);
  const [depositOpen, setDepositOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [linkTitle, setLinkTitle] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [linkDescription, setLinkDescription] = useState('');
  const [supplementFiles, setSupplementFiles] = useState<File[]>([]);
  const [supplementBusy, setSupplementBusy] = useState(false);
  const [queryDraft, setQueryDraft] = useState(result?.query ?? '');
  const [reanalyzing, setReanalyzing] = useState(false);
  const [reanalysisStep, setReanalysisStep] = useState(0);
  const [highlightedSourceId, setHighlightedSourceId] = useState<string>();
  const [depositInfo, setDepositInfo] = useState('');
  const [progressStatus, setProgressStatus] = useState<
    'running' | 'done' | 'error'
  >(pendingSearch ? 'running' : 'done');
  const [searchError, setSearchError] = useState('');
  const [searchFailureKind, setSearchFailureKind] =
    useState<SearchFailureKind>(null);
  const [jobStartedAt, setJobStartedAt] = useState(
    pendingSearch?.startedAt ?? Date.now(),
  );
  const [elapsedSec, setElapsedSec] = useState(0);
  const [liveProgress, setLiveProgress] =
    useState('正在理解问题并规划检索来源');
  const [liveStage, setLiveStage] =
    useState<ResearchSearchProgress['stage']>('planning');
  const [creatingAnalysis, setCreatingAnalysis] = useState(false);
  const [savedAnalysis, setSavedAnalysis] = useState<AnalysisSession>();
  const [savedAnalysisLoading, setSavedAnalysisLoading] = useState(false);
  const [savedAnalysisError, setSavedAnalysisError] = useState(false);
  const [savedAnalysisAttempt, setSavedAnalysisAttempt] = useState(0);
  const [actionError, setActionError] = useState('');
  const [deletingHistoryId, setDeletingHistoryId] = useState<string | null>(
    null,
  );
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const analysisAbortRef = useRef<AbortController | null>(null);
  const automaticAnalysisRef = useRef<{
    runId: string;
    sourceIds: string[];
  } | null>(null);
  const reanalysisAbortRef = useRef<AbortController | null>(null);
  const analysisRunRef = useRef(result?.runId);
  analysisRunRef.current = pendingSearch ? undefined : result?.runId;
  const locationKeyRef = useRef(locationKey);
  locationKeyRef.current = locationKey;

  useEffect(
    () => () => {
      analysisAbortRef.current?.abort();
      reanalysisAbortRef.current?.abort();
    },
    [],
  );
  const displayQuery = pendingSearch?.query || result?.query || '';
  const annualSourceLinks = useMemo(() => {
    const links = new Map<string, Set<string>>();
    for (const cell of result?.coverage?.cells ?? []) {
      if (cell.status !== 'verified') continue;
      for (const url of cell.sourceUrls) {
        const labels = links.get(url) ?? new Set<string>();
        labels.add(annualMetricLabels[cell.metric]);
        links.set(url, labels);
      }
    }
    return [...links];
  }, [result?.coverage]);
  useEffect(() => {
    setQueryDraft(result?.query ?? '');
    setHighlightedSourceId(undefined);
  }, [result?.runId, result?.query]);
  useEffect(() => {
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
    setCreatingAnalysis(false);
    onAnalysisPending(false);
    setActive(undefined);
    setActionError('');
    setSavedAnalysis(undefined);
    setSavedAnalysisError(false);
    if (!result?.runId || !session?.accessToken || pendingSearch) {
      setSavedAnalysisLoading(false);
      return;
    }
    const controller = new AbortController();
    setSavedAnalysisLoading(true);
    const automatic =
      automaticAnalysisRef.current?.runId === result.runId
        ? automaticAnalysisRef.current
        : null;
    function startAutomaticAnalysis() {
      if (!automatic || !result || automaticAnalysisRef.current !== automatic)
        return;
      automaticAnalysisRef.current = null;
      void runAnalysis(result, automatic.sourceIds);
    }
    void getRecentAnalysisSessions([result.runId], controller.signal)
      .then((sessions) => {
        if (!controller.signal.aborted) {
          const saved = sessions.find(
            (item) =>
              item.runId === result.runId &&
              (!automatic ||
                sameSourceSelection(
                  item.selectedSourceIds,
                  automatic.sourceIds,
                )),
          );
          setSavedAnalysis(saved);
          if (saved) {
            if (automatic) {
              automaticAnalysisRef.current = null;
              onAnalysisReady(saved.id);
            }
            const availableIds = new Set(
              result.sources.map((source) => source.id),
            );
            onSelectionChange(
              saved.selectedSourceIds.filter((id) => availableIds.has(id)),
            );
          } else {
            startAutomaticAnalysis();
          }
        }
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setSavedAnalysisError(true);
        startAutomaticAnalysis();
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setSavedAnalysisLoading(false);
        }
      });
    return () => controller.abort();
  }, [
    result?.runId,
    session?.accessToken,
    pendingSearch,
    savedAnalysisAttempt,
  ]);
  useEffect(() => {
    if (!pendingSearch) {
      setProgressStatus('done');
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    searchAbortRef.current = controller;
    setJobStartedAt(pendingSearch.startedAt);
    setProgressStatus('running');
    setLiveProgress('正在理解问题并规划检索来源');
    setLiveStage('planning');
    onSearchFailed(false);
    setSearchError('');
    setSearchFailureKind(null);
    setDepositInfo('');
    setActive(undefined);

    void (async () => {
      try {
        const next = await searchDataAnalysisAsync(
          pendingSearch.query,
          pendingSearch.filters,
          pendingSearch.mode,
          controller.signal,
          undefined,
          (snapshot) => {
            if (!cancelled && snapshot.progress) {
              const { round, message } = snapshot.progress;
              setLiveStage(snapshot.progress.stage);
              setLiveProgress(`${round ? `第 ${round} 轮 · ` : ''}${message}`);
            }
          },
          `${pendingSearch.startedAt}:${searchAttempt}`,
          pendingSearch.model,
          false,
          pendingSearch.requirements,
        );
        if (cancelled) return;
        const sourceIds = [
          ...new Set(
            next.sources
              .filter((source) => !source.userAdded)
              .map((source) => source.id),
          ),
        ].slice(0, MAX_ANALYSIS_SOURCES);
        automaticAnalysisRef.current = sourceIds.length
          ? { runId: next.runId, sourceIds }
          : null;
        onSelectionChange(sourceIds);
        setProgressStatus('done');
        onResult(next);
      } catch (err) {
        if (cancelled) return;
        if (isMembershipRequiredError(err)) {
          onClearPending();
          navigate('/membership?reason=points_low', { replace: true });
          return;
        }
        setProgressStatus('error');
        onSearchFailed(true);
        if (err instanceof SearchClientTimeoutError) {
          setSearchFailureKind('client_timeout');
          setSearchError(
            `已等待 ${Math.round(SEARCH_MAX_WAIT_MS / 1000 / 60)} 分钟，页面已停止等待。服务端可能仍在检索，请稍后从历史记录查看结果。`,
          );
        } else if (isRequestCancelled(err)) {
          setSearchFailureKind('cancelled');
          setSearchError('本次检索已取消。');
        } else {
          setSearchFailureKind('server');
          setSearchError(apiErrorMessage(err));
        }
      } finally {
        if (searchAbortRef.current === controller) {
          searchAbortRef.current = null;
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only re-run when a new job starts
  }, [pendingSearch?.startedAt, pendingSearch?.query, searchAttempt]);

  useEffect(() => {
    setPreviewFailed(false);
    setKnowledgePreview(undefined);
    if (!active || active.storageType === 'structured') return;
    let cancelled = false;
    void getKnowledgeSourcePreview(active.id)
      .then((preview) => {
        if (!cancelled) setKnowledgePreview(preview);
      })
      .catch(() => {
        if (!cancelled) setPreviewFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [active, previewAttempt]);

  function retryPreview() {
    setPreviewFailed(false);
    setKnowledgePreview(undefined);
    setPreviewAttempt((attempt) => attempt + 1);
  }

  useEffect(() => {
    if (!result) return;
    if (session) {
      void getResearchHistory()
        .then(setHistory)
        .catch(() => undefined);
      return;
    }
    try {
      const key = 'research:history';
      const current = JSON.parse(
        window.localStorage.getItem(key) || '[]',
      ) as ResearchHistoryItem[];
      const next = [
        {
          id: result.runId,
          result,
          query: result.query,
          createdAt: new Date().toISOString(),
        },
        ...current.filter((item) => item.result.runId !== result.runId),
      ].slice(0, 20);
      window.localStorage.setItem(key, JSON.stringify(next));
      setHistory(next);
    } catch {
      setHistory([]);
    }
  }, [result, session]);

  const sources = useMemo(() => {
    const list = result?.sources ?? [];
    return list.filter(
      (source) =>
        tab === 'all' ||
        (tab === 'exa' ? source.origin === 'exa' : source.origin !== 'exa'),
    );
  }, [result?.sources, tab]);
  const selectedSources = useMemo(
    () => (result?.sources ?? []).filter((s) => selectedIds.includes(s.id)),
    [result?.sources, selectedIds],
  );
  const allSources = result?.sources ?? [];
  const exaCount = allSources.filter((s) => s.origin === 'exa').length;
  const localCount = allSources.length - exaCount;
  const running = progressStatus === 'running';

  useEffect(() => {
    if (!running) return;
    const update = () =>
      setElapsedSec(Math.max(0, (Date.now() - jobStartedAt) / 1000));
    update();
    const timer = window.setInterval(update, 500);
    return () => window.clearInterval(timer);
  }, [running, jobStartedAt]);

  const currentAnalysis =
    !running && savedAnalysis?.runId === result?.runId
      ? savedAnalysis
      : undefined;
  const selectionChanged = Boolean(
    currentAnalysis &&
    !sameSourceSelection(selectedIds, currentAnalysis.selectedSourceIds),
  );
  const analysisToOpen =
    !selectionChanged || !selectedSources.length ? currentAnalysis : undefined;
  const analysisStatusMessage = creatingAnalysis
    ? '正在提取来源中的数据并生成分析表。'
    : currentAnalysis?.status === 'partial'
      ? '研究报告已生成，部分指标或年份缺少数据。可在工作台查看缺项与口径。'
      : currentAnalysis?.status === 'ready'
        ? '研究报告已生成。可进入工作台调整数据与图表。'
        : savedAnalysisLoading
          ? '正在查找已保存的分析…'
          : savedAnalysisError
            ? '历史分析查找失败，请重试。'
            : allSources.length
              ? '检索已完成，可使用现有来源生成分析表。'
              : '未找到可用于分析的来源。';
  const progressStages = buildSearchWorkflowSteps({
    status: reanalyzing ? 'running' : progressStatus,
    stage: reanalyzing ? 'planning' : liveStage,
    hasResult: Boolean(result),
    creatingAnalysis,
    analysisStatus: currentAnalysis?.status,
    hasReport: Boolean(currentAnalysis),
  });

  const semanticSummary = useMemo(
    () => buildSemanticParseSummary(result),
    [result],
  );

  useEffect(() => {
    if (semanticSummary?.metrics.length) {
      rememberResearchCustomOptions('indicators', semanticSummary.metrics);
    }
  }, [semanticSummary]);

  const showSemanticPending =
    running && !semanticSummary && progressStages[0]?.state === 'done';

  function retrySearch() {
    if (!pendingSearch || running) return;
    setSearchAttempt((attempt) => attempt + 1);
  }

  function cancelSearch() {
    searchAbortRef.current?.abort();
    onClearPending();
    navigate('/research', { replace: true });
  }

  function openDeposit() {
    if (!selectedIds.length || !result) return;
    if (!session) {
      navigate('/login');
      return;
    }
    setDepositOpen(true);
  }

  function appendSources(added: ResearchSource[]) {
    if (!result || !added.length) return;
    const byId = new Map(result.sources.map((source) => [source.id, source]));
    added.forEach((source) => byId.set(source.id, source));
    onResult({ ...result, sources: [...byId.values()] });
  }

  async function submitSupplementalLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!result || !linkTitle.trim() || !linkUrl.trim()) return;
    setSupplementBusy(true);
    setActionError('');
    try {
      const source = await addResearchSourceLink(result.runId, {
        title: linkTitle.trim(),
        url: linkUrl.trim(),
        description: linkDescription.trim() || undefined,
      });
      appendSources([source]);
      setLinkOpen(false);
      setLinkTitle('');
      setLinkUrl('');
      setLinkDescription('');
    } catch (error) {
      setActionError(apiErrorMessage(error));
    } finally {
      setSupplementBusy(false);
    }
  }

  async function submitSupplementalFiles() {
    if (!result || !supplementFiles.length) return;
    setSupplementBusy(true);
    setActionError('');
    try {
      const items = await uploadSupplementalResearchFiles(
        result.runId,
        supplementFiles,
      );
      appendSources(
        items.flatMap((item) => ('source' in item ? [item.source] : [])),
      );
      const failures = items.filter((item) => 'error' in item);
      if (failures.length)
        setActionError(
          failures
            .map((item) =>
              'error' in item ? `${item.fileName}：${item.error}` : '',
            )
            .join('；'),
        );
      setSupplementFiles([]);
      if (!failures.length) setUploadOpen(false);
    } catch (error) {
      setActionError(apiErrorMessage(error));
    } finally {
      setSupplementBusy(false);
    }
  }

  async function reanalyzeInPlace() {
    if (
      !result ||
      !queryDraft.trim() ||
      !selectedSources.length ||
      reanalyzing ||
      creatingAnalysis ||
      savedAnalysisLoading
    )
      return;
    const query = queryDraft.trim();
    const previous = result;
    const hasFilters = Object.values(previous.filters ?? {}).some(
      (values) => values.length > 0,
    );
    const previousIds = new Set(previous.sources.map((source) => source.id));
    const selected = new Set(selectedSources.map((source) => source.id));
    const controller = new AbortController();
    reanalysisAbortRef.current?.abort();
    reanalysisAbortRef.current = controller;
    setReanalyzing(true);
    setReanalysisStep(0);
    setActionError('');
    setLiveProgress('正在重新理解问题并检索来源…');
    document
      .querySelector('.results-center')
      ?.scrollTo?.({ top: 0, behavior: 'smooth' });
    try {
      const next = await searchDataAnalysisAsync(
        query,
        previous.filters,
        previous.mode,
        controller.signal,
        SEARCH_MAX_WAIT_MS,
        (snapshot) => {
          if (!controller.signal.aborted && snapshot.progress) {
            setLiveProgress(snapshot.progress.message);
            setReanalysisStep(snapshot.progress.stage === 'planning' ? 0 : 1);
          }
        },
        `reanalyze:${previous.runId}:${Date.now()}`,
        previous.model,
        true,
        ...(query === previous.query && !hasFilters && previous.requirements
          ? [previous.requirements]
          : []),
      );
      if (
        controller.signal.aborted ||
        reanalysisAbortRef.current !== controller
      )
        return;
      setReanalysisStep(2);
      setLiveProgress('检索完成，正在保留原来源并整理新的初步结果…');
      const preserved = await carryResearchSources(
        next.runId,
        previous.runId,
        [...previousIds],
        controller.signal,
      );
      const merged = new Map(next.sources.map((source) => [source.id, source]));
      preserved.forEach((source) => {
        if (!merged.has(source.id)) merged.set(source.id, source);
      });
      const sourceIds = [
        ...new Set([
          ...selected,
          ...next.sources
            .filter((source) => !previousIds.has(source.id))
            .map((source) => source.id),
        ]),
      ];
      setReanalysisStep(3);
      setLiveProgress('正在基于所选来源生成最新报告，完成后将自动更新…');
      const report = await generateResearchReport(
        query,
        sourceIds,
        controller.signal,
        next.runId,
      );
      if (
        controller.signal.aborted ||
        reanalysisAbortRef.current !== controller
      )
        return;
      setSavedAnalysis(undefined);
      onResult({
        ...next,
        query,
        sources: [...merged.values()],
        answer: report.markdown,
        answerSourceIds: sourceIds,
      });
      onSelectionChange(sourceIds);
      onAnalysisReady(null);
    } catch (error) {
      if (!controller.signal.aborted) {
        setActionError(
          error instanceof SearchClientTimeoutError
            ? `重新分析已等待 ${Math.round(SEARCH_MAX_WAIT_MS / 1000 / 60)} 分钟，页面已停止等待。服务端任务可能仍在运行，请稍后查看历史记录。`
            : apiErrorMessage(error),
        );
      }
    } finally {
      if (reanalysisAbortRef.current === controller) {
        reanalysisAbortRef.current = null;
        setReanalyzing(false);
      }
    }
  }

  function highlightCitationSource(source: ResearchSource) {
    setHighlightedSourceId(source.id);
    if (source.origin === 'exa') setTab('exa');
    else if (localCount > 0) setTab('local');
    window.requestAnimationFrame(() => {
      const card = document.getElementById(`research-source-${source.id}`);
      card?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    });
  }

  function openWorkbench(id: string) {
    navigate(`/analysis?sessionId=${encodeURIComponent(id)}&view=matrix`);
  }

  function enterAnalysis(
    sourceIds = selectedSources.map((source) => source.id),
    tableMapping?: ResearchTableMapping,
  ) {
    if (!result || running || savedAnalysisLoading || reanalyzing) return;
    void runAnalysis(result, sourceIds, tableMapping, locationKey);
  }

  async function runAnalysis(
    searchResult: ResearchSearchResponse,
    sourceIds: string[],
    tableMapping?: ResearchTableMapping,
    openFromLocation?: string,
  ) {
    if (!sourceIds.length || analysisAbortRef.current) return;
    const controller = new AbortController();
    analysisAbortRef.current = controller;
    const { runId, query } = searchResult;
    setCreatingAnalysis(true);
    onAnalysisPending(true);
    setActionError('');
    const complete = (analysis: AnalysisSession) => {
      setSavedAnalysis(analysis);
      setSavedAnalysisError(false);
      onAnalysisReady(analysis.id);
      if (
        openFromLocation !== undefined &&
        openFromLocation === locationKeyRef.current
      )
        openWorkbench(analysis.id);
    };
    try {
      const analysis = await createAnalysisSession(
        {
          runId,
          query,
          sourceIds,
          tableMapping,
        },
        controller.signal,
      );
      if (
        analysisAbortRef.current !== controller ||
        controller.signal.aborted ||
        analysisRunRef.current !== runId
      )
        return;
      complete(analysis);
    } catch (error) {
      if (
        analysisAbortRef.current !== controller ||
        controller.signal.aborted ||
        analysisRunRef.current !== runId
      )
        return;
      if (!tableMapping && isGatewayTimeout(error)) {
        setActionError('服务响应超时，正在确认分析结果是否已保存...');
        const recovered = await recoverAnalysisSession(
          runId,
          sourceIds,
          controller,
        );
        if (
          analysisAbortRef.current !== controller ||
          controller.signal.aborted ||
          analysisRunRef.current !== runId
        )
          return;
        if (recovered) {
          complete(recovered);
          return;
        }
      }
      setActionError(
        controller.signal.aborted
          ? '已停止等待，后台分析仍会继续。再次进入分析可继续读取结果。'
          : isGatewayTimeout(error)
            ? '分析服务返回 504 超时，未能确认结果。请稍后重试；已完成的分析会话会自动复用。'
            : apiErrorMessage(error),
      );
    } finally {
      if (analysisAbortRef.current === controller) {
        analysisAbortRef.current = null;
        setCreatingAnalysis(false);
        onAnalysisPending(false);
      }
    }
  }

  function cancelAnalysis() {
    const controller = analysisAbortRef.current;
    analysisAbortRef.current = null;
    controller?.abort();
    setCreatingAnalysis(false);
    onAnalysisPending(false);
    setActionError(
      '已停止等待，后台分析仍会继续。再次进入分析可继续读取结果。',
    );
  }

  return (
    <ResearchLayout session={session} onLogout={onLogout} hasResult>
      <main className="results-page">
        <aside className="results-history">
          <button className="back-history" onClick={onBack}>
            <ArrowLeft size={15} /> 返回搜索
          </button>
          <div className="history-query">
            <Search size={15} />
            <span>{displayQuery}</span>
          </div>
          <div className="history-caption">
            本次检索 ·{' '}
            {new Date(jobStartedAt).toLocaleString('zh-CN', { hour12: false })}
          </div>
          <div className="history-list">
            {history.map((item) => (
              <div className="results-history-item" key={item.id}>
                <button
                  className={
                    result && item.result.runId === result.runId
                      ? 'current'
                      : ''
                  }
                  title={item.query}
                  onClick={() => onHistorySelect(item.result)}
                  disabled={running}
                >
                  <span>{item.query}</span>
                  <small>
                    {new Date(item.createdAt).toLocaleString('zh-CN', {
                      month: '2-digit',
                      day: '2-digit',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </small>
                </button>
                {session ? (
                  <button
                    type="button"
                    className="results-history-delete"
                    title="删除历史记录"
                    aria-label="删除历史记录"
                    disabled={running || deletingHistoryId === item.id}
                    onClick={() => setPendingDeleteId(item.id)}
                  >
                    <Trash2 size={13} />
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        </aside>

        <section
          className={`results-center${running ? ' is-search-running' : ''}`}
        >
          <div className="result-query-card">
            {result && !running ? (
              <label className="result-query-editor">
                研究问题
                <input
                  aria-label="研究问题"
                  value={queryDraft}
                  maxLength={500}
                  disabled={reanalyzing}
                  onChange={(event) => setQueryDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void reanalyzeInPlace();
                    }
                  }}
                />
              </label>
            ) : (
              <h1>{displayQuery}</h1>
            )}
            <p>
              {reanalyzing
                ? '正在重新分析，进度见下方'
                : running
                  ? liveProgress
                  : result
                    ? `检索任务 ${result.runId} · 已完成多源搜索与内容整理${queryDraft.trim() !== result.query ? ' · 问题已修改，点击右侧“重新分析”生效' : ''}`
                    : searchError || '暂无结果'}
            </p>
          </div>

          {result &&
            !result.coverage &&
            !running &&
            !reanalyzing &&
            selectedSources
              .filter(
                (source) =>
                  source.storageType === 'structured' &&
                  source.origin === 'upload' &&
                  Array.isArray(source.structuredData),
              )
              .map((source) => (
                <TableMappingForm
                  key={source.id}
                  source={source}
                  disabled={creatingAnalysis}
                  onApply={(mapping) => void enterAnalysis(undefined, mapping)}
                />
              ))}

          {result?.coverage && !running && (
            <section className="result-query-card" aria-label="年度数据覆盖">
              <h2>年度数据覆盖</h2>
              <p>
                已核验 {result.coverage.verified} / {result.coverage.expected}{' '}
                项
              </p>
              {result.answer
                .split('\n\n')
                .slice(1)
                .map((paragraph) => (
                  <p key={paragraph}>{paragraph}</p>
                ))}
              {annualSourceLinks.length > 0 && (
                <details open={annualSourceLinks.length <= 3}>
                  <summary>
                    已核验原始数据链接（{annualSourceLinks.length}）
                  </summary>
                  <ul>
                    {annualSourceLinks.map(([url, labels]) => (
                      <li key={url}>
                        <a href={url} target="_blank" rel="noreferrer">
                          {[...labels].join('、')}
                        </a>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <details open={result.coverage.status !== 'complete'}>
                <summary>逐项查看数值和缺口</summary>
                <div style={{ maxHeight: '24rem', overflow: 'auto' }}>
                  <table>
                    <thead>
                      <tr>
                        <th>地区</th>
                        <th>年份</th>
                        <th>指标</th>
                        <th>数值或状态</th>
                        <th>来源</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.coverage.cells.map((cell) => (
                        <tr
                          key={JSON.stringify([
                            cell.entity,
                            cell.year,
                            cell.metric,
                          ])}
                        >
                          <td>{cell.entity}</td>
                          <td>{cell.year}</td>
                          <td>{annualMetricLabels[cell.metric]}</td>
                          <td>
                            {cell.status === 'verified'
                              ? `${formatResearchNumber(cell.value!)} ${cell.unit ?? ''}`
                              : annualCellStatus[cell.status]}
                          </td>
                          <td>
                            {cell.sourceUrls.map((url, index) => (
                              <a
                                key={url}
                                href={url}
                                target="_blank"
                                rel="noreferrer"
                              >
                                原始来源 {index + 1}{' '}
                              </a>
                            ))}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
              {result.retrievalTrace && (
                <details>
                  <summary>查询过程</summary>
                  <p>
                    {annualStopReason[result.retrievalTrace.stopReason] ??
                      result.retrievalTrace.stopReason}
                  </p>
                  <ol>
                    {result.retrievalTrace.rounds.map((round) => (
                      <li key={round.round}>
                        <p>
                          第 {round.round} 轮 · {round.hits} 项结果 ·{' '}
                          {round.failed} 项未成功
                        </p>
                        <ul>
                          {round.actions?.map((action, index) => (
                            <li key={index}>
                              {action.target} · {action.status}
                            </li>
                          ))}
                        </ul>
                      </li>
                    ))}
                  </ol>
                </details>
              )}
            </section>
          )}

          {reanalyzing ? (
            <ReanalysisProgress
              query={queryDraft.trim()}
              step={reanalysisStep}
              message={liveProgress}
            />
          ) : (
            <div
              className={`search-progress exec-progress ${reanalyzing ? 'running' : progressStatus}`}
              role="status"
              aria-live="polite"
            >
              <div className="search-progress-head">
                <div className="exec-progress-title">
                  {running || reanalyzing ? (
                    <LoaderCircle className="spin" size={16} />
                  ) : progressStatus === 'error' ? (
                    <AlertCircle size={16} />
                  ) : (
                    <CheckCircle2 size={16} />
                  )}
                  <span>
                    {running || reanalyzing
                      ? '搜索仍在进行中'
                      : progressStatus === 'error'
                        ? searchFailureKind === 'client_timeout'
                          ? '等待超时 · 已停止轮询'
                          : searchFailureKind === 'cancelled'
                            ? '检索已取消'
                            : '检索失败'
                        : creatingAnalysis
                          ? '正在生成研究报告'
                          : currentAnalysis
                            ? '研究报告 · 可溯源'
                            : '检索完成'}
                  </span>
                </div>
                {running ? (
                  <div className="search-progress-head-actions">
                    <small>已用时 {elapsedSec.toFixed(0)} 秒</small>
                    <button
                      type="button"
                      className="results-cancel-search"
                      onClick={cancelSearch}
                    >
                      <X size={13} /> 取消搜索
                    </button>
                  </div>
                ) : null}
              </div>
              <ol
                className="exec-progress-steps search-progress-steps"
                aria-label="搜索与分析流程"
              >
                {progressStages.map((stage, index) => {
                  const stateLabel =
                    stage.state === 'active'
                      ? '进行中'
                      : stage.state === 'interrupted'
                        ? progressStatus === 'error'
                          ? '已中断'
                          : '存在缺项'
                        : stage.state === 'pending'
                          ? '等待中'
                          : '已完成';
                  return (
                    <li
                      key={stage.key}
                      className={stage.state}
                      title={`${stage.label}：${stateLabel}`}
                      aria-label={`${stage.label}：${stateLabel}`}
                      aria-current={
                        stage.state === 'active' ? 'step' : undefined
                      }
                    >
                      <i aria-hidden />
                      <em>{stage.label}</em>
                      {index < progressStages.length - 1 ? (
                        <span className="exec-progress-arrow" aria-hidden>
                          ›
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
              <p className="exec-progress-meta">
                {running
                  ? liveProgress
                  : progressStatus === 'error'
                    ? searchError
                    : analysisStatusMessage}
              </p>

              {semanticSummary ? (
                <div className="semantic-parse-panel" aria-label="语义解析结果">
                  <p className="semantic-parse-panel-title">语义解析结果</p>
                  <dl className="semantic-parse-grid">
                    <div>
                      <dt>实体</dt>
                      <dd>{formatSemanticList(semanticSummary.entities)}</dd>
                    </div>
                    <div>
                      <dt>维度</dt>
                      <dd>{formatSemanticList(semanticSummary.dimensions)}</dd>
                    </div>
                    <div>
                      <dt>指标</dt>
                      <dd>{formatSemanticList(semanticSummary.metrics)}</dd>
                    </div>
                  </dl>
                  {semanticSummary.explanation ? (
                    <p className="semantic-parse-explanation">
                      {semanticSummary.explanation}
                    </p>
                  ) : null}
                  {semanticSummary.groupSources?.map(({ name, url }) => (
                    <p className="semantic-parse-explanation" key={url}>
                      <a href={url} target="_blank" rel="noreferrer">
                        {name}名单来源
                      </a>
                    </p>
                  ))}
                </div>
              ) : showSemanticPending ? (
                <p className="semantic-parse-pending">
                  语义层正在整理实体、维度与指标，完成后将显示在此处…
                </p>
              ) : null}
            </div>
          )}

          {depositInfo ? (
            <div className="deposit-toast">
              <CheckCircle2 size={15} />
              <span>{depositInfo}</span>
              <button type="button" onClick={() => setDepositInfo('')}>
                关闭
              </button>
            </div>
          ) : null}

          {progressStatus === 'error' ? (
            <section className="search-error-state" role="alert">
              <strong>
                {searchFailureKind === 'client_timeout'
                  ? '客户端等待超时'
                  : searchFailureKind === 'cancelled'
                    ? '检索已取消'
                    : searchFailureKind === 'server'
                      ? '服务端检索失败'
                      : '检索未完成'}
              </strong>
              <p>{searchError || '请求未能完成，请稍后重试。'}</p>
              <div>
                <button
                  type="button"
                  className="generate-analysis-action"
                  onClick={retrySearch}
                >
                  <RotateCcw size={15} /> 重新搜索
                </button>
                <button
                  type="button"
                  className="reserve-action"
                  onClick={cancelSearch}
                >
                  返回搜索
                </button>
              </div>
            </section>
          ) : null}

          {reanalyzing || creatingAnalysis ? (
            <div className="empty-source-preview">
              <LoaderCircle className="spin" size={28} />
              <p>
                {creatingAnalysis
                  ? '正在处理所选文档，完成后将展示初步检索结果…'
                  : '正在检索与整理来源，请稍候…'}
              </p>
            </div>
          ) : running ? (
            <div className="empty-source-preview">
              <LoaderCircle className="spin" size={28} />
              <p>正在检索与整理来源，请稍候…</p>
            </div>
          ) : result && progressStatus !== 'error' ? (
            <ResearchReport
              result={result}
              analysis={currentAnalysis}
              busy={creatingAnalysis || savedAnalysisLoading || reanalyzing}
              onSource={setActive}
              onCitation={highlightCitationSource}
            />
          ) : null}
          {active && (
            <div
              className="research-source-overlay"
              role="presentation"
              onMouseDown={() => setActive(undefined)}
            >
              <section
                role="dialog"
                aria-modal="true"
                aria-label="来源原文"
                onMouseDown={(event) => event.stopPropagation()}
              >
                <Preview
                  source={active}
                  knowledgePreview={knowledgePreview}
                  failed={previewFailed}
                  onFailed={() => setPreviewFailed(true)}
                  onRetry={retryPreview}
                  onClose={() => setActive(undefined)}
                />
              </section>
            </div>
          )}
          {!running && !reanalyzing && result ? (
            <footer className="results-actions">
              <div>
                <strong>
                  {creatingAnalysis
                    ? '正在处理所选检索来源'
                    : currentAnalysis
                      ? `已处理 ${currentAnalysis.sources.length} / ${currentAnalysis.selectedSourceIds.length} 个所选来源${currentAnalysis.status === 'partial' ? ' · 存在缺失项' : ''}`
                      : `共检索 ${allSources.length} 个来源`}
                </strong>
                <span>
                  {actionError ||
                    (selectionChanged && selectedSources.length
                      ? `已选 ${selectedSources.length} 个来源，可按新选择生成数据分析表。`
                      : analysisStatusMessage)}
                </span>
              </div>
              <div>
                <button
                  type="button"
                  className="reserve-action"
                  disabled={reanalyzing || !selectedSources.length}
                  onClick={openDeposit}
                >
                  <Upload size={14} /> 存入知识库
                </button>
                {savedAnalysisError && (
                  <button
                    type="button"
                    className="reserve-action"
                    onClick={() =>
                      setSavedAnalysisAttempt((value) => value + 1)
                    }
                  >
                    重试查找历史分析
                  </button>
                )}
                <button
                  type="button"
                  className="generate-analysis-action"
                  disabled={
                    (!analysisToOpen && !selectedSources.length) ||
                    reanalyzing ||
                    creatingAnalysis ||
                    savedAnalysisLoading
                  }
                  onClick={() =>
                    analysisToOpen
                      ? openWorkbench(analysisToOpen.id)
                      : navigate('/analysis?view=matrix')
                  }
                >
                  {creatingAnalysis ? (
                    <LoaderCircle className="spin" size={16} />
                  ) : (
                    <Database size={16} />
                  )}
                  {creatingAnalysis
                    ? '正在处理所选文档…'
                    : analysisToOpen
                      ? '查看数据分析工作台'
                      : '生成数据分析表'}
                </button>
                {creatingAnalysis && (
                  <button
                    type="button"
                    className="reserve-action"
                    onClick={cancelAnalysis}
                  >
                    <X size={14} /> 取消
                  </button>
                )}
              </div>
            </footer>
          ) : null}
        </section>

        <aside className="results-sources">
          <div className="source-heading">
            <strong>全部来源</strong>
            <span>{allSources.length}</span>
            <small>
              已选 {selectedIds.length}/{allSources.length}
            </small>
            <button
              type="button"
              disabled={running || reanalyzing || !allSources.length}
              onClick={() =>
                onSelectionChange(
                  selectedIds.length === allSources.length
                    ? []
                    : allSources.map((s) => s.id),
                )
              }
            >
              {selectedIds.length === allSources.length ? '清空' : '全选'}
            </button>
          </div>
          <div className="supplement-actions">
            <button
              type="button"
              disabled={running || reanalyzing || !result}
              onClick={() => (session ? setLinkOpen(true) : navigate('/login'))}
            >
              <Link2 size={13} />
              补充来源链接
            </button>
            <button
              type="button"
              disabled={running || reanalyzing || !result}
              onClick={() =>
                session ? setUploadOpen(true) : navigate('/login')
              }
            >
              <Upload size={13} />
              上传数据
            </button>
            <button
              type="button"
              className="source-reanalyze-action"
              disabled={
                running ||
                reanalyzing ||
                creatingAnalysis ||
                savedAnalysisLoading ||
                queryDraft.trim().length < 2 ||
                !selectedSources.length
              }
              onClick={() => void reanalyzeInPlace()}
              title={
                !selectedSources.length
                  ? '请先勾选要参与分析的来源'
                  : '使用当前问题和已选来源重新生成本页结果'
              }
            >
              {reanalyzing ? (
                <LoaderCircle className="spin" size={13} />
              ) : (
                <RotateCcw size={13} />
              )}
              {reanalyzing ? '正在重新分析' : '重新分析'}
            </button>
          </div>
          <div className="source-tabs">
            <button
              type="button"
              className={tab === 'all' ? 'active' : ''}
              onClick={() => setTab('all')}
            >
              全部 <em>{allSources.length}</em>
            </button>
            {exaCount > 0 ? (
              <button
                type="button"
                className={tab === 'exa' ? 'active' : ''}
                onClick={() => setTab('exa')}
              >
                <Globe2 size={13} />{' '}
                {result.mode === 'ai-search' ? 'AI 搜索' : '联网'}{' '}
                <em>{exaCount}</em>
              </button>
            ) : null}
            {localCount > 0 ? (
              <button
                type="button"
                className={tab === 'local' ? 'active' : ''}
                onClick={() => setTab('local')}
              >
                <Database size={13} /> 知识库 <em>{localCount}</em>
              </button>
            ) : null}
          </div>
          <div className="source-list">
            {running ? (
              <div className="source-loading">来源列表生成中…</div>
            ) : (
              sources.map((source, index) => (
                <SourceCard
                  key={source.id}
                  source={source}
                  index={index + 1}
                  active={active?.id === source.id}
                  citationHighlighted={highlightedSourceId === source.id}
                  selected={selectedIds.includes(source.id)}
                  selectDisabled={reanalyzing}
                  onActivate={() =>
                    source.userAdded && source.sourceUrl
                      ? window.open(
                          browsableExternalUrl(source.sourceUrl),
                          '_blank',
                          'noopener,noreferrer',
                        )
                      : setActive(source)
                  }
                  onSelect={() =>
                    !reanalyzing &&
                    onSelectionChange(
                      selectedIds.includes(source.id)
                        ? selectedIds.filter((id) => id !== source.id)
                        : [...selectedIds, source.id],
                    )
                  }
                />
              ))
            )}
          </div>
        </aside>
      </main>

      {linkOpen && (
        <div
          className="supplement-overlay"
          role="presentation"
          onMouseDown={() => !supplementBusy && setLinkOpen(false)}
        >
          <form
            className="supplement-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="supplement-link-title"
            onSubmit={submitSupplementalLink}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header>
              <strong id="supplement-link-title">补充来源链接</strong>
              <button
                type="button"
                aria-label="关闭"
                onClick={() => setLinkOpen(false)}
              >
                <X size={16} />
              </button>
            </header>
            <label>
              来源名称 *
              <input
                required
                maxLength={256}
                value={linkTitle}
                onChange={(event) => setLinkTitle(event.target.value)}
                placeholder="例如：国家统计局年度公报"
              />
            </label>
            <label>
              来源链接 *
              <input
                required
                type="text"
                value={linkUrl}
                onChange={(event) => setLinkUrl(event.target.value)}
                placeholder="自动补全 https://"
              />
            </label>
            <label>
              来源说明（可选）
              <textarea
                maxLength={2000}
                value={linkDescription}
                onChange={(event) => setLinkDescription(event.target.value)}
                placeholder="说明该来源的数据范围或口径"
              />
            </label>
            {actionError && <p role="alert">{actionError}</p>}
            <p>
              链接只会加入当前历史任务；勾选后点击“生成数据分析表”时才抓取并提取数据。
            </p>
            <footer>
              <button type="button" onClick={() => setLinkOpen(false)}>
                取消
              </button>
              <button type="submit" disabled={supplementBusy}>
                {supplementBusy ? '添加中…' : '添加来源'}
              </button>
            </footer>
          </form>
        </div>
      )}
      {uploadOpen && (
        <div
          className="supplement-overlay"
          role="presentation"
          onMouseDown={() => !supplementBusy && setUploadOpen(false)}
        >
          <section
            className="supplement-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="supplement-upload-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header>
              <strong id="supplement-upload-title">上传补充数据</strong>
              <button
                type="button"
                aria-label="关闭"
                onClick={() => setUploadOpen(false)}
              >
                <X size={16} />
              </button>
            </header>
            <label className="supplement-drop">
              选择 PDF、CSV、XLS、XLSX、DOC、DOCX、TXT、MD、HTML 或 JSON 文件
              <input
                type="file"
                accept=".pdf,.csv,.xls,.xlsx,.doc,.docx,.txt,.md,.markdown,.html,.htm,.json"
                multiple
                onChange={(event) =>
                  setSupplementFiles((current) => [
                    ...current,
                    ...Array.from(event.target.files ?? []).filter(
                      (file) =>
                        !current.some(
                          (item) =>
                            item.name === file.name && item.size === file.size,
                        ),
                    ),
                  ])
                }
              />
            </label>
            <ul className="supplement-file-list">
              {supplementFiles.map((file, index) => (
                <li key={`${file.name}-${file.size}-${index}`}>
                  <span>
                    {file.name} · {Math.ceil(file.size / 1024)} KB
                  </span>
                  <button
                    type="button"
                    disabled={supplementBusy}
                    onClick={() =>
                      setSupplementFiles((current) =>
                        current.filter((_, i) => i !== index),
                      )
                    }
                  >
                    移除
                  </button>
                </li>
              ))}
            </ul>
            {actionError && <p role="alert">{actionError}</p>}
            <p>
              成功文件进入“用户补充数据知识库”，加入当前任务来源列表并默认不勾选；上传不会触发分析。
            </p>
            <footer>
              <button type="button" onClick={() => setUploadOpen(false)}>
                取消
              </button>
              <button
                type="button"
                disabled={supplementBusy || !supplementFiles.length}
                onClick={() => void submitSupplementalFiles()}
              >
                {supplementBusy ? '上传并解析中…' : '上传并入库'}
              </button>
            </footer>
          </section>
        </div>
      )}

      {depositOpen && result ? (
        <DepositKnowledgeModal
          sources={selectedSources}
          taskId={result.runId}
          authorName={
            session?.profile?.displayName || session?.profile?.username || null
          }
          onClose={() => setDepositOpen(false)}
          onRemoveSource={(sourceId) => {
            onSelectionChange(selectedIds.filter((id) => id !== sourceId));
          }}
          onDone={(message) => {
            setDepositOpen(false);
            setDepositInfo(message);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={Boolean(pendingDeleteId)}
        title="删除搜索记录？"
        message="删除后将无法恢复该历史记录及其关联的搜索结果。"
        busy={Boolean(deletingHistoryId)}
        onCancel={() => !deletingHistoryId && setPendingDeleteId(null)}
        onConfirm={() => {
          if (!pendingDeleteId) return;
          setDeletingHistoryId(pendingDeleteId);
          void deleteResearchHistory(pendingDeleteId)
            .then(() =>
              setHistory((current) =>
                current.filter((row) => row.id !== pendingDeleteId),
              ),
            )
            .catch(() => undefined)
            .finally(() => {
              setDeletingHistoryId(null);
              setPendingDeleteId(null);
            });
        }}
      />
    </ResearchLayout>
  );
}

function SourceCard({
  source,
  index,
  active,
  citationHighlighted,
  selected,
  selectDisabled,
  onActivate,
  onSelect,
}: {
  source: ResearchSource;
  index: number;
  active: boolean;
  citationHighlighted: boolean;
  selected: boolean;
  selectDisabled: boolean;
  onActivate: () => void;
  onSelect: () => void;
}) {
  const title = sourceCardTitle(
    source.title,
    source.origin === 'exa' ? source.sourceUrl : undefined,
  ) || '未命名来源';
  const excerpt = sourceDisplayText(
    source.excerpt || (source as ResearchSource & { content?: string }).content,
  ) || '暂无摘要';
  return (
    <article
      id={`research-source-${source.id}`}
      className={`source-card ${active ? 'active' : ''} ${citationHighlighted ? 'citation-highlighted' : ''} ${selected ? 'selected' : ''}`}
      onClick={onActivate}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onActivate();
        }
      }}
    >
      <div className="source-index">
        {source.origin === 'exa' ? index : <FileText size={16} />}
      </div>
      <div className="source-card-body">
        {source.userAdded && source.sourceUrl ? (
          <a
            className="source-title source-title-link"
            href={browsableExternalUrl(source.sourceUrl)}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => event.stopPropagation()}
          >
            <span className="source-title-text" title={title}>{title}</span>
            <ExternalLink size={12} />
          </a>
        ) : (
          <div className="source-title">
            <span className="source-title-text" title={title}>{title}</span>
            {source.origin === 'exa' ? <ExternalLink size={12} /> : null}
          </div>
        )}
        <p>{excerpt}</p>
        <small>
          {source.userAdded
            ? source.origin === 'upload'
              ? '用户上传'
              : '用户补充'
            : knowledgeSourceAttribution(source)}{' '}
          · {source.recordCount || 1} 个内容片段
        </small>
        {!source.userAdded && source.origin === 'exa' && source.sourceUrl ? (
          <a
            className="source-site"
            href={browsableExternalUrl(source.sourceUrl)}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => event.stopPropagation()}
            title={browsableExternalUrl(source.sourceUrl)}
          >
            来源网站：
            {sourceWebsiteHost(browsableExternalUrl(source.sourceUrl))}
          </a>
        ) : null}
        <label onClick={(event) => event.stopPropagation()}>
          <input
            type="checkbox"
            checked={selected}
            disabled={selectDisabled}
            onChange={onSelect}
          />{' '}
          选择来源（用于分析及入库）
        </label>
      </div>
    </article>
  );
}

function sourceWebsiteHost(value: string): string {
  try {
    return new URL(value).hostname.replace(/^www\./i, '');
  } catch {
    return value;
  }
}

function Preview({
  source,
  knowledgePreview,
  failed,
  onFailed,
  onRetry,
  onClose,
}: {
  source: ResearchSource;
  knowledgePreview?: KnowledgeSourcePreview;
  failed: boolean;
  onFailed: () => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const isExa = source.origin === 'exa';
  return (
    <div className="inline-preview">
      <div className="preview-toolbar">
        <strong>{isExa ? '网页源文档' : '知识库文件预览'}</strong>
        <button type="button" onClick={onClose}>
          关闭
        </button>
      </div>
      {isExa ? (
        <ExaSourcePreview
          source={source}
          preview={knowledgePreview}
          failed={failed}
          onRetry={onRetry}
        />
      ) : (
        <KnowledgePreview
          preview={knowledgePreview}
          source={source}
          failed={failed}
          onFailed={onFailed}
          onRetry={onRetry}
        />
      )}
    </div>
  );
}

/**
 * Exa pages usually cannot be iframe-embedded (X-Frame-Options / CSP).
 * Preview the hydrated article text from the API instead, and keep a link
 * to open the original URL in a new tab.
 */
function ExaSourcePreview({
  source,
  preview,
  failed,
  onRetry,
}: {
  source: ResearchSource;
  preview?: KnowledgeSourcePreview;
  failed: boolean;
  onRetry: () => void;
}) {
  const url = source.sourceUrl
    ? browsableExternalUrl(source.sourceUrl)
    : preview && 'sourceUrl' in preview && preview.sourceUrl
      ? browsableExternalUrl(preview.sourceUrl)
      : '';
  const host = url ? sourceWebsiteHost(url) : '';
  const text = sourceBodyText(
    preview?.kind === 'document'
      ? preview.text
      : source.content || source.excerpt,
  );

  if (!url && !text.trim()) {
    return (
      <div className="file-preview exa-source-preview">
        <Globe2 size={30} />
        <h3>{sourceCardTitle(source.title, source.sourceUrl)}</h3>
        <p>该来源没有可打开的网页链接。</p>
      </div>
    );
  }

  if (!preview && !failed && !text.trim()) {
    return (
      <div className="file-preview exa-source-preview">
        <Globe2 size={30} />
        <h3>{sourceCardTitle(source.title, source.sourceUrl)}</h3>
        {host ? <small className="exa-source-host">{host}</small> : null}
        <p>正在获取网页正文预览…</p>
      </div>
    );
  }

  if (failed && !text.trim()) {
    return (
      <div className="file-preview exa-source-preview">
        <Globe2 size={30} />
        <h3>{sourceCardTitle(source.title, source.sourceUrl)}</h3>
        {host ? <small className="exa-source-host">{host}</small> : null}
        <p className="exa-source-hint">
          未能在应用内加载该网页正文。请使用下方链接在新窗口查看原文。
        </p>
        {url ? (
          <a
            className="exa-open-original"
            href={url}
            target="_blank"
            rel="noreferrer"
          >
            <ExternalLink size={14} />
            在新窗口打开原文
          </a>
        ) : null}
        <button type="button" className="preview-retry" onClick={onRetry}>
          重试预览
        </button>
      </div>
    );
  }

  return (
    <>
      <div className="document-preview">
        <article className="markdown-preview">
          {text.trim() ? renderMarkdown(text) : <p>暂无可预览内容</p>}
        </article>
        {preview?.kind === 'document' && preview.truncated ? (
          <p>仅展示文件前 200,000 个字符。</p>
        ) : null}
      </div>
      <div className="preview-link exa-preview-link">
        <span>{host || 'Exa 联网来源'}</span>
        {url ? (
          <a href={url} target="_blank" rel="noreferrer">
            <ExternalLink size={12} />
            在新窗口打开原文
          </a>
        ) : null}
      </div>
    </>
  );
}

function KnowledgePreview({
  preview,
  source,
  failed,
  onFailed,
  onRetry,
}: {
  preview?: KnowledgeSourcePreview;
  source: ResearchSource;
  failed: boolean;
  onFailed: () => void;
  onRetry: () => void;
}) {
  if (source.storageType === 'structured') {
    return <StructuredSourcePreview source={source} />;
  }
  if (!preview) {
    return (
      <div className="file-preview">
        <FileText size={30} />
        <h3>{sourceCardTitle(source.title, source.sourceUrl)}</h3>
        <p>
          {failed ? '文件预览加载失败，请稍后重试。' : '正在获取文件预览。'}
        </p>
        {failed && source.sourceUrl ? (
          <a href={source.sourceUrl} target="_blank" rel="noreferrer">
            打开原始文件
          </a>
        ) : null}
        {failed ? (
          <button type="button" className="preview-retry" onClick={onRetry}>
            重试预览
          </button>
        ) : null}
      </div>
    );
  }
  if (preview.kind === 'pdf') {
    return (
      <>
        <iframe title={sourceCardTitle(source.title, source.sourceUrl)} src={preview.sourceUrl} />
        <div className="preview-link">
          <a href={preview.sourceUrl} target="_blank" rel="noreferrer">
            在新窗口打开 PDF
          </a>
        </div>
      </>
    );
  }
  if (preview.kind === 'document') {
    return (
      <div className="document-preview">
        <article className="markdown-preview">
          {preview.text.trim() ? (
            renderMarkdown(sourceBodyText(preview.text))
          ) : (
            <p>暂无可预览内容</p>
          )}
        </article>
        {preview.truncated ? <p>仅展示文件前 200,000 个字符。</p> : null}
      </div>
    );
  }
  if (preview.kind === 'html') {
    if (!preview.html.trim()) {
      return (
        <div className="file-preview">
          <FileText size={30} />
          <h3>{sourceCardTitle(source.title, source.sourceUrl)}</h3>
          <p>该 HTML 文件没有可展示的内容。</p>
        </div>
      );
    }
    return (
      <>
        <iframe
          title={sourceCardTitle(source.title, source.sourceUrl)}
          srcDoc={preview.html}
          sandbox=""
          referrerPolicy="no-referrer"
          onError={onFailed}
        />
        {preview.truncated ? (
          <p className="preview-truncated">仅展示文件前 200,000 个字符。</p>
        ) : null}
      </>
    );
  }
  return (
    <div className="spreadsheet-preview">
      <div className="spreadsheet-meta">
        工作表：{preview.sheetName || '未命名'} · {preview.totalRows} 行 ×{' '}
        {preview.totalColumns} 列
        {preview.truncated ? ' · 仅展示前 200 行、50 列' : ''}
      </div>
      <div className="spreadsheet-scroll">
        <table>
          <tbody>
            {preview.rows.map((row, index) => (
              <tr key={index}>
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function StructuredSourcePreview({ source }: { source: ResearchSource }) {
  const rows = structuredPreviewRows(source.structuredData);
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))].slice(
    0,
    25,
  );
  if (!rows.length || !columns.length) {
    return (
      <div className="file-preview">
        <FileText size={30} />
        <h3>{sourceCardTitle(source.title, source.sourceUrl)}</h3>
        <p>{sourceDisplayText(source.excerpt) || '该结构化来源暂未包含可展示的记录。'}</p>
      </div>
    );
  }
  return (
    <div className="spreadsheet-preview structured-source-preview">
      <div className="spreadsheet-meta">
        结构化查询结果 · {rows.length} 条记录
        {rows.length > 50 ? ' · 仅展示前 50 条' : ''}
      </div>
      <div className="spreadsheet-scroll">
        <table>
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column}>{column}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 50).map((row, index) => (
              <tr key={index}>
                {columns.map((column) => (
                  <td key={column}>{formatStructuredCell(row[column])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function structuredPreviewRows(value: unknown): Array<Record<string, unknown>> {
  const items = Array.isArray(value) ? value : value ? [value] : [];
  return items.filter(
    (item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === 'object' && !Array.isArray(item),
  );
}

function formatStructuredCell(value: unknown) {
  if (value == null) return '-';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function isRequestCancelled(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; name?: unknown };
  return (
    candidate.code === 'ERR_CANCELED' || candidate.name === 'CanceledError'
  );
}

function isGatewayTimeout(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const response = (error as { response?: { status?: unknown } }).response;
  return response?.status === 504;
}

function sameSourceSelection(left: string[], right: string[]) {
  const leftIds = new Set(left);
  const rightIds = new Set(right);
  return (
    leftIds.size === rightIds.size &&
    [...leftIds].every((id) => rightIds.has(id))
  );
}

async function recoverAnalysisSession(
  runId: string,
  sourceIds: string[],
  controller: AbortController,
) {
  const deadline = Date.now() + ANALYSIS_RECOVERY_WINDOW_MS;
  const expected = [...sourceIds].sort();
  while (!controller.signal.aborted && Date.now() < deadline) {
    try {
      const sessions = await getRecentAnalysisSessions(
        [runId],
        controller.signal,
      );
      const match = sessions.find(
        (item) =>
          item.selectedSourceIds.length === expected.length &&
          [...item.selectedSourceIds]
            .sort()
            .every((id, index) => id === expected[index]),
      );
      if (match) return match;
    } catch {
      if (controller.signal.aborted) return null;
    }
    await new Promise((resolve) =>
      window.setTimeout(resolve, ANALYSIS_RECOVERY_POLL_MS),
    );
  }
  return null;
}
