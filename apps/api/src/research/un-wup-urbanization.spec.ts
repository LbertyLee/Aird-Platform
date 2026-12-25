import ExcelJS from 'exceljs';
import { ConfigService } from '@nestjs/config';
import {
  parseUnWupUrbanization,
  scopeUnWupUrbanizationPlan,
  UN_WUP_URBANIZATION_CATEGORIES,
  UN_WUP_URBANIZATION_URL,
} from './un-wup-urbanization';
import { DocumentParserService } from './document-parser.service';
import { SiteDataDiscoveryService } from './site-data-discovery.service';
import { buildResearchQueryPlanLite } from '../modules/search/research-query-plan';
import { evaluateStructuredResearch } from '../modules/search/structured-research-evaluation';
import { AnalysisSessionService } from '../modules/analysis/analysis-session.service';
import {
  checkStructuredCoverage,
  selectScopedRows,
} from './structured-coverage';
import type { SourceEntity } from './research.types';

jest.mock('../infrastructure/milvus/milvus.service', () => ({
  MilvusService: class MockMilvusService {},
}));

const query =
  '从联合国网站查找中国、美国、印度的城市化程度（Degree of Urbanization）数据1950-1951';

async function fixture() {
  const workbook = new ExcelJS.Workbook();
  const info = workbook.addWorksheet('info');
  info.getCell('D10').value =
    'Percentage of Population by Degree of Urbanization (per cent)';
  info.getCell('D12').value = 'POP/DB/WUP/Rev.2025/F02';
  UN_WUP_URBANIZATION_CATEGORIES.forEach((category, index) => {
    const sheet = workbook.addWorksheet(category);
    sheet.addRows([
      ['Location', 'ISO3_Code', '1950', '1951', '1952'],
      ['China', 'CHN', 10 + index, 11 + index, 12 + index],
      ['United States of America', 'USA', 20 + index, 21 + index, 22 + index],
      ['India', 'IND', 30 + index, 31 + index, 32 + index],
      ['France', 'FRA', 40 + index, 41 + index, 42 + index],
    ]);
  });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

it('reads all requested country/year/category cells before invoking adaptive extraction', async () => {
  const buffer = await fixture();
  const adaptive = { configured: true, fromBuffer: jest.fn() };
  const service = new SiteDataDiscoveryService(
    new DocumentParserService({} as never),
    new ConfigService(),
    adaptive as never,
  );
  jest.spyOn(service as never, 'fetchBytes').mockResolvedValue({
    buffer,
    headers: new Headers({
      'content-type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
  } as never);
  const sources = await service.discover(
    [{ sourceUrl: UN_WUP_URBANIZATION_URL }],
    query,
  );
  expect(sources).toHaveLength(1);
  expect(sources[0].recordCount).toBe(24);
  expect(adaptive.fromBuffer).not.toHaveBeenCalled();
  const rows = sources[0].structuredData as Record<string, unknown>[];
  expect(rows[0]).toMatchObject({
    entityCode: 'CHN',
    category: 'Rural',
    year: 1950,
    value: 10,
    citation: { valueRef: "'Rural'!C2", periodRef: "'Rural'!C1" },
  });
  expect(
    rows.some((row) => row.entityCode === 'FRA' || row.year === 1952),
  ).toBe(false);
  const plan = buildResearchQueryPlanLite(query, {
    indicators: ['城镇化率', 'Degree of Urbanization', '城市化程度'],
  });
  expect(plan.requestedMetrics).toEqual(['城市化程度']);
  expect(selectScopedRows(rows, plan)).toHaveLength(24);
  expect(checkStructuredCoverage(sources, plan).complete).toBe(true);
  const results = [
    {
      title: sources[0].title,
      url: UN_WUP_URBANIZATION_URL,
      structuredDownload: sources[0],
    },
  ];
  expect(evaluateStructuredResearch(results, plan, null)?.sufficient).toBe(
    true,
  );
  const missingCategory = {
    ...sources[0],
    structuredData: rows.filter((row) => row.category !== 'Cities'),
  };
  expect(
    evaluateStructuredResearch(
      [{ ...results[0], structuredDownload: missingCategory }],
      plan,
      null,
    )?.sufficient,
  ).not.toBe(true);
});

it('preserves every category and its original cell evidence through saved-plan analysis', async () => {
  const input = await parseUnWupUrbanization(
    await fixture(),
    UN_WUP_URBANIZATION_URL,
    query,
  );
  const source = {
    ...input,
    id: 'wup-source',
    createdAt: new Date().toISOString(),
    excerpt: '',
  } as SourceEntity;
  const chat = {
    summarizeAnalysis: jest.fn().mockResolvedValue(''),
    translateDisplayNames: jest.fn().mockResolvedValue({}),
  };
  const service = new AnalysisSessionService(
    {
      researchRun: {
        findFirst: jest.fn().mockResolvedValue({
          query,
          sourceIds: [source.id],
          filters: {},
          resultJson: {
            plan: {
              countries: ['中国', '美国', '印度'],
              entities: ['中国', '美国', '印度'],
              indicators: ['城镇化率', 'Degree of Urbanization', '城市化程度'],
              timeRanges: ['1950-1951'],
            },
          },
        }),
      },
      analysisSession: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest
          .fn()
          .mockResolvedValue({ id: 'analysis', createdAt: new Date() }),
      },
      indicator: {
        findMany: jest.fn(async ({ where }) =>
          where.code || where.OR
            ? []
            : [
                {
                  id: 'urbanization',
                  code: 'urbanization_rate',
                  name: '城镇化率',
                  unit: '%',
                  definition: '按各国定义的城镇人口占比',
                  aliases: [{ alias: '城市化程度' }],
                },
              ],
        ),
      },
    } as never,
    { getSourcesByIds: jest.fn().mockResolvedValue([source]) } as never,
    {
      resolveAccessibleKnowledgeIds: jest.fn().mockResolvedValue(new Set()),
    } as never,
    chat as never,
    {
      ensureFullText: jest.fn(async (sources: SourceEntity[]) => sources),
    } as never,
    {
      hydrateSources: jest.fn(async (sources: SourceEntity[]) => sources),
    } as never,
  );
  const result = await service.create('user', {
    runId: 'run',
    query,
    sourceIds: [source.id],
  });
  expect(result.observations).toHaveLength(24);
  expect(new Set(result.observations.map((row) => row.category)).size).toBe(4);
  expect(
    new Set(result.observations.map((row) => row.indicatorName)).size,
  ).toBe(4);
  expect(
    result.observations.every(
      (row) => row.unit === '%' && row.citation?.evidence,
    ),
  ).toBe(true);
  expect(result.summary.every((row) => !row.conflict)).toBe(true);
  expect(result.status).toBe('ready');
  expect(result.llmSummary).toContain('Cities and Towns 是合计类别');
  expect(chat.summarizeAnalysis).not.toHaveBeenCalled();
  expect(chat.translateDisplayNames).not.toHaveBeenCalled();
  expect(
    result.warnings.some((warning) => warning.includes('尚无可用观测')),
  ).toBe(false);
});

it('keeps unrelated indicators and national-definition requests in their own scope', async () => {
  const plan = buildResearchQueryPlanLite(query, { indicators: ['人口总量'] });
  expect(scopeUnWupUrbanizationPlan(plan).requestedMetrics).toEqual([
    '人口总量',
  ]);
  expect(
    await parseUnWupUrbanization(
      await fixture(),
      'https://example.org/file.xlsx',
      query,
    ),
  ).toBeUndefined();
  const nationalQuery = '联合国按各国定义的城市化程度数据1950-2020';
  expect(
    await parseUnWupUrbanization(
      await fixture(),
      UN_WUP_URBANIZATION_URL,
      nationalQuery,
    ),
  ).toBeUndefined();
});
