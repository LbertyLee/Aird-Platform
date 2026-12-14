/* Live model acceptance probe. Run inside the configured API environment:
 * node -r ts-node/register/transpile-only scripts/probe-adaptive-data.cjs URL QUERY
 * Reads public HTML/XLS(X); calls the configured Qwen model; never writes DB.
 */
require('reflect-metadata');
const { ConfigService } = require('@nestjs/config');
const { DeepSeekChatService } = require('../src/infrastructure/ai/deepseek-chat.service');
const { LlmUsageMeterService } = require('../src/infrastructure/ai/llm-usage-meter.service');
const { AdaptiveDataExtractionService } = require('../src/research/adaptive-data-extraction.service');
const { SiteDataDiscoveryService } = require('../src/research/site-data-discovery.service');
const { DocumentParserService } = require('../src/research/document-parser.service');
async function main() {
  if (!process.env.AI_API_KEY || !process.env.OPENAI_BASE_URL || !process.env.OPENAI_MODEL) {
    console.error('未执行真实模型验收：缺少 AI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL。没有发送请求。');
    process.exitCode = 2; return;
  }
  const [url, ...query] = process.argv.slice(2);
  if (!url || !query.length) throw new Error('用法：probe-adaptive-data.cjs URL QUERY');
  const config = new ConfigService(process.env);
  const adaptive = new AdaptiveDataExtractionService(new DeepSeekChatService(config, new LlmUsageMeterService()));
  const discovery = new SiteDataDiscoveryService(new DocumentParserService({ extract: async () => { throw new Error('PDF outside this probe'); } }), config, adaptive);
  const files = await discovery.discover([{ sourceUrl: url }], query.join(' '), { structuredIntent: true });
  console.log(JSON.stringify(files.map((f) => ({ sourceUrl: f.sourceUrl, records: f.recordCount,
    diagnostic: f.metadata?.adaptiveExtraction, sample: Array.isArray(f.structuredData) ? f.structuredData.slice(0, 3) : [] })), null, 2));
}
main().catch((e) => { console.error(e.message); process.exitCode = 1; });
