import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../infrastructure/prisma/prisma.service';
import type { SourceEntity } from './research.types';
import { ResearchRepository } from './research.repository';

describe('ResearchRepository supplemental sources', () => {
  it('locks the run before merging concurrent supplemental source updates', async () => {
    const queryRaw = jest.fn().mockResolvedValue([]);
    const update = jest.fn().mockResolvedValue({});
    const transaction = jest.fn(async (callback) =>
      callback({
        $queryRaw: queryRaw,
        researchRun: {
          findFirst: jest.fn().mockResolvedValue({
            sourceIds: ['original'],
            resultJson: { sources: [{ id: 'original', title: 'Original' }] },
          }),
          update,
        },
      } as never),
    );
    const prisma = { $transaction: transaction } as unknown as PrismaService;
    const config = {
      get: jest.fn((key: string) =>
        key === 'STORAGE_DRIVER' ? 'postgres' : undefined,
      ),
    } as unknown as ConfigService;
    const repository = new ResearchRepository(prisma, config);
    const supplemental = ['supplement-a', 'supplement-b'].map(
      (id) =>
        ({
          id,
          title: id,
          origin: 'upload',
          storageType: 'structured',
          sourceUrl: null,
          mimeType: 'text/csv',
          excerpt: id,
          recordCount: 1,
          createdAt: new Date().toISOString(),
          textContent: id,
        }) as SourceEntity,
    );

    await expect(
      repository.appendSourcesToRun('run-1', 'owner', supplemental),
    ).resolves.toBe(true);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sourceIds: ['original', 'supplement-a', 'supplement-b'],
          resultJson: {
            sources: [
              { id: 'original', title: 'Original' },
              expect.objectContaining({ id: 'supplement-a' }),
              expect.objectContaining({ id: 'supplement-b' }),
            ],
          },
        }),
      }),
    );
  });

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
