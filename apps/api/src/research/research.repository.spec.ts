import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../infrastructure/prisma/prisma.service';
import { ResearchRepository } from './research.repository';

describe('ResearchRepository supplemental sources', () => {
  it('persists new sources in the completed task history for its owner', async () => {
    const config = { get: jest.fn(() => 'memory') } as unknown as ConfigService;
    const repository = new ResearchRepository({} as PrismaService, config);
    const runId = await repository.createRun({
      userId: 'owner',
      query: 'research question',
      fingerprint: 'f1',
      filters: {},
    });
    await repository.completeRun({
      id: runId,
      matchedLocally: false,
      usedExa: false,
      sourceIds: [],
      sourceScores: {},
      cacheExpiresAt: new Date(Date.now() + 60_000),
      resultJson: { runId, query: 'research question', sources: [] },
    });
    const source = await repository.createSource({
      title: 'Supplement',
      origin: 'local',
      storageType: 'knowledge',
      sourceUrl: 'https://example.org/supplement',
      textContent: 'Description',
      searchText: 'Supplement',
      recordCount: 0,
      metadata: { userAdded: true, description: 'Description' },
    });

    await expect(
      repository.appendSourcesToRun(runId, 'owner', [source]),
    ).resolves.toBe(true);
    await expect(
      repository.appendSourcesToRun(runId, 'other-user', []),
    ).resolves.toBe(false);
    const [history] = await repository.listUserRuns('owner');
    expect(history?.result).toMatchObject({
      sources: [
        expect.objectContaining({
          id: source.id,
          userAdded: true,
          description: 'Description',
        }),
      ],
    });
    await expect(
      repository.userRunContainsSources(runId, 'owner', [source.id]),
    ).resolves.toBe(true);
    await expect(
      repository.updateUserRunReport(
        runId,
        'owner',
        'revised question',
        [source.id],
        {
          title: 'Revised report',
          markdown: 'Updated answer [S1]',
          generatedBy: 'template',
          createdAt: new Date().toISOString(),
        },
      ),
    ).resolves.toBe(true);
    const [reanalyzed] = await repository.listUserRuns('owner');
    expect(reanalyzed).toMatchObject({
      query: 'revised question',
      result: {
        query: 'revised question',
        answer: 'Updated answer [S1]',
        answerSourceIds: [source.id],
        sources: [expect.objectContaining({ id: source.id })],
      },
    });
  });
});
