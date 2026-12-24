import type { ResearchSearchResponse, ResearchSource } from '@agent/contracts';
import type { AnalysisSession } from '../api/data-analysis';
import { renderMarkdown } from '../utils/markdown';
import AnalysisVisual from './AnalysisVisual';
import {
  datasetsFromSources,
  defaultPresentation,
  displayEntityName,
} from '../utils/analysis-visualization';
import { formatResearchNumber } from '@agent/contracts';
import { sourceCardTitle } from '../utils/source-display-text';

/** Initial evidence report. The final, user-configured analysis is generated in the workbench. */
export default function ResearchReport({
  result,
  analysis,
  busy,
  onSource,
  onCitation,
}: {
  result: ResearchSearchResponse;
  analysis?: AnalysisSession;
  busy: boolean;
  onSource: (source: ResearchSource) => void;
  onCitation?: (source: ResearchSource) => void;
}) {
  const observations = analysis?.observations ?? [];
  const usableObservations = observations.filter(
    (item) => item.value != null && item.normalizationStatus !== 'unknown',
  );
  const summary = analysis?.summary ?? [];
  const entities = new Set(usableObservations.map((x) => x.entity).filter(Boolean));
  const periods = [
    ...new Set(usableObservations.map((x) => x.period).filter(Boolean)),
  ].sort();
  const conflicts = summary.filter((x) => x.conflict);
  const local = result.sources.filter((x) => x.origin !== 'exa');
  const dataset =
    analysis?.visualDatasets?.[0] ?? datasetsFromSources(result.sources)[0];
  const datasetObservations = dataset?.points.filter(
    (point) => point.value != null && !point.conflict,
  ) ?? [];
  const entityCount = entities.size || dataset?.entities.length || 0;
  const indicatorCount = analysis?.availableIndicators.length || (dataset ? 1 : 0);
  const candidateAnswer = result.answerSourceIds?.length
    ? result.answer
    : analysis?.llmSummary || result.answer;
  // Do not show a deterministic answer when document extraction produced no
  // usable observations. This prevents a ranking claim beside “有效观测 0”.
  const hasUsableData =
    usableObservations.length > 0 || datasetObservations.length > 0;
  const answer =
    usableObservations.length > 0 && !isStructuredDump(candidateAnswer)
      ? candidateAnswer
      : '';
  const observedSummary = usableObservations.length
    ? summary.filter((item) => item.value != null)
    : [];
  if (busy) return null;
  return (
    <article className="research-report" aria-label="研究报告">
      <header>
        <h1>{result.query}</h1>
        <div className="research-report-meta">
          任务 {result.runId} ·{' '}
          {analysis
            ? `生成时间：${new Date(analysis.createdAt).toLocaleString('zh-CN', { hour12: false })}`
            : busy
              ? '正在整理研究报告'
              : '检索摘要'}
          <br />
          检索范围：
          {result.mode === 'knowledge'
            ? '知识库'
            : result.mode === 'mixed'
              ? '知识库与互联网'
              : '互联网'}{' '}
          · {result.sources.length} 个来源 · 输入：{result.query}
        </div>
      </header>
      {local.length > 0 && (
        <div className="research-knowledge-match">
          知识库匹配：命中 {local.length}{' '}
          份相关文档，已与联网来源共同纳入本次研究。
        </div>
      )}
      <section>
        <h2>
          <b>1</b> 核心结论
        </h2>
        {answer ? (
          <div className="research-report-copy">
            {renderMarkdown(answer, (number) => {
              const sourceId = result.answerSourceIds?.[number - 1];
              const source = sourceId
                ? result.sources.find((item) => item.id === sourceId)
                : result.sources[number - 1];
              if (source) onCitation?.(source);
            })}
          </div>
        ) : observedSummary.length ? (
          <ul>
            {observedSummary.slice(0, 6).map((item) => (
              <li key={item.key}>
                {item.entity || '研究对象'} {item.period || ''}{' '}
                {item.indicatorName}：{formatResearchNumber(item.value!)}{' '}
                {item.unit}（{item.sourceCount} 个来源，{item.observationCount}{' '}
                条观测）
              </li>
            ))}
          </ul>
        ) : datasetObservations.length ? (
          <>
            <p>
              已从结构化来源提取 {datasetObservations.length} 条数值；这些数据尚未经过跨来源核验。
            </p>
            <ul>
              {datasetObservations.slice(0, 6).map((point) => (
                <li key={`${point.entity}:${point.period}`}>
                  {displayEntityName(point.entity)} · {point.period}：
                  {formatResearchNumber(point.value!)} {dataset?.unit}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p>
            {busy
              ? '正在提取来源中的数据，完成标准化、清洗和交叉验证后整理研究结论。'
              : analysis && !hasUsableData
                ? '数据解析未产生有效观测，暂不生成确定性研究结论。请检查来源内容、指标口径或重新处理文档。'
                : '本次来源暂未提供可用的研究结论，请查看原始来源及数据处理提示。'}
          </p>
        )}
      </section>
      <section>
        <h2>
          <b>2</b> 关键数据解读
        </h2>
        {usableObservations.length > 0 && summary.length ? (
          <ul>
            {summary.slice(0, 8).map((item) => (
              <li key={item.key}>
                {item.entity || '研究对象'} · {item.period || '未注明时间'} ·{' '}
                {item.indicatorName}：
                {item.value == null
                  ? '暂无可比值'
                  : `${formatResearchNumber(item.value)} ${item.unit}`}
                。{item.sourceCount} 个来源、{item.observationCount} 条观测
                {item.conflict ? '，存在口径或数值差异，需核验' : ''}。
                {item.sourceIds.map((id) => {
                  const index = result.sources.findIndex((s) => s.id === id);
                  return index < 0 ? null : (
                    <button
                      className="research-citation"
                      key={id}
                      onClick={() =>
                        (onCitation ?? onSource)(result.sources[index])
                      }
                      title={sourceCardTitle(result.sources[index].title, result.sources[index].sourceUrl)}
                    >
                      [{index + 1}]
                    </button>
                  );
                })}
              </li>
            ))}
          </ul>
        ) : datasetObservations.length ? (
          <p>
            当前可视化数据包含 {datasetObservations.length} 条有效数值；这些数值尚未进入逐来源观测汇总。
          </p>
        ) : (
          <p>
            {busy
              ? '正在提取各文档中的实体、时间、指标、数值和单位…'
              : '尚未提取到可比较的结构化数据，不以文档数量代替有效数据量。'}
          </p>
        )}
      </section>
      <section>
        <h2>
          <b>3</b> 趋势与差异分析
        </h2>
        <p>
          {analysis
            ? usableObservations.length === 0 && datasetObservations.length === 0
              ? '数据解析未产生有效观测，无法进行趋势、差异或排名分析。'
              : usableObservations.length
                ? `已提取 ${usableObservations.length} 条有效观测（共 ${observations.length} 条记录），覆盖 ${entities.size} 个实体、${periods.length} 个时间点和 ${analysis.availableIndicators.length} 个指标。${conflicts.length ? `其中 ${conflicts.length} 组存在来源冲突，请结合来源口径核验。` : '当前提取结果未标记数值冲突；单一来源的数值仍需补充独立证据。'}`
                : `当前结构化数据表包含 ${datasetObservations.length} 条有效数值；这些数值已可视化，但尚未进入研究观测汇总和交叉验证。`
            : datasetObservations.length
              ? `已从结构化来源读取 ${datasetObservations.length} 条数据，可查看数值表；交叉来源的研究分析尚未执行。`
              : '数据处理完成后展示覆盖范围、差异与可视化。'}
        </p>
        {hasUsableData && dataset && (
          <div className="research-inline-chart">
            <AnalysisVisual
              dataset={dataset}
              presentation={{ ...defaultPresentation(dataset), view: 'line' }}
            />
          </div>
        )}
      </section>
      <section>
        <h2>
          <b>4</b> 风险与展望
        </h2>
        <p>
          不同来源的统计时间、单位和指标定义可能存在差异；缺失数据保留为空，冲突数据保留来源以便追溯。最终分析以工作台中确认的指标、实体和时间范围为准。
        </p>
        {analysis?.warnings?.length ? (
          <ul>
            {analysis.warnings.map((warning, i) => (
              <li key={i}>{warning}</li>
            ))}
          </ul>
        ) : null}
        {analysis?.sources
          ?.filter((s) => s.message)
          .map((s) => (
            <p key={s.id} className="research-source-note">
              {sourceCardTitle(s.title)}：{s.message}
            </p>
          ))}
      </section>
      <div className="research-report-kpis">
        {[
          ['检索来源', result.sources.length],
          ['有效数据', usableObservations.length || datasetObservations.length],
          ['覆盖实体', entityCount],
          ['分析指标', indicatorCount],
        ].map(([label, value]) => (
          <div key={label}>
            <span>{label}</span>
            <strong>{value}</strong>
          </div>
        ))}
      </div>
      {result.dataStatus && (
        <section className={`research-data-status research-data-status-${result.dataStatus.status}`}>
          <h3>
            数据可用性 ·{' '}
            {result.dataStatus.status === 'ready'
              ? '已获得结构化数据'
              : result.dataStatus.status === 'partial'
                ? '仅部分来源包含结构化数据'
                : '尚未获得结构化数据'}
          </h3>
          <p>
            已解析 {result.dataStatus.structuredSourceCount} 个结构化来源，
            {result.dataStatus.structuredRecordCount} 条数值记录。
          </p>
          {result.dataStatus.reasons.length > 0 && (
            <ul>
              {result.dataStatus.reasons.slice(0, 3).map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          )}
        </section>
      )}
      <div className="research-report-insights">
        <section>
          <h3>数据标准化与清洗</h3>
          <p>
            {analysis
              ? `已检查 ${observations.length} 条观测：有效 ${usableObservations.length} 条，自动换算 ${observations.filter((x) => x.normalizationStatus === 'converted').length} 条，单位一致 ${observations.filter((x) => x.normalizationStatus === 'same').length} 条，待核验 ${observations.filter((x) => x.normalizationStatus === 'unknown').length} 条。`
              : '等待数据处理结果。'}
          </p>
        </section>
        <section>
          <h3>智能分析与交叉验证</h3>
          <p>
            {analysis
              ? `已对照 ${summary.filter((x) => x.sourceCount > 1).length} 组多来源观测，发现 ${conflicts.length} 组数值差异；${summary.filter((x) => x.sourceCount === 1).length} 组只有单一来源，不能视为已交叉验证。`
              : '等待数据处理结果。'}
          </p>
        </section>
      </div>
    </article>
  );
}

function isStructuredDump(value?: string) {
  const text = value?.trim() ?? '';
  if (!text) return false;
  const jsonLike =
    /\{\s*"(?:country|countryCode|indicatorCode|catalogIndicatorCode|worldBankIndicatorCode|year|value)"\s*:/.test(
      text,
    );
  const containsManyRows =
    (text.match(/"indicatorCode"\s*:/g)?.length ?? 0) > 1;
  return jsonLike || containsManyRows;
}
