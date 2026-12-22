import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../infrastructure/prisma/prisma.service';
import type { SourceEntity } from './research.types';
import { ResearchRepository } from './research.repository';
import { isLowQualityPageText } from './exa-content-hydration.service';
import { isParameterErrorPage } from '../common/utils/external-text-quality';

const countryGuidance =
  'Required parameter — country. Please select a country to filter the table';

it.each([
  ['Invalid Geo Code. Please go back and select a country.', true],
  ['Invalid parameter: reporting period. Please try again.', true],
  ['Missing required parameter: country. Please select a country.', true],
  ['Required parameter "country" is missing. Please enter a value.', true],
  ['Required parameter was not supplied. Please try again.', true],
  ['参数错误，请返回重新选择。', true],
  ['参数缺失，请重新选择国家。', true],
  [countryGuidance, false],
  ['Required input: year. Please enter a year to compare exports.', false],
  [
    'Required parameter: year — please select how to show missing values.',
    false,
  ],
  [
    'Documentation on handling invalid geo code responses in applications.',
    false,
  ],
] as const)(
  'checks long external pages before preserving a cached body: %s',
  async (lead, invalid) => {
    const config = { get: jest.fn(() => 'memory') } as unknown as ConfigService;
    const repository = new ResearchRepository({} as PrismaService, config);
    const text = `International statistics by country and year\n${lead}\n${'Exports 2024 1240 Imports 2024 2340 '.repeat(320)}`;
    const input = {
      title: 'Annual statistics',
      origin: 'exa' as const,
      storageType: 'knowledge' as const,
      sourceUrl: 'https://stats.example.org/report',
      textContent: text,
      searchText: text,
      recordCount: 0,
      metadata: { contentMode: 'full' },
    };
    await repository.createSource(input);
    const next = await repository.createSource({
      ...input,
      textContent: input.title,
      searchText: input.title,
      metadata: { contentMode: 'deferred' },
    });
    expect(isParameterErrorPage(lead)).toBe(invalid);
    expect(isLowQualityPageText(input.title, text)).toBe(invalid);
    expect(next.textContent).toEqual(invalid ? input.title : text);
    expect(next.metadata?.contentMode).toEqual(invalid ? 'deferred' : 'full');
  },
);

it('keeps the stored report and search text when a deferred hit follows required-field guidance', async () => {
  const text = `${countryGuidance}\n${'Exports 2024 1240 Imports 2024 2340 '.repeat(40)}`;
  const cached = {
    id: 'report',
    sourceUrl: 'https://stats.example.org/report',
    textContent: text,
    searchText: `Annual statistics\n${text}`,
    metadata: { contentMode: 'full', fullTextFetchedAt: '2025-01-01' },
    createdAt: new Date(),
  };
  const researchSource = {
    findMany: jest.fn().mockResolvedValue([cached]),
    findUnique: jest.fn().mockResolvedValue(cached),
    update: jest.fn(({ data }: { data: object }) => ({ ...cached, ...data })),
  };
  const tx = { researchSource };
  const prisma = {
    ...tx,
    $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
  } as unknown as PrismaService;
  const config = { get: () => undefined } as unknown as ConfigService;
  const repository = new ResearchRepository(prisma, config);
  await repository.createSource({
    title: 'Annual statistics',
    origin: 'exa',
    storageType: 'knowledge',
    sourceUrl: cached.sourceUrl,
    textContent: 'Annual statistics',
    searchText: 'Annual statistics',
    recordCount: 0,
    metadata: { contentMode: 'deferred' },
  });
  expect(researchSource.update.mock.calls[0][0].data).toMatchObject({
    metadata: cached.metadata,
    textContent: cached.textContent,
    searchText: cached.searchText,
  });
});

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
