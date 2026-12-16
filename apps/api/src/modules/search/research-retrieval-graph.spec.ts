import { runResearchRetrievalGraph } from './research-retrieval-graph';
import type {
  ResearchEvaluation,
  ResearchSourcePlan,
} from '../semantic/semantic.types';

function plan(round: number, allowDiscovery = true): ResearchSourcePlan {
  return {
    status: 'ready',
    intentSummary: 'Find observations',
    dataNeeds: ['Missing years'],
    allowDiscovery,
    sources: Array.from({ length: 5 }, (_, index) => ({
      websiteUrl: `https://source${index}.org`,
      query: `annual capacity ${round}`,
      reason: '',
    })),
    discoveryQueries: {
      zh: `容量数据缺口 ${round}`,
      en: `capacity missing data ${round}`,
    },
  };
}
const insufficient: ResearchEvaluation = {
  sufficient: false,
  reason: 'Pages contain no values',
  gaps: ['2020 capacity missing'],
  coveredNeeds: [],
  evidenceUrls: [],
};
function summary() {
  return {
    attempted: 1,
    succeeded: 1,
    failed: 0,
    skipped: 0,
    results: [
      {
        sourceId: '',
        sourceName: '',
        results: [
          {
            title: 'Catalogue only',
            url: 'https://source0.org',
            description: 'No observations',
            extraSnippets: [],
          },
        ],
      },
    ],
  };
}

it('reserves discovery requests after scoped pages fail to fill data gaps', async () => {
  const retrieve = jest.fn().mockResolvedValue(summary());
  const replan = jest.fn().mockResolvedValue(plan(2));
  await runResearchRetrievalGraph({
    initialPlan: plan(1),
    retrieve,
    replan,
    evaluate: async () => insufficient,
    maxRounds: 2,
  });
  expect(
    retrieve.mock.calls[0][0].sources.every(
      (source: { websiteUrl: string }) => source.websiteUrl,
    ),
  ).toBe(true);
  expect(
    retrieve.mock.calls[1][0].sources.filter(
      (source: { websiteUrl: string }) => !source.websiteUrl,
    ),
  ).toHaveLength(2);
  expect(replan.mock.calls[0][0].gaps).toEqual(['2020 capacity missing']);
});

it('keeps explicit source restrictions and never issues discovery requests', async () => {
  const retrieve = jest.fn().mockResolvedValue(summary());
  await runResearchRetrievalGraph({
    initialPlan: plan(1, false),
    retrieve,
    replan: async () => plan(2, false),
    evaluate: async () => insufficient,
    maxRounds: 2,
  });
  expect(retrieve.mock.calls).toHaveLength(2);
  expect(
    retrieve.mock.calls.every(([input]) =>
      input.sources.every(
        (source: { websiteUrl: string }) => source.websiteUrl,
      ),
    ),
  ).toBe(true);
});

it('does not let replanning enable discovery when the initial plan forbids it', async () => {
  const retrieve = jest.fn().mockResolvedValue(summary());
  const replan = jest.fn().mockResolvedValue(plan(2, true));
  await runResearchRetrievalGraph({
    initialPlan: plan(1, false),
    retrieve,
    replan,
    evaluate: async () => insufficient,
    maxRounds: 2,
  });
  expect(
    retrieve.mock.calls[1][0].sources.every(
      (source: { websiteUrl: string }) => source.websiteUrl,
    ),
  ).toBe(true);
});

it('keeps distinct planned page entry points for structured discovery', async () => {
  const retrieve = jest.fn().mockResolvedValue(summary());
  const initial = plan(1, false);
  initial.sources = [
    {
      websiteUrl: 'https://source0.org/catalog/a',
      query: 'annual capacity',
      reason: '',
    },
    {
      websiteUrl: 'https://source0.org/catalog/b',
      query: 'annual capacity',
      reason: '',
    },
  ];
  await runResearchRetrievalGraph({
    initialPlan: initial,
    retrieve,
    replan: async () => null,
    evaluate: async () => ({ ...insufficient, sufficient: true, gaps: [] }),
    maxRounds: 1,
  });
  expect(
    retrieve.mock.calls[0][0].sources.map(
      (source: { websiteUrl: string }) => source.websiteUrl,
    ),
  ).toEqual(['https://source0.org/catalog/a', 'https://source0.org/catalog/b']);
});

it('stops without issuing further searches after sufficient evidence', async () => {
  const retrieve = jest.fn().mockResolvedValue(summary());
  const replan = jest.fn();
  const result = await runResearchRetrievalGraph({
    initialPlan: plan(1),
    retrieve,
    replan,
    evaluate: async () => ({ ...insufficient, sufficient: true, gaps: [] }),
    maxRounds: 3,
  });
  expect(retrieve).toHaveBeenCalledTimes(1);
  expect(replan).not.toHaveBeenCalled();
  expect(result.round).toBe(1);
});
