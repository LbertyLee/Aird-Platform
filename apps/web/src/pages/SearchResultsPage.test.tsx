// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  cleanup,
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
  expect(createAnalysisSession).toHaveBeenCalledWith(
    { runId: 'new', query: '修改后的研究问题', sourceIds: ['kept', 'fresh'] },
    expect.any(AbortSignal),
  );
  expect(document.getElementById('research-source-unchecked')).toBeTruthy();
  expect(
    (
      document
        .getElementById('research-source-unchecked')!
        .querySelector('input') as HTMLInputElement
    ).checked,
  ).toBe(false);
});
