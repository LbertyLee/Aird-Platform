import type { ResearchSearchResponse } from '@agent/contracts';
import type { SourceEntity } from '../../research/research.types';
import { WPP_2024_URL } from '../../research/un-wpp-data.service';
import { SearchOrchestratorService } from './search-orchestrator.service';

jest.mock('../../infrastructure/milvus/milvus.service', () => ({
  MilvusService: class MockMilvusService {},
}));

const query =
  '联合国2024年版的全球人口预测数据：澳大利亚与法国，1950-2100年，每年的人口总量数据、每年的人口总和生育率、每年的新生人口数据、每年的移民人口数据';

describe('SearchOrchestratorService WPP route', () => {
  it('returns direct WPP observations without invoking external search', async () => {
    const rows = [
      {
        country: 'Australia',
        countryCode: 'AUS',
        year: 1950,
        indicator: '人口总量',
        indicatorCode: 'population_total',
        value: 8_176_750,
        unit: '人',
        sourceUrl: WPP_2024_URL,
      },
      {
        country: 'Australia',
        countryCode: 'AUS',
        year: 2100,
        indicator: '人口总量',
        indicatorCode: 'population_total',
        value: 43_143_685,
        unit: '人',
        sourceUrl: WPP_2024_URL,
      },
    ];
    const wpp = {
      retrieveQuerySource: jest.fn().mockResolvedValue({
        scope: {
          countries: [{ code: 'AUS', name: '澳大利亚' }],
          years: ['1950', '2100'],
          metrics: [
            {
              code: 'population_total',
              name: '人口总量',
            },
          ],
        },
        source: {
          id: 'wpp-input',
          title: '联合国 WPP 2024 官方年度数据',
          origin: 'exa',
          storageType: 'structured',
          sourceUrl: WPP_2024_URL,
          mimeType: 'application/json',
          excerpt: '',
          recordCount: rows.length,
          createdAt: new Date().toISOString(),
          textContent: '',
          structuredData: rows,
          metadata: { analysisProvider: 'un-wpp-2024' },
        } satisfies SourceEntity,
      }),
    };
    const persisted: SourceEntity = {
      id: 'wpp-snapshot',
      title: 'WPP 2024 Australia 1950-2100',
      origin: 'local',
      storageType: 'structured',
      sourceUrl: null,
      mimeType: 'application/json',
      excerpt: '',
      recordCount: rows.length,
      createdAt: new Date().toISOString(),
      textContent: '',
      structuredData: rows,
      metadata: { analysisProvider: 'un-wpp-2024' },
    };
    const repository = {
      createSource: jest.fn().mockResolvedValue(persisted),
      createRun: jest.fn().mockResolvedValue('wpp-run'),
      completeRun: jest.fn().mockResolvedValue(undefined),
    };
    const external = {
      getStatus: jest.fn().mockReturnValue({ externalSearch: true }),
      search: jest.fn(),
    };
    const redis = { set: jest.fn().mockResolvedValue(undefined) };
    const notifications = {
      reportReady: jest.fn().mockResolvedValue(undefined),
    };
    const service = new SearchOrchestratorService(
      {} as never,
      external as never,
      {} as never,
      repository as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { get: jest.fn(() => undefined) } as never,
      {} as never,
      notifications as never,
      redis as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      wpp as never,
    );
    const search = (
      service as unknown as {
        searchUnmetered: (
          ...args: unknown[]
        ) => Promise<ResearchSearchResponse>;
      }
    ).searchUnmetered.bind(service);

    const result = await search('user-1', query, undefined, 'mixed');

    expect(wpp.retrieveQuerySource).toHaveBeenCalledWith(query);
    expect(external.search).not.toHaveBeenCalled();
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]?.recordCount).toBe(2);
    expect(result.plan.timeRanges).toEqual(['1950-2100']);
    expect(repository.createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    expect(repository.completeRun).toHaveBeenCalledWith(
      expect.objectContaining({ sourceIds: ['wpp-snapshot'] }),
    );
  });
});
