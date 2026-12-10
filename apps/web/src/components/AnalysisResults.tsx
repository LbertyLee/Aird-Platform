import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Download,
  FileText,
  LoaderCircle,
  Save,
} from 'lucide-react';
import { buildVisualDatasets } from '@agent/contracts';
import { sourceCardTitle } from '../utils/source-display-text';
import type {
  AnalysisPresentation,
  AnalysisVisualDataset,
  AnalysisVisualView,
  AnalysisVisualReport,
  ResearchSearchResponse,
  ResearchSource,
} from '@agent/contracts';
import {
  createAnalysisSession,
  saveAnalysisPresentation,
  saveAnalysisReportEdits,
  type AnalysisSession,
} from '../api/data-analysis';
import { apiErrorMessage } from '../api/research';
import AnalysisVisual, { VisualViewTabs } from './AnalysisVisual';
import {
  datasetsFromSources,
  defaultPresentation,
  downloadVisualBlob,
  formatVisualValue,
  selectVisualData,
  visualPalette,
  visualViews,
} from '../utils/analysis-visualization';
import {
  analysisReportDocxFilename,
  buildAnalysisReportDocx,
  collectReportFigureImages,
  reportFigureRequests,
} from '../utils/analysis-report-docx';

export default function AnalysisResults({
  session,
  result,
  sources,
  mode,
  onSession,
  onNavigate,
  autoGenerateReport = false,
}: {
  session?: AnalysisSession;
  result: ResearchSearchResponse | null;
  sources: ResearchSource[];
  mode: 'charts' | 'report';
  onSession: (session: AnalysisSession, view: 'charts' | 'report') => void;
  onNavigate: (view: 'matrix' | 'charts' | 'report') => void;
  autoGenerateReport?: boolean;
}) {
  const [selection, setSelection] = useState<AnalysisPresentation | undefined>(
    session?.presentation,
  );
  const selectedSourceIds = selection?.sourceIds ?? session?.selectedSourceIds;
  const datasets = useMemo(
    () =>
      session
        ? buildVisualDatasets({
            ...session,
            sourceIds: selectedSourceIds,
            observations: session.observations.filter((item) =>
              selectedSourceIds?.includes(item.sourceId) ?? true,
            ),
          })
        : (session?.visualDatasets ?? datasetsFromSources(sources)),
    [session, selectedSourceIds, sources],
  );
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [downloadingReport, setDownloadingReport] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const requestRef = useRef<AbortController>();
  const autoReportAttempt = useRef('');
  const reportElement = useRef<HTMLDivElement>(null);
  const dataset =
    datasets.find((entry) => entry.id === selection?.datasetId) ?? datasets[0];
  const presentation = useMemo(
    () =>
      dataset
        ? selection?.datasetId === dataset.id
          ? selection
          : defaultPresentation(dataset)
        : undefined,
    [dataset, selection],
  );
  useEffect(() => {
    setSelection(session?.presentation);
  }, [session?.id, session?.presentation]);
  useEffect(() => () => requestRef.current?.abort(), []);
  const [draftReport, setDraftReport] = useState<AnalysisVisualReport>();
  const [editingReport, setEditingReport] = useState(false);
  useEffect(() => { setDraftReport(session?.visualReport); setEditingReport(false); }, [session?.id, session?.visualReport]);
  const report = draftReport ?? session?.visualReport;
  const reportSourceIds =
    report?.presentation.sourceIds ?? session?.selectedSourceIds;
  const reportDatasets =
    session
      ? buildVisualDatasets({
          ...session,
          sourceIds: reportSourceIds,
          observations: session.observations.filter((item) =>
            reportSourceIds?.includes(item.sourceId) ?? true,
          ),
        })
      : datasets;
  const originalReportDataset = reportDatasets.find(
    (entry) => entry.id === report?.presentation.datasetId,
  );
  const originalReportComparison = reportDatasets.find((entry) => entry.id === report?.presentation.comparisonDatasetIds?.[0]);
  function applyEdits(dataset?: AnalysisVisualDataset) {
    if (!dataset) return undefined;
    const edits = report?.edits?.filter((item) => item.datasetId === dataset.id) ?? [];
    return { ...dataset, points: [...dataset.points.filter((point) => !edits.some((item) => item.entity === point.entity && item.period === point.period)), ...edits.map((item) => ({ entity: item.entity, period: item.period, value: item.value, conflict: false, sourceIds: [] }))] };
  }
  const reportDataset = applyEdits(originalReportDataset);
  const reportComparison = applyEdits(originalReportComparison);
  const isRankingReport = /排名|排行|榜单|top\s*\d*|rank(?:ing)?/i.test(report?.title ?? '');
  const reportConclusion = report?.sections.find((section) => section.title === '一句话结论');
  async function saveReportEdits() {
    if (!session || !report || busy) return;
    setBusy(true); setError('');
    try { const next = await saveAnalysisReportEdits(session.id, report); onSession(next, 'report'); setEditingReport(false); setMessage('报告修改已保存。'); }
    catch (err) { setError(apiErrorMessage(err)); } finally { setBusy(false); }
  }
  function update(patch: Partial<AnalysisPresentation>) {
    if (presentation) {
      setSelection({ ...presentation, ...patch });
      setMessage('');
    }
  }

  const save = useCallback(
    async (generateReport: boolean) => {
      if (!presentation || busy) return;
      const controller = new AbortController();
      requestRef.current = controller;
      setBusy(true);
      setError('');
      setMessage('');
      try {
        let current = session;
        let nextPresentation = presentation;
        if (!current) {
          if (!result || !sources.length)
            throw new Error('缺少搜索结果，请返回搜索页面重新选择数据来源。');
          current = await createAnalysisSession(
            {
              runId: result.runId,
              query: result.query,
              sourceIds: sources.map((source) => source.id),
            },
            controller.signal,
          );
          const nextDataset =
            current.visualDatasets?.find(
              (entry) =>
                (entry.name === dataset?.name ||
                  dataset?.name.endsWith(` · ${entry.name}`)) &&
                entry.unit === dataset?.unit,
            ) ?? current.visualDatasets?.[0];
          if (!nextDataset) throw new Error('该搜索暂无可分析的指标数据。');
          nextPresentation = {
            ...defaultPresentation(nextDataset),
            view: presentation.view,
            reportViews: presentation.reportViews,
            entities: presentation.entities.filter((entity) =>
              nextDataset.entities.includes(entity),
            ),
            ...(nextDataset.periods.includes(presentation.startPeriod) &&
            nextDataset.periods.includes(presentation.endPeriod) &&
            nextDataset.periods.includes(presentation.currentPeriod)
              ? {
                  startPeriod: presentation.startPeriod,
                  endPeriod: presentation.endPeriod,
                  currentPeriod: presentation.currentPeriod,
                }
              : {}),
          };
        }
        const next = await saveAnalysisPresentation(
          current.id,
          nextPresentation,
          generateReport,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        onSession(next, generateReport ? 'report' : mode);
        setSelection(next.presentation);
        setMessage(
          generateReport
            ? '分析结果已保存，并同步到首页最近搜索。'
            : '图表配置已保存，并同步到首页最近搜索。',
        );
      } catch (error) {
        if (!controller.signal.aborted) setError(apiErrorMessage(error));
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    },
    [presentation, busy, session, result, sources, dataset, onSession, mode],
  );

  useEffect(() => {
    const key = session?.id ?? result?.runId ?? '';
    if (
      autoGenerateReport &&
      mode === 'report' &&
      presentation?.entities.length &&
      !busy &&
      key &&
      autoReportAttempt.current !== key
    ) {
      const timer = window.setTimeout(() => {
        autoReportAttempt.current = key;
        void save(true);
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [
    autoGenerateReport,
    mode,
    report,
    presentation,
    busy,
    session?.id,
    result?.runId,
    save,
  ]);

  async function downloadReport() {
    if (!report || !reportDataset || downloadingReport) return;
    setDownloadingReport(true);
    setError('');
    try {
      const figures = await collectReportFigureImages({
        reportRoot: reportElement.current,
        dataset: reportDataset,
        comparisonDataset: reportComparison,
        presentation: report.presentation,
        figures: reportFigureRequests(report.presentation).filter((figure) => figure.view !== 'table'),
      });
      const blob = await buildAnalysisReportDocx(report, figures, [reportDataset, ...(reportComparison ? [reportComparison] : [])]);
      downloadVisualBlob(blob, analysisReportDocxFilename(report.title));
    } finally {
      setDownloadingReport(false);
    }
  }

  const toolbar = (
    <header className="visual-workspace-toolbar">
      <button
        type="button"
        className="secondary-button"
        onClick={() => onNavigate('matrix')}
      >
        <ArrowLeft size={14} />
        返回工作台
      </button>
      {mode === 'charts' && presentation && (
        <VisualViewTabs
          value={presentation.view}
          onChange={(view) => update({ view })}
        />
      )}
      <div className="visual-workspace-actions">
        {mode === 'report' && (
          <button
            type="button"
            className="secondary-button"
            onClick={() => onNavigate('charts')}
          >
            调整图表
          </button>
        )}
        {mode === 'report' && report && (
          <button type="button" className="secondary-button" disabled={busy} onClick={() => editingReport ? void saveReportEdits() : setEditingReport(true)}>{editingReport ? '保存报告修改' : '编辑报告'}</button>
        )}
        {mode === 'report' && report && editingReport && <button type="button" className="secondary-button" onClick={() => { setDraftReport(session?.visualReport); setEditingReport(false); }}>取消编辑</button>}
        {mode === 'report' && report && (
          <button
            type="button"
            className="secondary-button"
            disabled={downloadingReport || editingReport}
            onClick={() => {
              void downloadReport().catch((error) =>
                setError(apiErrorMessage(error)),
              );
            }}
          >
            {downloadingReport ? (
              <LoaderCircle className="spin" size={14} />
            ) : (
              <Download size={14} />
            )}
            {downloadingReport ? '正在生成…' : '下载报告'}
          </button>
        )}
        {mode === 'charts' && (
          <button
            type="button"
            className="secondary-button"
            disabled={busy || !presentation}
            onClick={() => void save(false)}
          >
            <Save size={14} />
            保存图表
          </button>
        )}
        <button
          type="button"
          className="primary-button"
          disabled={busy || editingReport || !presentation?.entities.length}
          onClick={() => void save(true)}
        >
          {busy ? (
            <LoaderCircle className="spin" size={14} />
          ) : (
            <FileText size={14} />
          )}
          {busy ? '正在保存…' : report ? '更新分析结果' : '生成分析结果'}
        </button>
      </div>
    </header>
  );
  if (!dataset || !presentation)
    return (
      <section className="visual-workspace">
        {toolbar}
        <div className="visual-empty">暂无可视化指标数据</div>
        {error && (
          <div className="visual-message error" role="alert">
            {error}
          </div>
        )}
      </section>
    );
  const selected = selectVisualData(dataset, presentation);
  const comparisonDataset = datasets.find((entry) => entry.id === presentation.comparisonDatasetIds?.[0]);
  const ranking = dataset.entities
    .map((entity) => ({
      entity,
      value:
        dataset.points
          .filter((point) => !point.conflict)
          .find(
            (point) =>
              point.entity === entity &&
              point.period === presentation.currentPeriod,
          )?.value ?? null,
    }))
    .sort(
      (a, b) =>
        (b.value ?? -Infinity) - (a.value ?? -Infinity) ||
        a.entity.localeCompare(b.entity, 'zh-CN'),
    );
  const selectedRanking = ranking.filter(
    (row) => presentation.entities.includes(row.entity) && row.value !== null,
  );
  return (
    <section className="visual-workspace">
      {toolbar}
      {error && (
        <div className="visual-message error" role="alert">
          {error}
        </div>
      )}
      {message && (
        <div className="visual-message" role="status">
          {message}
        </div>
      )}
      {mode === 'charts' ? (
        <div className="visual-workspace-body">
          <div className="visual-workspace-main">
            <h2>
              {dataset.name}
              {dataset.unit && `（${dataset.unit}）`}
              {comparisonDataset && ` / ${comparisonDataset.name}（${comparisonDataset.unit || '未标注单位'}）`}
            </h2>
            {dataset.definition && (
              <p className="visual-definition">{dataset.definition}</p>
            )}
            <AnalysisVisual
              dataset={dataset}
              presentation={presentation}
              comparisonDataset={comparisonDataset}
              exports
            />
            {comparisonDataset && <p className="visual-definition">折线图使用左右两个纵轴分别表示两个指标；缺失或冲突数据不连线。表格、地图和分析报告展示主指标。</p>}
            <div className="visual-source">
              数据来源：
              {dataset.sources.map((source) => sourceCardTitle(source.title)).join('、')} ·
              单位：{dataset.unit || '未标注'} · 缺失及冲突值不参与排名与统计。
            </div>
            <TimeControls
              dataset={dataset}
              presentation={presentation}
              onChange={update}
            />
            <p className="visual-insight">
              <strong>数据洞察：</strong>
              {selectedRanking[0]
                ? `${presentation.currentPeriod} 年，${selectedRanking[0].entity} 在当前样本中数值最高，为 ${formatVisualValue(selectedRanking[0].value)} ${dataset.unit}。`
                : '当前年份暂无有效数据。'}
              当前时间窗口包含 {selected.periods.length} 个时期、
              {presentation.entities.length} 个国家/地区。
            </p>
          </div>
          <aside className="visual-sidebar">
            <h3>
              添加 / 删除国家和地区
              <span>
                本期有值 {selectedRanking.length} /{' '}
                {presentation.entities.length}
              </span>
            </h3>
            <input
              type="search"
              aria-label="搜索国家或地区"
              placeholder="搜索国家或地区"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <select
              aria-label="排名年份"
              value={presentation.currentPeriod}
              onChange={(event) =>
                update({ currentPeriod: event.target.value })
              }
            >
              {selected.periods.map((period) => (
                <option key={period} value={period}>
                  {period} · {dataset.name}
                </option>
              ))}
            </select>
            <div className="visual-entity-actions">
              <button
                type="button"
                onClick={() => update({ entities: [...dataset.entities] })}
              >
                全选
              </button>
              <button type="button" onClick={() => update({ entities: [] })}>
                清除
              </button>
            </div>
            <div className="visual-entity-list">
              {ranking
                .filter((row) =>
                  row.entity.toLowerCase().includes(search.toLowerCase()),
                )
                .map((row) => (
                  <label
                    key={row.entity}
                    className={row.value === null ? 'is-missing' : undefined}
                  >
                    <input
                      type="checkbox"
                      checked={presentation.entities.includes(row.entity)}
                      onChange={(event) =>
                        update({
                          entities: event.target.checked
                            ? [...presentation.entities, row.entity]
                            : presentation.entities.filter(
                                (entity) => entity !== row.entity,
                              ),
                        })
                      }
                    />
                    <i
                      style={{
                        background:
                          visualPalette[
                            dataset.entities.indexOf(row.entity) %
                              visualPalette.length
                          ],
                      }}
                    />
                    <span>{row.entity}</span>
                    <b>
                      {row.value === null
                        ? '暂无数据'
                        : formatVisualValue(row.value)}
                    </b>
                  </label>
                ))}
            </div>
            <div className="visual-indicator-list">
              <h3>指标信息（最多选择两个）</h3>
              {datasets.map((entry) => (
                <label key={entry.id}>
                  <input
                    type="checkbox"
                    checked={entry.id === dataset.id || entry.id === comparisonDataset?.id}
                    disabled={entry.id !== dataset.id && entry.id !== comparisonDataset?.id && !!comparisonDataset}
                    onChange={(event) => {
                      if (entry.id === dataset.id) {
                        if (!event.target.checked && comparisonDataset) {
                          setSelection({ ...defaultPresentation(comparisonDataset), sourceIds: presentation.sourceIds, view: presentation.view, reportViews: presentation.reportViews });
                        }
                      } else update({ comparisonDatasetIds: event.target.checked ? [entry.id] : [] });
                    }}
                  />
                  <span>{entry.name}</span>
                  <small>{entry.unit}</small>
                </label>
              ))}
            </div>
          </aside>
        </div>
      ) : (
        <div className="visual-report" ref={reportElement}>
          {!report || !reportDataset ? (
            <>
              <h2>分析结果</h2>
              <p className="visual-definition">
                {dataset.name} · {presentation.startPeriod} -{' '}
                {presentation.endPeriod} · {presentation.entities.length}{' '}
                个国家/地区
              </p>
              <ReportViewSelection
                value={presentation.reportViews}
                onChange={(reportViews) => update({ reportViews })}
              />
              <AnalysisVisual dataset={dataset} comparisonDataset={comparisonDataset} presentation={presentation} />
              <div className="visual-empty">
                点击“生成分析结果”保存当前数据的分析与图表。
              </div>
            </>
          ) : (
            <>
              <header className="visual-report-identity">
                {editingReport ? <input aria-label="报告标题" value={report.title} onChange={(event) => setDraftReport({ ...report, title: event.target.value })} /> : <h2>{report.title}</h2>}
                <div className="visual-report-meta">
                  生成时间：{new Date(report.createdAt).toLocaleString('zh-CN')}{' '}
                  · 当前年份：{report.presentation.currentPeriod} · 覆盖{' '}
                  {report.presentation.entities.length} 个国家/地区
                </div>
              </header>
              {report.sourceCoverage && (report.sourceCoverage.status === 'partial' || report.sourceCoverage.usedSources < report.sourceCoverage.candidateSources) && (
                <p className="visual-message" role="status">
                  {report.sourceCoverage.usedSources < report.sourceCoverage.candidateSources
                    ? `部分来源未取得可核验数据：采用 ${report.sourceCoverage.usedSources} 个来源，共 ${report.sourceCoverage.candidateSources} 个候选来源。`
                    : `本次报告为部分结果：采用 ${report.sourceCoverage.usedSources} 个来源，共 ${report.sourceCoverage.candidateSources} 个候选来源；请结合数据说明查看缺口。`}
                </p>
              )}
              {reportConclusion && (
                <section className="visual-report-section visual-report-conclusion">
                  <h3>{reportConclusion.title}</h3>
                  {reportConclusion.paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
                </section>
              )}
              {isRankingReport && reportDataset && (
                <RankingReportTable dataset={reportDataset} presentation={report.presentation} />
              )}
              {JSON.stringify(report.presentation) !==
                JSON.stringify(presentation) && (
                <p className="visual-message">
                  图表选择已变更，更新分析结果后同步到已保存报告。
                </p>
              )}
              <div className="visual-report-stats">
                {report.metrics.map((metric) => (
                  <div key={metric.label}>
                    <span>{metric.label}</span>
                    <strong>{metric.value}</strong>
                  </div>
                ))}
              </div>
              {report.sections
                .filter(
                  (section) =>
                    !['一句话结论', '完整排名', '方法与数据质量说明', '数据来源', '风险与展望'].includes(
                      section.title,
                    ),
                )
                .map((section) => (
                  <section
                    className="visual-report-section"
                    key={section.title}
                  >
                    <h3>{section.title}</h3>
                    {section.paragraphs.map((paragraph, index) => editingReport ? <textarea key={index} aria-label={`${section.title} 第${index + 1}段`} value={paragraph} onChange={(event) => setDraftReport({ ...report, sections: report.sections.map((item) => item === section ? { ...item, paragraphs: item.paragraphs.map((value, i) => i === index ? event.target.value : value) } : item) })} style={{ width: '100%', minHeight: 80 }} /> : <p key={index}>{paragraph}</p>)}
                  </section>
                ))}
              <section className="visual-report-section">
                <h3>数据分析表：{reportDataset.name}（单位：{reportDataset.unit || '—'}）</h3>
                {editingReport ? <EditableReportTable dataset={reportDataset} presentation={report.presentation} report={report} onChange={setDraftReport} /> : <AnalysisVisual
                  dataset={reportDataset}
                  presentation={{ ...report.presentation, view: 'table' }}
                />}
                {reportComparison && <><h3>数据分析表：{reportComparison.name}（单位：{reportComparison.unit || '—'}）</h3>{editingReport ? <EditableReportTable dataset={reportComparison} presentation={{ ...report.presentation, periods: selectVisualData(reportDataset, report.presentation).periods }} report={report} onChange={setDraftReport} /> : <AnalysisVisual dataset={reportComparison} presentation={{ ...report.presentation, periods: selectVisualData(reportDataset, report.presentation).periods, view: 'table' }} />}</>}
                {editingReport && <p>表格修改仅用于本报告；图表会同步显示，已有统计和分析文字不会自动重算，请一并检查修改。</p>}
              </section>
              <section className="visual-report-section">
                <h3>可视化图表</h3>
                <ReportViewSelection
                  value={presentation.reportViews}
                  onChange={(reportViews) => update({ reportViews })}
                />
                <div className="visual-report-meta">
                  时间区间：{report.presentation.startPeriod} -{' '}
                  {report.presentation.endPeriod} · 当前年份：
                  {report.presentation.currentPeriod}
                </div>
                {presentation.reportViews.map((view) => (
                  <figure
                    className="visual-report-figure"
                    data-visual-view={view}
                    key={view}
                  >
                    <figcaption>
                      {visualViews.find((entry) => entry.value === view)?.label}
                    </figcaption>
                    <AnalysisVisual
                      dataset={reportDataset}
                      comparisonDataset={reportComparison}
                      presentation={{
                        ...report.presentation,
                        reportViews: presentation.reportViews,
                        view,
                      }}
                    />
                  </figure>
                ))}
              </section>
              {report.sections
                .filter((section) =>
                  ['方法与数据质量说明', '数据来源', '风险与展望'].includes(
                    section.title,
                  ),
                )
                .map((section) => (
                  <section
                    className="visual-report-section"
                    key={section.title}
                  >
                    <h3>{section.title}</h3>
                    {section.paragraphs.map((paragraph, index) => editingReport ? <textarea key={index} aria-label={`${section.title} 第${index + 1}段`} value={paragraph} onChange={(event) => setDraftReport({ ...report, sections: report.sections.map((item) => item === section ? { ...item, paragraphs: item.paragraphs.map((value, i) => i === index ? event.target.value : value) } : item) })} style={{ width: '100%', minHeight: 80 }} /> : <p key={index}>{paragraph}</p>)}
                  </section>
                ))}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function RankingReportTable({ dataset, presentation }: { dataset: AnalysisVisualDataset; presentation: AnalysisPresentation }) {
  const { periods, rows } = selectVisualData(dataset, presentation);
  const periodIndex = periods.indexOf(presentation.currentPeriod);
  const china = rows.find((row) => /^(中国|China|CHN)$/i.test(row.entity));
  const ranked = [...rows].sort((left, right) => {
    const leftValue = periodIndex < 0 ? null : left.values[periodIndex];
    const rightValue = periodIndex < 0 ? null : right.values[periodIndex];
    return (rightValue ?? -Infinity) - (leftValue ?? -Infinity);
  });
  const referenceEntity = china ?? ranked[0];
  const referenceValue = periodIndex >= 0 ? referenceEntity?.values[periodIndex] : null;
  return (
    <section className="visual-report-section visual-ranking-table">
      <h3>{presentation.currentPeriod} 年完整排名（{ranked.filter((row) => periodIndex >= 0 && row.values[periodIndex] !== null).length} 个经济体）</h3>
      <div style={{ overflowX: 'auto' }}>
        <table>
          <thead><tr><th>排名</th><th>经济体</th><th>{dataset.name}（{dataset.unit || '—'}）</th><th>{china ? '相对中国' : '相对第 1 名'}</th></tr></thead>
          <tbody>{ranked.map((row, index) => {
            const value = periodIndex < 0 ? null : row.values[periodIndex];
            const rank = ranked.slice(0, index).filter((item) => periodIndex >= 0 && item.values[periodIndex] !== null).length + 1;
            return <tr key={row.entity}><td>{value === null ? '—' : rank}</td><th>{row.entity}</th><td>{value === null ? '暂无数据' : formatVisualValue(value)}</td><td>{value === null || referenceValue == null || referenceValue === 0 ? '—' : `${(value / referenceValue).toFixed(2)} 倍`}</td></tr>;
          })}</tbody>
        </table>
      </div>
    </section>
  );
}

function EditableReportTable({ dataset, presentation, report, onChange }: { dataset: AnalysisVisualDataset; presentation: AnalysisPresentation; report: AnalysisVisualReport; onChange: (report: AnalysisVisualReport) => void }) {
  const { periods, rows } = selectVisualData(dataset, presentation);
  return <div style={{ overflowX: 'auto' }}><table><thead><tr><th>国家/地区</th>{periods.map((period) => <th key={period}>{period}</th>)}</tr></thead><tbody>{rows.map((row) => <tr key={row.entity}><th>{row.entity}</th>{row.values.map((value, index) => <td key={periods[index]}><input aria-label={`${dataset.name} ${row.entity} ${periods[index]}`} type="number" step="any" style={{ width: 110 }} value={value ?? ''} onChange={(event) => { const next = event.target.value === '' ? null : event.target.valueAsNumber; if (next !== null && !Number.isFinite(next)) return; const edits = (report.edits ?? []).filter((item) => !(item.datasetId === dataset.id && item.entity === row.entity && item.period === periods[index])); onChange({ ...report, edits: [...edits, { datasetId: dataset.id, entity: row.entity, period: periods[index], value: next }] }); }} /></td>)}</tr>)}</tbody></table></div>;
}

function ReportViewSelection({
  value,
  onChange,
}: {
  value: AnalysisVisualView[];
  onChange: (value: AnalysisVisualView[]) => void;
}) {
  return (
    <div
      className="visual-report-selection"
      role="group"
      aria-label="报告导出图表"
    >
      {visualViews.map((view) => (
        <label key={view.value}>
          <input
            type="checkbox"
            checked={value.includes(view.value)}
            disabled={value.length === 1 && value[0] === view.value}
            onChange={(event) =>
              onChange(
                event.target.checked
                  ? [...value, view.value]
                  : value.filter((item) => item !== view.value),
              )
            }
          />
          {view.label}
        </label>
      ))}
    </div>
  );
}

function TimeControls({
  dataset,
  presentation,
  onChange,
}: {
  dataset: AnalysisVisualDataset;
  presentation: AnalysisPresentation;
  onChange: (patch: Partial<AnalysisPresentation>) => void;
}) {
  const start = dataset.periods.indexOf(presentation.startPeriod);
  const end = dataset.periods.indexOf(presentation.endPeriod);
  const current = dataset.periods.indexOf(presentation.currentPeriod);
  return (
    <div className="visual-time-controls">
      <div className="visual-time-summary">
        <span>
          探索时间 {presentation.startPeriod} - {presentation.endPeriod}
        </span>
        <span>当前年份 {presentation.currentPeriod}</span>
      </div>
      <label>
        起始年份
        <input
          type="range"
          aria-label="起始年份"
          min={0}
          max={dataset.periods.length - 1}
          value={start}
          onChange={(event) => {
            const next = Math.min(Number(event.target.value), end);
            onChange({
              periods: undefined,
              startPeriod: dataset.periods[next],
              currentPeriod: dataset.periods[Math.max(current, next)],
            });
          }}
        />
        <output>{presentation.startPeriod}</output>
      </label>
      <label>
        结束年份
        <input
          type="range"
          aria-label="结束年份"
          min={0}
          max={dataset.periods.length - 1}
          value={end}
          onChange={(event) => {
            const next = Math.max(Number(event.target.value), start);
            onChange({
              periods: undefined,
              endPeriod: dataset.periods[next],
              currentPeriod: dataset.periods[Math.min(current, next)],
            });
          }}
        />
        <output>{presentation.endPeriod}</output>
      </label>
      <label>
        当前年份
        <input
          type="range"
          aria-label="当前年份"
          min={start}
          max={end}
          value={current}
          onChange={(event) =>
            onChange({
              currentPeriod:
                presentation.periods?.reduce(
                  (best, period) =>
                    Math.abs(
                      dataset.periods.indexOf(period) -
                        Number(event.target.value),
                    ) <
                    Math.abs(
                      dataset.periods.indexOf(best) -
                        Number(event.target.value),
                    )
                      ? period
                      : best,
                  presentation.periods[0],
                ) ?? dataset.periods[Number(event.target.value)],
            })
          }
        />
        <output>{presentation.currentPeriod}</output>
      </label>
    </div>
  );
}
