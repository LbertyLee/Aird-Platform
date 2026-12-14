import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { DeepSeekChatService } from '../infrastructure/ai/deepseek-chat.service';
import { normalizeUnit } from '../modules/analysis/unit-normalize';
import { readLegacyExcel } from '../modules/dataset/legacy-office';
import type { DataDiscoveryContext } from './data-discovery-intent';
import { cellReference, documentEvidence, documentPlanningPacket, htmlDataDocument,
  workbookDataDocument, type DataDocument } from './adaptive-data-document';

const index = z.number().int().min(1).max(5000);
const seriesSchema = z.object({
  tableId: z.string().max(80), axis: z.enum(['column', 'row']), valueIndex: index,
  start: index, end: index, periodIndex: index.nullable(), periodRef: z.string().max(100).nullish(),
  entityCode: z.string().min(1).max(128), entityRef: z.string().max(100),
  metricCode: z.string().min(1).max(128), metricRef: z.string().max(100), unitRef: z.string().max(100),
  frequency: z.enum(['annual', 'quarterly', 'monthly', 'point_in_time', 'unknown']),
  frequencyRef: z.string().max(100),
});
const planSchema = z.object({ series: z.array(seriesSchema).max(32), linkIds: z.array(z.string()).max(4), reason: z.string().max(1000) });
export type AdaptiveBudget = { calls: number };
export type AdaptiveExtraction = {
  rows: Array<Record<string, unknown>>;
  links: Array<{ url: string; label: string }>;
  diagnostic: { status: string; reason: string; accepted: number; rejected: number; truncated: boolean; attempts: number };
};

/** The model interprets layouts; execution copies source cells with provenance. */
@Injectable()
export class AdaptiveDataExtractionService {
  constructor(private readonly chat: DeepSeekChatService) {}
  get configured(): boolean { return this.chat.isReady(); }

  async fromBuffer(buffer: Buffer, filename: string, mime: string, sourceUrl: string,
    query: string, context: DataDiscoveryContext, deadline: number, budget: AdaptiveBudget, sourceTitle?: string): Promise<AdaptiveExtraction | undefined> {
    if (!this.configured || !budget.calls || Date.now() >= deadline) return undefined;
    let document: DataDocument;
    if (/html/i.test(mime)) document = htmlDataDocument(buffer.toString('utf8'), sourceUrl);
    else if (/\.xlsx?$/i.test(filename) || /spreadsheet|excel/i.test(mime)) {
      const workbook = /\.xls$/i.test(filename) ? readLegacyExcel(buffer) : new ExcelJS.Workbook();
      if (!/\.xls$/i.test(filename)) await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
      document = workbookDataDocument(workbook);
    } else return undefined;
    if (sourceTitle) document.text['source:title'] = sourceTitle.slice(0, 2000);
    return this.analyze(document, query, context, deadline, budget);
  }

  async analyze(document: DataDocument, query: string, context: DataDiscoveryContext,
    deadline: number, budget: AdaptiveBudget): Promise<AdaptiveExtraction> {
    const empty = (status: string, reason: string, attempts = 0): AdaptiveExtraction => ({ rows: [], links: [],
      diagnostic: { status, reason, attempts, accepted: 0, rejected: 0, truncated: document.truncated } });
    if (!this.configured) return empty('unavailable', '未配置可用的大模型，保留原始解析结果');
    const packet = documentPlanningPacket(document, context.periods);
    let feedback: string[] = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (budget.calls <= 0 || Date.now() >= deadline) return empty('budget_exhausted', '模型提取预算已耗尽', attempt - 1);
      budget.calls--;
      try {
        const raw = await this.chat.planDataDocument(packet, query, context, deadline - Date.now(), feedback);
        const parsed = planSchema.safeParse(raw);
        if (!parsed.success) { feedback = ['输出不符合提取方案JSON结构，请修复，不能生成数值或代码']; continue; }
        const { rows, errors } = executeDataPlan(document, parsed.data, context);
        const selected = new Set(parsed.data.linkIds.filter((id) => packet.links.some((link) => link.id === id)));
        const links = document.links.filter((link) => selected.has(link.id)).map(({ url, label }) => ({ url, label }));
        if (errors.length && !rows.length && !links.length && attempt < 2) { feedback = errors.slice(0, 8); continue; }
        return { rows, links, diagnostic: { status: errors.length ? 'partial' : rows.length ? 'extracted' : 'no_observations',
          reason: [parsed.data.reason, ...errors.slice(0, 3)].join('；'), accepted: rows.length,
          rejected: errors.length, attempts: attempt, truncated: packet.truncated } };
      } catch {
        // Do not leak API responses/keys into source metadata or retry timeouts indefinitely.
        return empty('model_failed', '大模型提取请求失败或超时，保留原始来源继续补查', attempt);
      }
    }
    return empty('invalid_plan', feedback.join('；'), 2);
  }
}

export function executeDataPlan(document: DataDocument, plan: z.infer<typeof planSchema>, context: DataDiscoveryContext) {
  const evidence = documentEvidence(document);
  const rows: Array<Record<string, unknown>> = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const visible = JSON.stringify(documentPlanningPacket(document, context.periods));
  for (const series of plan.series) {
    const grid = document.grids.find((item) => item.id === series.tableId);
    const refs = [series.entityRef, series.metricRef, series.unitRef, series.frequencyRef, ...(series.periodIndex == null ? [series.periodRef ?? ''] : [])];
    if (!grid || refs.some((ref) => !evidence.has(ref) || !visible.includes(`"${ref}"`)) || series.start > series.end ||
      (context.metricCodes?.length && !context.metricCodes.some((m) => m.code === series.metricCode)) ||
      (context.entityCodes?.length && !context.entityCodes.some((e) => e.code === series.entityCode))) {
      errors.push(`拒绝无效表格、实体/指标编码或证据引用：${series.tableId}`); continue;
    }
    if (series.frequency === 'annual' && (!/annual|year|年度|年份|每年/i.test(evidence.get(series.frequencyRef)!) ||
        /quarter|month|季度|月度/i.test(evidence.get(series.frequencyRef)!))) {
      errors.push(`拒绝缺少年度频率证据的序列：${series.tableId}`); continue;
    }
    const width = Math.max(0, ...grid.rows.map((row) => row.length));
    if (series.end > (series.axis === 'column' ? grid.rows.length : width) ||
      series.valueIndex > (series.axis === 'column' ? width : grid.rows.length) ||
      (series.periodIndex != null && series.periodIndex > (series.axis === 'column' ? width : grid.rows.length))) {
      errors.push(`拒绝超出原表边界的数据区域：${series.tableId}`); continue;
    }
    for (let i = series.start; i <= series.end && rows.length < 5000; i++) {
      const valueRef = cellReference(grid.id, series.axis === 'column' ? i : series.valueIndex, series.axis === 'column' ? series.valueIndex : i);
      const periodRef = series.periodIndex == null ? series.periodRef! : cellReference(grid.id, series.axis === 'column' ? i : series.periodIndex, series.axis === 'column' ? series.periodIndex : i);
      const raw = evidence.get(valueRef)?.trim() ?? '';
      const period = evidence.get(periodRef)?.trim() ?? '';
      if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?%?$/.test(raw) || !period) continue;
      const key = `${series.metricCode}|${series.entityCode}|${period}|${valueRef}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const unitText = evidence.get(series.unitRef)!;
      const originalUnit = raw.endsWith('%') ? '%' : unitText;
      const unitAmbiguous = /\$/.test(originalUnit) && !/美元|\bUSD\b|U\.?S\.?\s*(?:dollars?|\$)/i.test(originalUnit);
      // Only explicit annual labels enter the annual checker. Subannual and
      // point-in-time data remain visible without silently annualizing them.
      const year = series.frequency === 'annual' && /^\d{4}年?$/.test(period) ? Number(period.replace(/年$/, '')) : period;
      rows.push({ countryCode: series.entityCode, entityCode: series.entityCode, entity: context.entityCodes?.find((e) => e.code === series.entityCode)?.name ?? series.entityCode,
        indicatorCode: series.metricCode, indicator: context.metricCodes?.find((m) => m.code === series.metricCode)?.label ?? evidence.get(series.metricRef),
        year, period, value: Number(raw.replace(/[,%]/g, '')), unit: unitAmbiguous ? `未确认币种(${originalUnit})` : explicitUnit(originalUnit), originalUnit,
        frequency: series.frequency, unitAmbiguous, extractionMethod: 'model_layout',
        citation: { valueRef, periodRef, metricRef: series.metricRef, entityRef: series.entityRef, unitRef: series.unitRef, frequencyRef: series.frequencyRef,
          rawValue: raw, period, metric: evidence.get(series.metricRef), entity: evidence.get(series.entityRef), unit: unitText },
      });
    }
  }
  return { rows, errors };
}

function explicitUnit(text: string): string {
  // Translate explicit currency/scale labels only; never infer currency from a
  // country, the requested target unit or an unqualified dollar sign.
  if (/美元|\bUSD\b|U\.?S\.?\s*(?:dollars?|\$)/i.test(text)) {
    const scale = /trillions?/i.test(text) ? '万亿' : /billions?/i.test(text) ? '十亿'
      : /millions?/i.test(text) ? '百万' : /thousands?/i.test(text) ? '千' : '';
    if (scale) return `${scale}美元`;
    if (/^(?:USD|U\.?S\.?\s*(?:dollars?|\$))$/i.test(text.trim())) return '美元';
  }
  return normalizeUnit(text);
}
