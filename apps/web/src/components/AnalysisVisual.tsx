import { useEffect, useMemo, useRef, useState } from 'react';
import * as echarts from 'echarts';
import ReactECharts from 'echarts-for-react';
import { Download, Globe2, LineChart, TableProperties } from 'lucide-react';
import type {
  AnalysisPresentation,
  AnalysisVisualDataset,
  AnalysisVisualView,
} from '@agent/contracts';
import {
  buildVisualOption,
  buildComparisonOption,
  displayEntityName,
  downloadVisualBlob,
  formatVisualValue,
  selectVisualData,
  visualPalette,
  visualTableSvg,
  unmappedMapEntities,
  visualViews,
} from '../utils/analysis-visualization';
import './AnalysisVisual.css';

let worldMapPromise: Promise<void> | undefined;
function loadWorldMap() {
  if (echarts.getMap('world-countries')) return Promise.resolve();
  worldMapPromise ??= fetch(
    new URL('../assets/world-countries.json', import.meta.url),
  )
    .then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const geoJson = await response.json();
      echarts.registerMap(
        'world-countries',
        geoJson as Parameters<typeof echarts.registerMap>[1],
      );
    })
    .catch((error) => {
      worldMapPromise = undefined;
      throw error;
    });
  return worldMapPromise;
}

const icons = { line: LineChart, map: Globe2, table: TableProperties };
export function VisualViewTabs({
  value,
  onChange,
}: {
  value: AnalysisVisualView;
  onChange: (value: AnalysisVisualView) => void;
}) {
  return (
    <div className="visual-tabs" role="group" aria-label="图表视图">
      {visualViews.map((view) => {
        const Icon = icons[view.value];
        return (
          <button
            key={view.value}
            type="button"
            aria-pressed={view.value === value}
            onClick={() => onChange(view.value)}
          >
            <Icon size={14} />
            {view.label}
          </button>
        );
      })}
    </div>
  );
}

export default function AnalysisVisual({
  dataset,
  presentation,
  compact = false,
  exports = false,
  comparisonDataset,
}: {
  dataset: AnalysisVisualDataset;
  presentation: AnalysisPresentation;
  compact?: boolean;
  exports?: boolean;
  comparisonDataset?: AnalysisVisualDataset;
}) {
  const chartRef = useRef<ReactECharts>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [exportError, setExportError] = useState('');
  const [mapLoadError, setMapLoadError] = useState('');
  const [mapReady, setMapReady] = useState(() =>
    Boolean(echarts.getMap('world-countries')),
  );
  useEffect(() => {
    if (!containerRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) =>
      setNarrow(entry.contentRect.width < 480),
    );
    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (presentation.view !== 'map') {
      setMapLoadError('');
      return;
    }
    if (echarts.getMap('world-countries')) {
      setMapReady(true);
      return;
    }
    let cancelled = false;
    setMapReady(false);
    void loadWorldMap()
      .then(() => {
        if (!cancelled) {
          setMapReady(true);
          setMapLoadError('');
        }
      })
      .catch(() => {
        if (!cancelled) {
          setMapReady(false);
          setMapLoadError('世界地图加载失败，请检查网络后重试。');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [presentation.view]);
  const { periods, rows } = useMemo(
    () => selectVisualData(dataset, presentation),
    [dataset, presentation],
  );
  const hasValidObservation = rows.some((row) =>
    row.values.some((value) => value !== null),
  );
  const option = useMemo(
    () =>
      comparisonDataset && presentation.view === 'line'
        ? buildComparisonOption(
            dataset,
            comparisonDataset,
            presentation,
            compact || narrow,
          )
        : buildVisualOption(dataset, presentation, compact || narrow),
    [dataset, comparisonDataset, presentation, compact, narrow],
  );
  const tableSvg = useMemo(
    () => visualTableSvg(dataset, presentation),
    [dataset, presentation],
  );
  const unmappedEntities = useMemo(
    () => unmappedMapEntities(rows.map((row) => row.entity)),
    [rows],
  );
  const mapValues = rows.flatMap((row) =>
    row.current === null ? [] : [row.current],
  );
  const mapMinimum = mapValues.length ? Math.min(...mapValues) : 0;
  const mapMaximum = mapValues.length ? Math.max(...mapValues) : 0;
  const height = compact
    ? presentation.view === 'map'
      ? 250
      : 230
    : presentation.view === 'map'
      ? 440
      : 420;
  function getSvg() {
    if (presentation.view === 'table') return tableSvg;
    return chartRef.current?.getEchartsInstance().renderToSVGString() ?? '';
  }
  async function exportImage(format: 'png' | 'svg') {
    setExportError('');
    const svg = getSvg();
    if (!svg) return;
    if (format === 'svg') {
      downloadVisualBlob(
        new Blob([svg], { type: 'image/svg+xml' }),
        `${dataset.name}.svg`,
      );
      return;
    }
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width * 2;
      canvas.height = image.height * 2;
      const context = canvas.getContext('2d');
      if (!context) return;
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/png'),
      );
      if (blob) downloadVisualBlob(blob, `${dataset.name}.png`);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  function startExport(format: 'png' | 'svg') {
    void exportImage(format).catch(() =>
      setExportError('图表导出失败，请稍后重试。'),
    );
  }
  return (
    <div
      ref={containerRef}
      className={`analysis-visual${compact ? ' compact' : ''}`}
    >
      {exportError && (
        <p className="visual-message error" role="alert">
          {exportError}
        </p>
      )}
      {exports && (
        <div className="visual-export">
          <button
            type="button"
            onClick={() => startExport('png')}
            disabled={!rows.length}
          >
            <Download size={13} />
            导出 PNG
          </button>
          <button
            type="button"
            onClick={() => startExport('svg')}
            disabled={!rows.length}
          >
            <Download size={13} />
            导出 SVG
          </button>
        </div>
      )}
      {!rows.length || !periods.length ? (
        <div className="visual-empty">暂无数据，请选择国家/地区和时间范围</div>
      ) : presentation.view === 'table' ? (
        <div className="visual-table" style={{ maxHeight: height }}>
          <table>
            <thead>
              <tr>
                <th>国家/地区</th>
                {periods.map((period) => (
                  <th
                    className={
                      period === presentation.currentPeriod ? 'current' : ''
                    }
                    key={period}
                  >
                    {period}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.entity}>
                  <th>
                    <i
                      style={{
                        background:
                          visualPalette[
                            dataset.entities.indexOf(row.entity) %
                              visualPalette.length
                          ],
                      }}
                    />
                    {displayEntityName(row.entity)}
                  </th>
                  {row.values.map((value, index) => (
                    <td
                      className={
                        periods[index] === presentation.currentPeriod
                          ? 'current'
                          : ''
                      }
                      key={periods[index]}
                    >
                      {value === null
                        ? '暂无数据'
                        : formatVisualValue(value)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : presentation.view === 'line' && !hasValidObservation ? (
        <div className="visual-empty">
          当前国家/地区和时间范围暂无有效观测
        </div>
      ) : presentation.view === 'map' && !mapReady ? (
        <div
          className="visual-map-loading"
          role={mapLoadError ? 'alert' : 'status'}
        >
          {mapLoadError || '正在加载世界地图…'}
        </div>
      ) : (
        <>
          <ReactECharts
            ref={chartRef}
            option={option}
            notMerge
            opts={{ renderer: 'svg' }}
            style={{ height, width: '100%' }}
          />
          {presentation.view === 'map' && (
            <div className="visual-map-legend" aria-label="地图颜色范围">
              {mapValues.length > 0 && (
                <div className="visual-map-legend-scale">
                  <span>{formatVisualValue(mapMinimum)}</span>
                  <i aria-hidden="true" />
                  <span>{formatVisualValue(mapMaximum)}</span>
                </div>
              )}
              <div className="visual-map-caption">
                {unmappedEntities.length > 0 && (
                  <p>
                    有 {unmappedEntities.length} 个实体未匹配到国家边界
                    {unmappedEntities.length <= 4
                      ? `：${unmappedEntities.join('、')}`
                      : '，请在表格视图核对'}
                    ；地图仅着色可识别的国家/地区。
                  </p>
                )}
                <small>地图边界数据：Natural Earth，公共领域</small>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
