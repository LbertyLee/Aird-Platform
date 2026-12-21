import { ConfigService } from '@nestjs/config';
import { DeepSeekChatService } from './deepseek-chat.service';
import type { SemanticCatalog } from '../../modules/semantic/semantic.types';

function createService(content: string) {
  const create = jest.fn().mockResolvedValue({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  const service = new DeepSeekChatService(
    new ConfigService({
      AI_API_KEY: 'test-key',
      OPENAI_BASE_URL: 'https://example.com/v1',
      OPENAI_MODEL: 'test-model',
    }),
    { record: jest.fn() } as never,
  );
  Object.defineProperty(service, 'client', {
    value: { chat: { completions: { create } } },
  });
  return { service, create };
}

const catalog: SemanticCatalog = {
  metrics: [],
  entities: [],
  concepts: [],
  dimensions: [],
  datasets: [
    {
      code: 'dataset_alpha',
      name: '运行时数据集',
      required: ['metrics', 'entities', 'time'],
      metrics: [{ code: 'measure_alpha', name: '指标甲', unit: '单位甲' }],
    },
  ],
};

describe('DeepSeekChatService prompt contracts', () => {
  it('uses runtime catalogs for dataset and metric semantics without domain-specific rules', async () => {
    const { service, create } = createService(
      JSON.stringify({
        intent: 'metric_query',
        confidence: 0.9,
        metricCodes: [],
        entityCodes: [],
        conceptCodes: [],
        dimensionCodes: [],
        time: { type: 'YEAR', value: 2025 },
        discovery: {
          dataset: 'dataset_alpha',
          metrics: ['用户自然语言指标'],
          metricMappings: [{ code: 'measure_alpha', name: '指标甲' }],
          entities: ['实体甲'],
          dimensions: [],
          dataNeeds: [],
          websites: [],
        },
      }),
    );

    const result = await service.parseSemanticQuery('查询指标甲', catalog);
    const messages = create.mock.calls[0][0].messages as Array<{
      role: string;
      content: string;
    }>;
    const systemPrompt = messages.find(
      (message) => message.role === 'system',
    )!.content;

    expect(systemPrompt).toContain('metricMappings');
    expect(systemPrompt).toContain('每个不同指标概念恰好一项');
    expect(systemPrompt).toContain('不能被当成多个不同指标');
    expect(systemPrompt).toContain('metrics 目录');
    expect(systemPrompt).not.toMatch(
      /WPP|population_total|人口总量|GDP|国家统计局/,
    );
    expect(
      messages.find((message) => message.role === 'user')!.content,
    ).toContain('dataset_alpha');
    expect(result?.discovery?.dataset).toBe('dataset_alpha');
    expect(result?.discovery?.metricMappings).toEqual([
      { code: 'measure_alpha', name: '指标甲' },
    ]);
  });

  it('drops dataset codes that are absent from the runtime catalog', async () => {
    const { service } = createService(
      JSON.stringify({
        intent: 'metric_query',
        confidence: 0.8,
        metricCodes: [],
        entityCodes: [],
        conceptCodes: [],
        dimensionCodes: [],
        time: { type: 'UNKNOWN' },
        discovery: { dataset: 'invented_dataset' },
      }),
    );

    const result = await service.parseSemanticQuery('查询数据', catalog);
    expect(result?.discovery?.dataset).toBeUndefined();
  });

  it('keeps the repair instruction generic and asks for normalized mappings', async () => {
    const { service, create } = createService('{"intent":"general"}');
    await service.parseSemanticQuery('查询某个指标', catalog, {
      repairMissing: ['指标映射', '年份'],
    });

    const messages = create.mock.calls[0][0].messages as Array<{
      role: string;
      content: string;
    }>;
    const systemPrompt = messages.find(
      (message) => message.role === 'system',
    )!.content;
    expect(systemPrompt).toContain('重新完整解析原问题');
    expect(systemPrompt).toContain('metricMappings');
    expect(systemPrompt).not.toMatch(/WPP|population_total|GDP|国家统计局/);
  });

  it('builds extraction instructions from metric definitions instead of fixed domain examples', async () => {
    const { service } = createService('{"items":[]}');
    const result = await service.extractIndicators(
      {
        title: '示例资料',
        origin: 'test',
        content: '示例资料中没有可抽取的观测值。',
      },
      [
        {
          id: 'metric-id',
          code: 'measure_alpha',
          name: '指标甲',
          unit: '单位甲',
          definition: '运行时提供的指标定义',
        },
      ],
      { query: '查询指标甲' },
    );

    expect(result.trace.systemPrompt).toContain('指标目录定义');
    expect(result.trace.systemPrompt).not.toMatch(
      /WPP|population_total|人口总量|GDP|国家统计局/,
    );
    expect(result.trace.userPrompt).toContain('measure_alpha');
  });

  it('keeps document planning tied to supplied document fields and evidence refs', async () => {
    const { service, create } = createService(
      '{"series":[],"linkIds":[],"reason":"无可识别序列"}',
    );
    await service.planDataDocument(
      { tables: [], rowCount: 0, columnCount: 0 },
      '分析用户指定的指标',
      { metricCodes: ['measure_alpha'] },
      1000,
    );

    const messages = create.mock.calls[0][0].messages as Array<{
      role: string;
      content: string;
    }>;
    const systemPrompt = messages.find(
      (message) => message.role === 'system',
    )!.content;
    expect(systemPrompt).toContain('原文ref');
    expect(systemPrompt).toContain('metricRefs');
    expect(systemPrompt).toContain('末级表头必须与 valueIndex');
    expect(systemPrompt).toContain('不输出代码');
    expect(systemPrompt).not.toMatch(/WPP|population_total|GDP|国家统计局/);
  });

  it('keeps source planning driven by the request and available source catalog', async () => {
    const { service, create } = createService(
      '{"intentSummary":"查询用户要求的数据","dataNeeds":[],"sources":[],"allowDiscovery":true,"translations":[],"discoveryQueries":{"zh":"查询","en":"query"}}',
    );
    await service.planResearchSources(
      '查询某项数据',
      {} as never,
      [],
      [],
      undefined,
      {
        indicators: ['GDP'],
        countries: ['中国'],
        timeRanges: ['2020-2024'],
      } as never,
    );

    const messages = create.mock.calls[0][0].messages as Array<{
      role: string;
      content: string;
    }>;
    const systemPrompt = messages.find(
      (message) => message.role === 'system',
    )!.content;
    expect(systemPrompt).toContain('根据数据需求优先选择');
    expect(systemPrompt).toContain('专题目录、数据目录或下载入口URL');
    expect(systemPrompt).toContain('不要编造页面路径、文件名');
    expect(systemPrompt).toContain('用户明确指定来源时');
    const userPrompt = messages.find(
      (message) => message.role === 'user',
    )!.content;
    expect(userPrompt).toContain('GDP');
    expect(userPrompt).toContain('2020-2024');
    expect(systemPrompt).not.toMatch(/WPP|population_total|GDP|国家统计局/);
  });

  it('keeps field-mapping review based on definitions and measurement semantics', async () => {
    const { service, create } = createService(
      '{"decisions":[{"id":"candidate-1","accept":true,"reason":"定义一致"}]}',
    );
    await service.verifyFieldMappingCandidates([
      {
        id: 'candidate-1',
        indicatorCode: 'measure_alpha',
        indicatorName: '指标甲',
        indicatorAliases: [],
        fieldName: '字段甲',
        dataType: 'number',
        ruleScore: 0.9,
        matchTerm: '指标甲',
      },
    ]);

    const messages = create.mock.calls[0][0].messages as Array<{
      role: string;
      content: string;
    }>;
    const systemPrompt = messages.find(
      (message) => message.role === 'system',
    )!.content;
    expect(systemPrompt).toContain('测量对象、定义和统计口径');
    expect(systemPrompt).not.toMatch(/WPP|population_total|GDP|国家统计局/);
  });

  it('keeps answer synthesis neutral about source types and follows user source constraints', async () => {
    const { service, create } = createService('基于证据的回答 [E1]');
    await service.answerFromEvidence(
      '查询某项数据',
      ['[E1] 来源证据'],
      '无结果',
    );

    const messages = create.mock.calls[0][0].messages as Array<{
      role: string;
      content: string;
    }>;
    const systemPrompt = messages.find(
      (message) => message.role === 'system',
    )!.content;
    expect(systemPrompt).toContain(
      '按来源与问题的相关性、权威性和方法适配度评估',
    );
    expect(systemPrompt).not.toMatch(/WPP|population_total|GDP|国家统计局/);
  });
});
