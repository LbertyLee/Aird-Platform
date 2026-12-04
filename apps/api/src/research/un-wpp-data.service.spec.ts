import { UnWppDataService, wpp2024QueryScope } from './un-wpp-data.service';

const query =
  '联合国2024年版的全球人口预测数据：澳大利亚与法国，1950-2100年，每年的人口总量数据、每年的人口总和生育率、每年的新生人口数据、每年的移民人口数据';

jest.setTimeout(30_000);

describe('UnWppDataService', () => {
  it('recognizes the WPP 2024 request and expands its full annual scope', () => {
    const scope = wpp2024QueryScope(query);

    expect(scope?.countries.map(({ code }) => code).sort()).toEqual([
      'AUS',
      'FRA',
    ]);
    expect(scope?.years).toHaveLength(151);
    expect(scope?.years[0]).toBe('1950');
    expect(scope?.years.at(-1)).toBe('2100');
    expect(scope?.metrics.map(({ code }) => code).sort()).toEqual([
      'births',
      'net_migration',
      'population_total',
      'tfr',
    ]);
    expect(wpp2024QueryScope(`${query}，高方案`)).toBeUndefined();
  });

  it('returns all 1208 verified observations from the bundled official workbook', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('network access disabled in this test'));
    let result: Awaited<ReturnType<UnWppDataService['retrieveQuerySource']>>;
    try {
      result = await new UnWppDataService().retrieveQuerySource(query);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }

    expect(result).toBeDefined();
    const rows = result!.source.structuredData as Array<
      Record<string, unknown>
    >;
    expect(rows).toHaveLength(1208);
    expect(result!.source.metadata?.analysisProvider).toBe('un-wpp-2024');
    expect(result!.source.recordCount).toBe(1208);

    const value = (countryCode: string, year: number, metric: string) =>
      rows.find(
        (row) =>
          row.countryCode === countryCode &&
          row.year === year &&
          row.indicatorCode === metric,
      )?.value;
    expect(value('AUS', 1950, 'population_total')).toBe(8_176_750);
    expect(value('FRA', 1950, 'net_migration')).toBe(130_529);
    expect(value('AUS', 2100, 'population_total')).toBe(43_143_685);
    expect(value('FRA', 2100, 'tfr')).toBe(1.646);
    expect(
      rows.find((row) => row.countryCode === 'AUS' && row.year === 2023)
        ?.estimateType,
    ).toBe('estimate');
    expect(
      rows.find((row) => row.countryCode === 'AUS' && row.year === 2024)
        ?.estimateType,
    ).toBe('projection');
  });
});
