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
import { MemoryRouter } from 'react-router-dom';
import type {
  LoginResponse,
  ResearchSearchResponse,
  ResearchSource,
} from '@agent/contracts';
import SearchResultsPage from './SearchResultsPage';
import {
  searchDataAnalysisAsync,
  createAnalysisSession,
} from '../api/data-analysis';
import { carryResearchSources, generateResearchReport } from '../api/research';

vi.mock('lottie-web/build/player/lottie_svg', () => ({
  default: { loadAnimation: vi.fn() },
}));

vi.mock('../layouts/ResearchLayout', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../components/ResearchReport', () => ({
  default: ({ result }: { result: ResearchSearchResponse }) => (
    <article>{result.answer}</article>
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
  getRecentAnalysisSessions: vi.fn().mockResolvedValue([]),
  getResearchHistory: vi.fn().mockResolvedValue([]),
  getKnowledgeSourcePreview: vi.fn(),
  deleteResearchHistory: vi.fn(),
  SearchClientTimeoutError: class extends Error {},
  SEARCH_MAX_WAIT_MS: 1000,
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
function Page() {
  const [result, setResult] = useState(initial);
  const [ids, setIds] = useState(['kept']);
  return (
    <SearchResultsPage
      session={{ accessToken: 'token' } as LoginResponse}
      result={result}
      selectedIds={ids}
      onSelectionChange={setIds}
      onResult={setResult}
      pendingSearch={null}
      onClearPending={vi.fn()}
      onHistorySelect={vi.fn()}
      onAnalysisPending={vi.fn()}
      onAnalysisReady={vi.fn()}
      onSearchFailed={vi.fn()}
      onLogout={vi.fn()}
      onBack={vi.fn()}
    />
  );
}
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
    undefined,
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
