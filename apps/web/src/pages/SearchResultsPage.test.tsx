// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  cleanup,
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type {
  AnalysisPresentation,
  AnalysisVisualDataset,
  LoginResponse,
  ResearchSearchResponse,
  ResearchSource,
} from '@agent/contracts';
import SearchResultsPage from './SearchResultsPage';
import { sourceBodyText, sourceCardTitle, sourceDisplayText } from '../utils/source-display-text';
import DataAnalysisWorkspace from '../DataAnalysisWorkspace';
import {
  searchDataAnalysisAsync,
  SEARCH_MAX_WAIT_MS,
  SearchClientTimeoutError,
  createAnalysisSession,
  getAnalysisSession,
  getResearchHistory,
  getRecentAnalysisSessions,
  type AnalysisSession,
} from '../api/data-analysis';

import type { PendingSearchJob } from '../search-progress';
import { carryResearchSources, generateResearchReport } from '../api/research';
import {
  buildVisualOption,
  mapCountryCode,
  unmappedMapEntities,
} from '../utils/analysis-visualization';

it('来源展示将接口 JSON 和表格行转换为可读名称与摘要', () => {
  const payload = '{"data":{"types":[{"name":"年度数据","code":"3"}],"items":[{"explain":"出生率指标"}]}}';
  expect(sourceCardTitle(payload, 'https://data.stats.gov.cn/query')).toBe('国家数据');
  expect(sourceDisplayText(payload)).toBe('年度数据 · 出生率指标');
  expect(sourceBodyText('{"broken":')).toContain('片段不完整');
  expect(sourceCardTitle('人口 2000 2005 2006 2007 2008', 'https://data.stats.gov.cn/table')).toBe('国家数据');
  expect(sourceCardTitle('中国人口出生率统计数据', 'https://data.stats.gov.cn/table')).toBe('中国人口出生率统计数据');
  expect(sourceDisplayText('人口预期寿命(%)^{(1)} & 71.1 & 75.2 & 75.3 & 75.6 & 75.7'))
    .toBe('人口预期寿命(%) · 71.1 · 75.2 · 75.3 · 75.6 · 75.7');
  expect(sourceDisplayText('[1] 国家统计局数据')).toBe('[1] 国家统计局数据');
});

vi.mock('lottie-web/build/player/lottie_svg', () => ({
  default: { loadAnimation: vi.fn() },
}));

vi.mock('../layouts/ResearchLayout', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../components/ResearchReport', () => ({
  default: ({
    result,
    analysis,
  }: {
    result: ResearchSearchResponse;
    analysis?: AnalysisSession;
  }) => (
    <article data-analysis-id={analysis?.id}>{result.answer}</article>
  ),
}));
vi.mock('../components/DepositKnowledgeModal', () => ({ default: () => null }));
vi.mock('../semantic-parse-summary', () => ({
  buildSemanticParseSummary: () => undefined,
  formatSemanticList: () => '',
}));
vi.mock('../api/data-analysis', () => ({
  searchDataAnalysisAsync: vi.fn(),
  createAnalysisSession: vi.fn(),
  getAnalysisSession: vi.fn(),
  getRecentAnalysisSessions: vi.fn().mockResolvedValue([]),
  getResearchHistory: vi.fn().mockResolvedValue([]),
  getKnowledgeSourcePreview: vi.fn(),
  deleteResearchHistory: vi.fn(),
  SearchClientTimeoutError: class extends Error {},
  SEARCH_MAX_WAIT_MS: 600_000,
}));
vi.mock('../api/research', () => ({
  carryResearchSources: vi.fn(),
  generateResearchReport: vi.fn(),
  addResearchSourceLink: vi.fn(),
  uploadSupplementalResearchFiles: vi.fn(),
  apiErrorMessage: (error: Error) => error.message,
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('地图视图按国家边界着色，并保留未匹配实体提示数据', () => {
  const dataset: AnalysisVisualDataset = {
    id: 'gdp',
    name: 'GDP',
    unit: '万亿美元',
    definition: '',
    periods: ['2025'],
    entities: ['中国', 'United States of America', 'Aird Platform'],
    points: [
      { entity: '中国', period: '2025', value: 19.5, conflict: false, sourceIds: [] },
      { entity: 'United States of America', period: '2025', value: 30.7, conflict: false, sourceIds: [] },
      { entity: 'Aird Platform', period: '2025', value: 2, conflict: false, sourceIds: [] },
    ],
    sources: [],
  };
  const presentation: AnalysisPresentation = {
    datasetId: dataset.id,
    entities: dataset.entities,
    startPeriod: '2025',
    endPeriod: '2025',
    currentPeriod: '2025',
    view: 'map',
    reportViews: ['map'],
  };
  const option = buildVisualOption(dataset, presentation) as {
    visualMap: {
      show: boolean;
      orient: string;
      itemWidth: number;
      itemHeight: number;
      inRange: { color: string[] };
    };
    series: Array<{
      type: string;
      map: string;
      data: Array<{ name: string; value: number | null }>;
    }>;
  };

  expect(option.series[0].type).toBe('map');
  expect(option.series[0].map).toBe('world-countries');
  expect(option.visualMap.show).toBe(false);
  expect(option.visualMap.orient).toBe('horizontal');
  expect(option.visualMap.itemWidth).toBeGreaterThan(100);
  expect(option.visualMap.itemHeight).toBeLessThan(20);
  expect(option.visualMap.inRange.color.at(-1)).toBe('#0b1f55');
  expect(option.series[0].data).toEqual([
    {
      name: 'USA',
      displayName: 'United States of America',
      value: 30.7,
      missing: false,
    },
    { name: 'CHN', displayName: '中国', value: 19.5, missing: false },
  ]);
  expect(mapCountryCode('中国')).toBe('CHN');
  expect(unmappedMapEntities(dataset.entities)).toEqual(['Aird Platform']);
});

it('折线图不为选中时间范围内没有有效值的国家生成图例项', () => {
  const dataset: AnalysisVisualDataset = {
    id: 'gdp',
    name: 'GDP',
    unit: 'USD',
    definition: '',
    periods: ['2025'],
    entities: ['United States', 'Italy', 'Korea'],
    sources: [],
    points: [
      {
        entity: 'United States', period: '2025', value: 30,
        conflict: false, sourceIds: ['source-a'],
      },
      {
        entity: 'Italy', period: '2025', value: null,
        conflict: false, sourceIds: ['source-a'],
      },
      {
        entity: 'Korea', period: '2025', value: null,
        conflict: true, sourceIds: ['source-a', 'source-b'],
      },
    ],
  };
  const option = buildVisualOption(dataset, {
    datasetId: dataset.id,
    entities: dataset.entities,
    startPeriod: '2025',
    endPeriod: '2025',
    currentPeriod: '2025',
    view: 'line',
    reportViews: ['line'],
  }) as { series: Array<{ name: string }> };

  expect(option.series.map((series) => series.name)).toEqual([
    'United States',
  ]);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

it('红框内按实际请求更新重新分析阶段，完成前隐藏旧报告', async () => {
  const search = deferred<ResearchSearchResponse>();
  const carry = deferred<ResearchSource[]>();
  const report = deferred<Awaited<ReturnType<typeof generateResearchReport>>>();
  vi.mocked(searchDataAnalysisAsync).mockReturnValue(search.promise);
  vi.mocked(carryResearchSources).mockReturnValue(carry.promise);
  vi.mocked(generateResearchReport).mockReturnValue(report.promise);
  render(
    <MemoryRouter>
      <Page />
    </MemoryRouter>,
  );
  const button = screen.getByRole('button', { name: '重新分析' });
  await waitFor(() =>
    expect((button as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(button);
  expect(screen.getByRole('region', { name: '重新分析进度' })).toBeTruthy();
  expect(screen.queryByText('原初步报告')).toBeNull();
  expect(screen.queryByText('检索完成')).toBeNull();
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(
    '0',
  );
  const onSnapshot = vi.mocked(searchDataAnalysisAsync).mock.calls[0][5]!;
  act(() =>
    onSnapshot({
      progress: { stage: 'searching', message: '正在刷新多源检索' },
    } as Parameters<typeof onSnapshot>[0]),
  );
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(
    '1',
  );
  expect(screen.getByRole('status').textContent).toContain('正在刷新多源检索');
  await act(async () => search.resolve({ ...initial, runId: 'new' }));
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(
    '2',
  );
  await act(async () => carry.resolve(oldSources));
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(
    '3',
  );
  expect(screen.queryByText('原初步报告')).toBeNull();
  await act(async () =>
    report.resolve({
      title: '新报告',
      markdown: '新进度测试报告',
      generatedBy: 'ai',
      createdAt: '2026-11-30T00:00:00Z',
    }),
  );
  await screen.findByText('新进度测试报告');
  expect(screen.queryByRole('region', { name: '重新分析进度' })).toBeNull();
});

it('重新分析失败后退出加载并恢复旧报告和来源勾选', async () => {
  const search = deferred<ResearchSearchResponse>();
  vi.mocked(searchDataAnalysisAsync).mockReturnValue(search.promise);
  render(
    <MemoryRouter>
      <Page />
    </MemoryRouter>,
  );
  const button = screen.getByRole('button', { name: '重新分析' });
  await waitFor(() =>
    expect((button as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(button);
  await act(async () => search.reject(new Error('重新检索失败，请重试')));
  await screen.findByText('重新检索失败，请重试');
  expect(screen.getByText('原初步报告')).toBeTruthy();
  expect(screen.queryByRole('region', { name: '重新分析进度' })).toBeNull();
  expect(
    (screen.getByRole('button', { name: '重新分析' }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
  expect(
    (
      document
        .getElementById('research-source-unchecked')!
        .querySelector('input') as HTMLInputElement
    ).checked,
  ).toBe(false);
});
const source = (id: string): ResearchSource => ({
  id,
  title: id,
  origin: 'local',
  storageType: 'knowledge',
  sourceUrl: null,
  mimeType: 'text/plain',
  excerpt: '',
  recordCount: 0,
  createdAt: '2026-11-30T00:00:00Z',
});
const oldSources = [source('kept'), source('unchecked')];
const initial = {
  runId: 'old',
  query: '原研究问题',
  answer: '原初步报告',
  sources: oldSources,
  mode: 'mixed',
  stages: [],
} as unknown as ResearchSearchResponse;
const searchJob: PendingSearchJob = {
  query: '新研究问题',
  filters: {
    countries: [], regions: [], entities: [], indicators: [], timeRanges: [], sources: [],
  },
  mode: 'mixed',
  startedAt: 1,
};
function savedSession(
  id: string,
  result: ResearchSearchResponse,
  selectedSourceIds: string[],
): AnalysisSession {
  return {
    id,
    runId: result.runId,
    query: result.query,
    createdAt: '2026-11-30T00:00:00Z',
    status: 'ready',
    selectedSourceIds,
    sources: [],
    availableIndicators: [],
    rows: [],
    observations: [],
    summary: [],
    warnings: [],
  };
}
function Page({
  newSearch = false,
  initialResult = initial,
}: {
  newSearch?: boolean;
  initialResult?: ResearchSearchResponse;
}) {
  const [result, setResult] = useState(newSearch ? null : initialResult);
  const [pending, setPending] = useState(newSearch ? searchJob : null);
  const [ids, setIds] = useState(newSearch ? [] : ['kept']);
  const location = useLocation();
  return (
    <>
    <div data-testid="location">{location.pathname}{location.search}</div>
    <SearchResultsPage
      session={{ accessToken: 'token' } as LoginResponse}
      result={result}
      selectedIds={ids}
      onSelectionChange={setIds}
      onResult={(next) => {
        setResult(next);
        setPending(null);
      }}
      pendingSearch={pending}
      onClearPending={() => setPending(null)}
      onHistorySelect={(next) => {
        setResult(next);
        setIds([]);
      }}
      onAnalysisPending={vi.fn()}
      onAnalysisReady={vi.fn()}
      onSearchFailed={vi.fn()}
      onLogout={vi.fn()}
      onBack={vi.fn()}
    />
    </>
  );
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.search}</output>;
}

it('新检索自动分析系统找到的来源，完成后留在结果页', async () => {
  const run = { ...initial, runId: 'new-search', query: searchJob.query };
  const analysis = deferred<AnalysisSession>();
  vi.mocked(createAnalysisSession).mockReturnValueOnce(analysis.promise);
  vi.mocked(searchDataAnalysisAsync).mockResolvedValueOnce({
    ...run,
    sources: [...run.sources, { ...source('supplement'), userAdded: true }],
  });
  render(<MemoryRouter initialEntries={['/results']}><Page newSearch /></MemoryRouter>);
  await waitFor(() =>
    expect(createAnalysisSession).toHaveBeenCalledWith(
      { runId: run.runId, query: run.query, sourceIds: ['kept', 'unchecked'] },
      expect.any(AbortSignal),
    ),
  );
  expect(screen.queryByText(run.answer)).toBeNull();
  expect(screen.getByText('正在处理所选文档，完成后将展示初步检索结果…')).toBeTruthy();
  await act(async () =>
    analysis.resolve(savedSession('automatic-analysis', run, ['kept', 'unchecked'])),
  );
  await screen.findByRole('button', { name: '查看数据分析工作台' });
  expect(screen.getByText(run.answer).getAttribute('data-analysis-id')).toBe(
    'automatic-analysis',
  );
  expect(screen.getByTestId('location').textContent).toBe('/results');
  expect(createAnalysisSession).toHaveBeenCalledTimes(1);
  expect(document.querySelector<HTMLInputElement>('#research-source-supplement input')?.checked).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '查看数据分析工作台' }));
  expect(screen.getByTestId('location').textContent).toBe(
    '/analysis?sessionId=automatic-analysis&view=matrix',
  );
  expect(createAnalysisSession).toHaveBeenCalledTimes(1);
});

it('点击生成数据分析表立即进入工作台，由工作台启动数据提取', async () => {
  render(<MemoryRouter initialEntries={['/results']}><Page /></MemoryRouter>);
  const button = screen.getByRole<HTMLButtonElement>('button', { name: '生成数据分析表' });
  await waitFor(() => expect(button.disabled).toBe(false));
  expect(createAnalysisSession).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(screen.getByTestId('location').textContent).toBe('/analysis?view=matrix');
  expect(createAnalysisSession).not.toHaveBeenCalled();
});

it('工作台直接打开时自动创建所选来源的分析会话', async () => {
  const analysis = savedSession('workspace-analysis', initial, ['kept']);
  vi.mocked(createAnalysisSession).mockResolvedValueOnce(analysis);
  vi.mocked(getAnalysisSession).mockResolvedValueOnce(analysis);
  render(
    <MemoryRouter initialEntries={['/analysis?view=matrix']}>
      <LocationProbe />
      <DataAnalysisWorkspace
        result={initial}
        selectedIds={['kept']}
        onBack={vi.fn()}
        session={null}
        onLogout={vi.fn()}
      />
    </MemoryRouter>,
  );
  await waitFor(() =>
    expect(createAnalysisSession).toHaveBeenCalledWith(
      { runId: initial.runId, query: initial.query, sourceIds: ['kept'] },
      expect.any(AbortSignal),
    ),
  );
  await waitFor(() =>
    expect(screen.getByTestId('location').textContent).toBe(
      '?view=matrix&sessionId=workspace-analysis',
    ),
  );
  expect(getAnalysisSession).toHaveBeenCalledWith(
    'workspace-analysis',
    expect.any(AbortSignal),
  );
});

it('新检索可复用来源选择相同的历史分析', async () => {
  const run = { ...initial, runId: 'saved-search', query: searchJob.query };
  vi.mocked(searchDataAnalysisAsync).mockResolvedValueOnce(run);
  vi.mocked(getRecentAnalysisSessions).mockResolvedValueOnce([
    savedSession('existing-analysis', run, ['kept', 'unchecked']),
  ]);
  render(<MemoryRouter initialEntries={['/results']}><Page newSearch /></MemoryRouter>);
  await screen.findByRole('button', { name: '查看数据分析工作台' });
  expect(createAnalysisSession).not.toHaveBeenCalled();
  expect(document.querySelector<HTMLInputElement>('#research-source-unchecked input')?.checked).toBe(true);
});

it('带筛选条件的年度研究重新检索时沿用筛选条件', async () => {
  const filtered: ResearchSearchResponse = {
    ...initial,
    filters: { ...searchJob.filters, countries: ['澳大利亚'] },
    requirements: {
      version: 1,
      entities: [{ code: 'AUS', kind: 'country', name: '澳大利亚' }],
      years: [2025],
      metrics: ['gdp_current_usd'],
      sourcePolicy: 'prefer',
      sources: ['https://data.worldbank.org'],
    },
  };
  const search = deferred<ResearchSearchResponse>();
  vi.mocked(searchDataAnalysisAsync).mockReturnValueOnce(search.promise);
  render(
    <MemoryRouter>
      <Page initialResult={filtered} />
    </MemoryRouter>,
  );
  const button = screen.getByRole<HTMLButtonElement>('button', { name: '重新分析' });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  expect(searchDataAnalysisAsync).toHaveBeenCalledWith(
    filtered.query,
    filtered.filters,
    'mixed',
    expect.any(AbortSignal),
    SEARCH_MAX_WAIT_MS,
    expect.any(Function),
    expect.stringContaining('reanalyze:old:'),
    undefined,
    true,
  );
});

it('重新分析真正重新检索，保留旧来源和取消勾选状态，再刷新本页初步报告', async () => {
  vi.mocked(searchDataAnalysisAsync).mockResolvedValue({
    ...initial,
    runId: 'new',
    sources: [source('fresh'), source('unchecked')],
  });
  vi.mocked(carryResearchSources).mockResolvedValue(oldSources);
  vi.mocked(generateResearchReport).mockResolvedValue({
    title: '新报告',
    markdown: '新的初步报告',
    generatedBy: 'ai',
    createdAt: '2026-11-30T00:00:00Z',
  });
  vi.mocked(createAnalysisSession).mockResolvedValue({
    id: 'new-analysis',
  } as never);
  render(
    <MemoryRouter>
      <Page />
    </MemoryRouter>,
  );
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: '重新分析' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  fireEvent.change(screen.getByLabelText('研究问题'), {
    target: { value: '修改后的研究问题' },
  });
  fireEvent.click(screen.getByRole('button', { name: '重新分析' }));
  await screen.findByText('新的初步报告');
  expect(searchDataAnalysisAsync).toHaveBeenCalledWith(
    '修改后的研究问题',
    undefined,
    'mixed',
    expect.any(AbortSignal),
    SEARCH_MAX_WAIT_MS,
    expect.any(Function),
    expect.stringContaining('reanalyze:old:'),
    undefined,
    true,
  );
  expect(carryResearchSources).toHaveBeenCalledWith(
    'new',
    'old',
    ['kept', 'unchecked'],
    expect.any(AbortSignal),
  );
  expect(generateResearchReport).toHaveBeenCalledWith(
    '修改后的研究问题',
    ['kept', 'fresh'],
    expect.any(AbortSignal),
    'new',
  );
  expect(createAnalysisSession).not.toHaveBeenCalled();
  expect(document.getElementById('research-source-unchecked')).toBeTruthy();
  expect(
    (
      document
        .getElementById('research-source-unchecked')!
        .querySelector('input') as HTMLInputElement
    ).checked,
  ).toBe(false);
});

it('重新分析期间切换到其他任务后，取消旧请求并展示所选任务数据', async () => {
  const search = deferred<ResearchSearchResponse>();
  const otherTask: ResearchSearchResponse = {
    ...initial,
    runId: 'other-task',
    query: '其他任务的问题',
    answer: '其他任务的报告内容',
    sources: [source('other-source')],
  };
  vi.mocked(searchDataAnalysisAsync).mockReturnValueOnce(search.promise);
  vi.mocked(getResearchHistory).mockResolvedValue([
    {
      id: otherTask.runId,
      query: otherTask.query,
      createdAt: '2026-12-01T00:00:00Z',
      result: otherTask,
    },
  ]);
  render(
    <MemoryRouter>
      <Page />
    </MemoryRouter>,
  );
  await waitFor(() => expect(getResearchHistory).toHaveBeenCalled());

  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: '重新分析' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole('button', { name: '重新分析' }));
  await screen.findByRole('region', { name: '重新分析进度' });
  fireEvent.click(await screen.findByRole('button', { name: /其他任务的问题/ }));

  expect(await screen.findByText(otherTask.answer)).toBeTruthy();
  expect(screen.queryByRole('region', { name: '重新分析进度' })).toBeNull();
  await act(async () => {
    search.resolve({ ...initial, runId: 'stale-reanalysis' });
  });
  expect(screen.getByText(otherTask.answer)).toBeTruthy();
  expect(screen.queryByText('原初步报告')).toBeNull();
  expect(carryResearchSources).not.toHaveBeenCalled();
  expect(generateResearchReport).not.toHaveBeenCalled();
});

it('重新分析等待超时后退出加载并说明服务端任务状态可能未结束', async () => {
  const search = deferred<ResearchSearchResponse>();
  vi.mocked(searchDataAnalysisAsync).mockReturnValueOnce(search.promise);
  render(
    <MemoryRouter>
      <Page />
    </MemoryRouter>,
  );
  const button = screen.getByRole<HTMLButtonElement>('button', {
    name: '重新分析',
  });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  await waitFor(() => expect(button.disabled).toBe(true));
  await act(async () => {
    search.reject(new SearchClientTimeoutError());
  });
  expect(
    await screen.findByText(/重新分析已等待 10 分钟/),
  ).toBeTruthy();
  expect(button.disabled).toBe(false);
});
