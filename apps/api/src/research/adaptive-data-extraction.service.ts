import { parse as parseCsv } from 'csv-parse/sync';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { DeepSeekChatService } from '../infrastructure/ai/deepseek-chat.service';
import { normalizeUnit } from '../modules/analysis/unit-normalize';
import { readLegacyExcel } from '../modules/dataset/legacy-office';
import type { DataDiscoveryContext } from './data-discovery-intent';
import { countryCode } from '../common/utils/query-countries';
import {
  cellReference,
  documentEvidence,
  documentPlanningPacket,
  htmlDataDocument,
  workbookDataDocument,
  jsonDataDocument,
  type DataDocument,
} from './adaptive-data-document';

const apiRequestPlanSchema = z.object({
  endpointLinkId: z.string().max(100),
  method: z.literal('GET'),
  methodEvidenceRef: z.string().max(100),
  params: z
    .array(
      z.object({
        name: z.string().min(1).max(100),
        value: z.string().max(500),
        evidenceRef: z.string().max(100),
      }),
    )
    .max(30),
  responseFormat: z.enum(['json', 'csv', 'unknown']),
  responseFormatEvidenceRef: z.string().max(100),
  pagination: z
    .object({
      parameter: z.string().min(1).max(100),
      evidenceRef: z.string().max(100),
      start: z.number().int().min(0).max(1_000_000),
      step: z.number().int().min(1).max(100_000),
      maxPages: z.number().int().min(1).max(5),
    })
    .nullable(),
  reason: z.string().max(1000),
  reasonEvidenceRef: z.string().max(100),
});

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const index = z.number().int().min(1).max(5000);
const seriesSchema = z.object({
  tableId: z.string().max(80),
  axis: z.enum(['column', 'row', 'wide']),
  valueIndex: index,
  start: index,
  end: index,
  periodIndex: index.nullable(),
  periodRef: z.string().max(100).nullish(),
  entityCode: z.string().min(1).max(128),
  entityRef: z.string().max(100),
  metricCode: z.string().min(1).max(128),
  metricRef: z.string().max(100),
  unitRef: z.string().max(100),
  frequency: z.enum([
    'annual',
    'quarterly',
    'monthly',
    'point_in_time',
    'unknown',
  ]),
  frequencyRef: z.string().max(100),
  entityIndex: index.optional(),
  metricIndex: index.optional(),
  unitIndex: index.optional(),
  annualSelection: z.enum(['none', 'year_end_stock']).default('none'),
  categoryRef: z.string().max(100).nullish(),
  measureTypeRef: z.string().max(100).optional(),
});
const inspectionSchema = z.object({
  tableId: z.string().max(80),
  startRow: index,
  endRow: index,
  startColumn: index,
  endColumn: index,
});
const planSchema = z.object({
  series: z.array(seriesSchema).max(32),
  linkIds: z.array(z.string()).max(4),
  reason: z.string().max(1000),
  inspect: z.array(inspectionSchema).max(3).optional(),
});
export type AdaptiveBudget = { calls: number };

const MAX_PLAN_ATTEMPTS = 3;
const MAX_INSPECTION_ROWS = 30;
const MAX_INSPECTION_COLUMNS = 20;
const MAX_INSPECTION_CELLS = 600;
const MAX_INSPECTION_CHARS = 12_000;
export type AdaptiveExtraction = {
  rows: Array<Record<string, unknown>>;
  links: Array<{ url: string; label: string }>;
  diagnostic: {
    status: string;
    reason: string;
    accepted: number;
    rejected: number;
    truncated: boolean;
    attempts: number;
  };
};

/** The model interprets layouts; execution copies source cells with provenance. */
@Injectable()
export class AdaptiveDataExtractionService {
  constructor(private readonly chat: DeepSeekChatService) {}
  get configured(): boolean {
    return this.chat.isReady();
  }

  /** Plans one bounded GET request from observed page links and cited documentation. */
  async planApiRequest(
    html: string,
    sourceUrl: string,
    query: string,
    context: DataDiscoveryContext,
    deadline: number,
    budget: AdaptiveBudget,
  ): Promise<
    | {
        url: string;
        responseFormat: 'json' | 'csv' | 'unknown';
        pagination: z.infer<typeof apiRequestPlanSchema>['pagination'];
      }
    | undefined
  > {
    if (!this.configured || budget.calls <= 0 || Date.now() >= deadline)
      return undefined;
    const document = htmlDataDocument(html, sourceUrl);
    document.links = document.links.filter((link) => {
      try {
        const url = new URL(link.url);
        return ![...url.searchParams.keys()].some((name) =>
          /token|key|secret|password|authorization|credential|signature|session|(^|[_-])(?:sig|auth)($|[_-])/i.test(
            name,
          ),
        );
      } catch {
        return false;
      }
    });
    if (!document.links.length) return undefined;
    const packet = documentPlanningPacket(
      document,
      context.periods,
      context.entityCodes?.flatMap(({ code, name }) => [code, name]) ?? [],
    );
    const evidence = new Map<string, string>(Object.entries(packet.text));
    for (const grid of packet.grids) {
      for (const sample of grid.samples)
        for (const cell of sample.cells) evidence.set(cell.ref, cell.text);
      for (const row of grid.rowLabels)
        for (const cell of row.labels) evidence.set(cell.ref, cell.text);
    }
    for (const link of packet.links)
      evidence.set(link.id, `${link.label} ${link.url}`);
    budget.calls--;
    try {
      const raw = await this.chat.planDataApiRequest(
        packet,
        query,
        context,
        deadline - Date.now(),
      );
      const parsed = apiRequestPlanSchema.safeParse(raw);
      if (!parsed.success || !parsed.data.endpointLinkId) return undefined;
      const selected = document.links.find(
        (link) => link.id === parsed.data.endpointLinkId,
      );
      if (!selected || !packet.links.some((link) => link.id === selected.id))
        return undefined;
      const methodEvidence = evidence.get(parsed.data.methodEvidenceRef);
      const formatEvidence = evidence.get(
        parsed.data.responseFormatEvidenceRef,
      );
      const reasonEvidence = evidence.get(parsed.data.reasonEvidenceRef);
      if (
        !methodEvidence ||
        !/(?:^|[^a-z])get(?:$|[^a-z])/i.test(methodEvidence) ||
        !formatEvidence ||
        (parsed.data.responseFormat === 'json' &&
          !/json/i.test(formatEvidence)) ||
        (parsed.data.responseFormat === 'csv' &&
          !/csv/i.test(formatEvidence)) ||
        !reasonEvidence?.trim()
      )
        return undefined;
      const base = new URL(sourceUrl);
      const endpoint = new URL(selected.url);
      if (
        endpoint.protocol !== 'https:' ||
        endpoint.origin !== base.origin ||
        endpoint.username ||
        endpoint.password ||
        [...endpoint.searchParams.keys()].some((name) =>
          /token|key|secret|password|authorization|credential|signature|session|(^|[_-])(?:sig|auth)($|[_-])/i.test(
            name,
          ),
        )
      )
        return undefined;
      const allowedValues = new Set([
        ...(query.normalize('NFKC').match(/[\p{L}\p{N}_.-]+/gu) ?? []),
        ...(context.periods ?? []),
        ...(context.entityCodes ?? []).flatMap(({ code, name }) => [
          code,
          name,
        ]),
        ...(context.metricCodes ?? []).flatMap(({ code, label }) => [
          code,
          label,
        ]),
      ]);
      for (const parameter of parsed.data.params) {
        const cited = evidence.get(parameter.evidenceRef);
        if (
          !cited ||
          !new RegExp(
            `(?:^|[^\\w])${escapeRegExp(parameter.name)}(?:$|[^\\w])`,
            'i',
          ).test(cited) ||
          !/^[a-z][a-z0-9_.-]*$/i.test(parameter.name) ||
          /token|key|secret|password|authorization|credential|signature|session|(^|[_-])(?:sig|auth)($|[_-])/i.test(
            parameter.name,
          ) ||
          !parameter.value.trim() ||
          (!new RegExp(
            `(?:^|[^\\w])${escapeRegExp(parameter.value)}(?:$|[^\\w])`,
          ).test(cited) &&
            !allowedValues.has(parameter.value))
        )
          return undefined;
        endpoint.searchParams.set(parameter.name, parameter.value);
      }
      if (parsed.data.pagination) {
        const cited = evidence.get(parsed.data.pagination.evidenceRef);
        if (
          !cited ||
          parsed.data.responseFormat !== 'json' ||
          !new RegExp(
            `(?:^|[^\\w])${escapeRegExp(parsed.data.pagination.parameter)}(?:$|[^\\w])`,
            'i',
          ).test(cited) ||
          ![parsed.data.pagination.start, parsed.data.pagination.step].every(
            (value) =>
              new RegExp(`(?:^|[^\\d])${value}(?:$|[^\\d])`).test(cited),
          ) ||
          !/^[a-z][a-z0-9_.-]*$/i.test(parsed.data.pagination.parameter) ||
          /token|key|secret|password|authorization|credential|signature|session|(^|[_-])(?:sig|auth)($|[_-])/i.test(
            parsed.data.pagination.parameter,
          )
        )
          return undefined;
        const initial = endpoint.searchParams.get(
          parsed.data.pagination.parameter,
        );
        if (
          initial !== null &&
          initial !== String(parsed.data.pagination.start)
        )
          return undefined;
        endpoint.searchParams.set(
          parsed.data.pagination.parameter,
          String(parsed.data.pagination.start),
        );
      }
      endpoint.hash = '';
      return {
        url: endpoint.toString(),
        responseFormat: parsed.data.responseFormat,
        pagination: parsed.data.pagination,
      };
    } catch {
      return undefined;
    }
  }

  async fromBuffer(
    buffer: Buffer,
    filename: string,
    mime: string,
    sourceUrl: string,
    query: string,
    context: DataDiscoveryContext,
    deadline: number,
    budget: AdaptiveBudget,
    sourceTitle?: string,
  ): Promise<AdaptiveExtraction | undefined> {
    if (!this.configured || !budget.calls || Date.now() >= deadline)
      return undefined;
    let document: DataDocument;
    if (/json/i.test(mime) || /\.json$/i.test(filename))
      document = jsonDataDocument(JSON.parse(buffer.toString('utf8')));
    else if (/html/i.test(mime))
      document = htmlDataDocument(buffer.toString('utf8'), sourceUrl);
    else if (/\.csv$/i.test(filename) || /text\/csv/i.test(mime)) {
      let cells = 0;
      const rows: string[][] = parseCsv(buffer, {
        bom: true,
        relax_column_count: true,
        to: 5001,
        max_record_size: 256_000,
        on_record: (row: string[]) => {
          cells += row.length;
          if (cells > 100_000 || row.length > 200)
            throw new Error('CSV layout budget exceeded');
          return row;
        },
      });
      document = {
        grids: [{ id: 'csv:0', rows: rows.slice(0, 5000) }],
        text: {},
        links: [],
        truncated: rows.length > 5000,
      };
    } else if (/\.xlsx?$/i.test(filename) || /spreadsheet|excel/i.test(mime)) {
      const workbook = /\.xls$/i.test(filename)
        ? readLegacyExcel(buffer)
        : new ExcelJS.Workbook();
      if (!/\.xls$/i.test(filename))
        await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
      document = workbookDataDocument(workbook);
    } else return undefined;
    document.text['source:filename'] = filename.slice(0, 500);
    if (sourceTitle) document.text['source:title'] = sourceTitle.slice(0, 2000);
    return this.analyze(document, query, context, deadline, budget);
  }

  async analyze(
    document: DataDocument,
    query: string,
    context: DataDiscoveryContext,
    deadline: number,
    budget: AdaptiveBudget,
  ): Promise<AdaptiveExtraction> {
    const empty = (
      status: string,
      reason: string,
      attempts = 0,
    ): AdaptiveExtraction => ({
      rows: [],
      links: [],
      diagnostic: {
        status,
        reason,
        attempts,
        accepted: 0,
        rejected: 0,
        truncated: document.truncated,
      },
    });
    if (!this.configured)
      return empty('unavailable', '未配置可用的大模型，保留原始解析结果');
    const basePacket = documentPlanningPacket(
      document,
      context.periods,
      context.entityCodes?.flatMap(({ code, name }) => [code, name]) ?? [],
    );
    const visibleRefs = packetEvidenceRefs(basePacket);
    const inspected = new Map<string, string>();
    const requestedInspections = new Set<string>();
    let packet: typeof basePacket & {
      inspectedEvidence?: Record<string, string>;
    } = basePacket;
    let feedback: string[] = [];
    let inspectionChars = 0;
    for (let attempt = 1; attempt <= MAX_PLAN_ATTEMPTS; attempt++) {
      if (budget.calls <= 0 || Date.now() >= deadline)
        return empty('budget_exhausted', '模型提取预算已耗尽', attempt - 1);
      budget.calls--;
      try {
        const raw = await this.chat.planDataDocument(
          packet,
          query,
          context,
          deadline - Date.now(),
          feedback,
        );
        const parsed = planSchema.safeParse(raw);
        if (!parsed.success) {
          feedback = [
            '输出不符合提取方案JSON结构，请根据以下字段错误修复，不能生成数值或代码',
            ...parsed.error.issues
              .slice(0, 12)
              .map((issue) => `${issue.path.join('.')}: ${issue.message}`),
          ];
          if (budget.calls <= 0 || Date.now() >= deadline)
            return empty('invalid_plan', feedback.join('；'), attempt);
          continue;
        }
        if (parsed.data.inspect?.length) {
          const result = inspectDocument(
            document,
            parsed.data.inspect,
            requestedInspections,
            inspectionChars,
            visibleRefs,
          );
          feedback = result.errors;
          if (result.evidence.size) {
            for (const [ref, text] of result.evidence) {
              inspected.set(ref, text);
              visibleRefs.add(ref);
            }
            inspectionChars = result.chars;
            packet = {
              ...basePacket,
              inspectedEvidence: Object.fromEntries(inspected),
            };
          }
          // An inspection response is a request for evidence, not a final plan.
          // Newly revealed references can only be used after the model sees them.
          if (attempt < MAX_PLAN_ATTEMPTS) continue;
          return empty('invalid_plan', '证据查看后已无剩余提取轮次', attempt);
        }
        const { rows, errors } = executeDataPlan(
          document,
          parsed.data,
          context,
          visibleRefs,
        );
        const selected = new Set(
          parsed.data.linkIds.filter((id) =>
            packetLinks(packet).some((link) => link.id === id),
          ),
        );
        const links = document.links
          .filter((link) => selected.has(link.id))
          .map(({ url, label }) => ({ url, label }));
        if (
          errors.length &&
          !rows.length &&
          !links.length &&
          attempt < MAX_PLAN_ATTEMPTS &&
          budget.calls > 0 &&
          Date.now() < deadline
        ) {
          feedback = errors.slice(0, 8);
          continue;
        }
        return {
          rows,
          links,
          diagnostic: {
            status: errors.length
              ? 'partial'
              : rows.length
                ? 'extracted'
                : 'no_observations',
            reason: [parsed.data.reason, ...errors.slice(0, 3)].join('；'),
            accepted: rows.length,
            rejected: errors.length,
            attempts: attempt,
            truncated: packet.truncated,
          },
        };
      } catch {
        // Do not leak API responses/keys into source metadata or retry timeouts indefinitely.
        return empty(
          'model_failed',
          '大模型提取请求失败或超时，保留原始来源继续补查',
          attempt,
        );
      }
    }
    return empty('invalid_plan', feedback.join('；'), MAX_PLAN_ATTEMPTS);
  }
}

function packetEvidenceRefs(
  packet: ReturnType<typeof documentPlanningPacket>,
): Set<string> {
  const refs = new Set(Object.keys(packet.text));
  for (const grid of packet.grids) {
    for (const sample of grid.samples)
      for (const cell of sample.cells) refs.add(cell.ref);
    for (const row of grid.rowLabels)
      for (const label of row.labels) refs.add(label.ref);
  }
  return refs;
}

function packetLinks(packet: unknown): Array<{ id: string }> {
  const links = (packet as { links?: unknown }).links;
  return Array.isArray(links)
    ? links.filter(
        (link): link is { id: string } =>
          !!link && typeof link === 'object' && typeof link.id === 'string',
      )
    : [];
}

function inspectDocument(
  document: DataDocument,
  requests: Array<z.infer<typeof inspectionSchema>>,
  requested: Set<string>,
  initialChars: number,
  visibleRefs: ReadonlySet<string>,
) {
  const evidence = new Map<string, string>();
  const errors: string[] = [];
  let chars = initialChars;
  let cells = 0;
  for (const request of requests) {
    const key = [
      request.tableId,
      request.startRow,
      request.endRow,
      request.startColumn,
      request.endColumn,
    ].join(':');
    if (requested.has(key)) {
      errors.push(`拒绝重复证据查看请求：${request.tableId}`);
      continue;
    }
    requested.add(key);
    const grid = document.grids.find((item) => item.id === request.tableId);
    const height = request.endRow - request.startRow + 1;
    const width = request.endColumn - request.startColumn + 1;
    if (
      !grid ||
      request.startRow > request.endRow ||
      request.startColumn > request.endColumn ||
      height > MAX_INSPECTION_ROWS ||
      width > MAX_INSPECTION_COLUMNS ||
      height * width > MAX_INSPECTION_CELLS ||
      request.endRow > grid.rows.length ||
      request.endColumn > Math.max(0, ...grid.rows.map((row) => row.length))
    ) {
      errors.push(`拒绝超出原表边界或预算的证据查看请求：${request.tableId}`);
      continue;
    }
    const previousSize = evidence.size;
    for (let row = request.startRow; row <= request.endRow; row++) {
      for (
        let column = request.startColumn;
        column <= request.endColumn;
        column++
      ) {
        if (++cells > MAX_INSPECTION_CELLS) {
          errors.push('拒绝超过证据查看单元格预算的请求');
          return { evidence, errors, chars };
        }
        const text =
          grid.rows[row - 1]?.[column - 1]?.trim().slice(0, 500) ?? '';
        const ref = cellReference(grid.id, row, column);
        if (!text || evidence.has(ref) || visibleRefs.has(ref)) continue;
        const cost = text.length + ref.length + 8;
        if (chars + cost > MAX_INSPECTION_CHARS) {
          errors.push('拒绝超过证据查看字符预算的请求');
          return { evidence, errors, chars };
        }
        evidence.set(ref, text);
        chars += cost;
      }
    }
    if (evidence.size === previousSize)
      errors.push(`证据查看未提供新的非空单元格：${request.tableId}`);
  }
  return { evidence, errors, chars };
}

export function executeDataPlan(
  document: DataDocument,
  plan: z.infer<typeof planSchema>,
  context: DataDiscoveryContext,
  visibleRefs?: ReadonlySet<string>,
) {
  const evidence = documentEvidence(document);
  const rows: Array<Record<string, unknown>> = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const visible =
    visibleRefs ??
    packetEvidenceRefs(
      documentPlanningPacket(
        document,
        context.periods,
        context.entityCodes?.flatMap(({ code, name }) => [code, name]) ?? [],
      ),
    );
  for (const series of plan.series) {
    const grid = document.grids.find((item) => item.id === series.tableId);
    const refs = [
      ...(series.categoryRef ? [series.categoryRef] : []),
      series.entityRef,
      series.metricRef,
      series.unitRef,
      series.frequencyRef,
      ...(series.annualSelection === 'year_end_stock'
        ? [series.measureTypeRef ?? '']
        : []),
      ...(series.periodIndex == null ? [series.periodRef ?? ''] : []),
    ];
    if (
      !grid ||
      refs.some((ref) => !evidence.has(ref) || !visible.has(ref)) ||
      series.start > series.end ||
      (series.axis === 'wide' && series.periodIndex == null) ||
      (context.metricCodes?.length &&
        !context.metricCodes.some((m) => m.code === series.metricCode)) ||
      (context.entityCodes?.length &&
        !context.entityCodes.some((e) => e.code === series.entityCode))
    ) {
      errors.push(`拒绝无效表格、实体/指标编码或证据引用：${series.tableId}`);
      continue;
    }
    if (
      series.frequency === 'annual' &&
      (!annualFrequencyEvidence(
        grid,
        series.frequencyRef,
        evidence.get(series.frequencyRef)!,
      ) ||
        /quarter|month|季度|月度/i.test(evidence.get(series.frequencyRef)!))
    ) {
      errors.push(`拒绝缺少年度频率证据的序列：${series.tableId}`);
      continue;
    }
    if (
      series.annualSelection === 'year_end_stock' &&
      (!context.allowYearEndStock ||
        !/存量|余额|期末|年末|\bstocks?\b|\bposition\b|\boutstanding\b/i.test(
          evidence.get(series.measureTypeRef!)!,
        ) ||
        /增速|增长率|\bgrowth\b|\bratio\b|\bflows?\b|流量|比率|占比/i.test(
          evidence.get(series.measureTypeRef!)!,
        ))
    ) {
      errors.push(`拒绝缺少明确存量证据或未允许的年末选取：${series.tableId}`);
      continue;
    }
    const width = Math.max(0, ...grid.rows.map((row) => row.length));
    const wide = series.axis === 'wide';
    const rowLimit = series.axis === 'column' ? grid.rows.length : width;
    const columnLimit = series.axis === 'column' ? width : grid.rows.length;
    if (
      series.end > (wide ? width : rowLimit) ||
      series.valueIndex > (wide ? grid.rows.length : columnLimit) ||
      (series.periodIndex != null &&
        series.periodIndex > (wide ? grid.rows.length : columnLimit)) ||
      [series.entityIndex, series.metricIndex, series.unitIndex].some(
        (field) => field != null && field > (wide ? width : columnLimit),
      )
    ) {
      errors.push(`拒绝超出原表边界的数据区域：${series.tableId}`);
      continue;
    }
    for (let i = series.start; i <= series.end && rows.length < 5000; i++) {
      const valueRef = cellReference(
        grid.id,
        wide
          ? series.valueIndex
          : series.axis === 'column'
            ? i
            : series.valueIndex,
        wide ? i : series.axis === 'column' ? series.valueIndex : i,
      );
      const periodRef = wide
        ? cellReference(grid.id, series.periodIndex!, i)
        : series.periodIndex == null
          ? series.periodRef!
          : cellReference(
              grid.id,
              series.axis === 'column' ? i : series.periodIndex,
              series.axis === 'column' ? series.periodIndex : i,
            );
      const raw = evidence.get(valueRef)?.trim() ?? '';
      const period = evidence.get(periodRef)?.trim() ?? '';
      const fieldRef = (field: number) =>
        cellReference(
          grid.id,
          wide ? series.valueIndex : series.axis === 'column' ? i : field,
          wide ? field : series.axis === 'column' ? field : i,
        );
      const entityRef = series.entityIndex
        ? fieldRef(series.entityIndex)
        : series.entityRef;
      let entityCodeRef: string | undefined;
      if (series.entityIndex) {
        const rawEntity = evidence.get(entityRef)?.trim() ?? '';
        const allowed = context.entityCodes?.find(
          (e) => e.code === series.entityCode,
        );
        if (
          rawEntity !== series.entityCode &&
          rawEntity !== allowed?.name &&
          countryCode(rawEntity) !== series.entityCode
        ) {
          // A name may use an unfamiliar official spelling. For wide tables,
          // corroborate it with an explicitly labelled ISO3 cell on the same row.
          const codeColumn = wide
            ? grid.rows[series.periodIndex! - 1].findIndex((header) =>
                /^ISO[\s_-]*3(?:[\s_-]*Code)?$/i.test(header.trim()),
              )
            : -1;
          const codeRef =
            codeColumn >= 0 ? fieldRef(codeColumn + 1) : undefined;
          if (
            wide &&
            !countryCode(rawEntity) &&
            codeRef &&
            evidence.get(codeRef)?.trim() === series.entityCode
          ) {
            entityCodeRef = codeRef;
          } else {
            continue;
          }
        }
      }
      const metricRef = series.metricIndex
        ? fieldRef(series.metricIndex)
        : series.metricRef;
      if (
        series.metricIndex &&
        evidence.get(metricRef) !== evidence.get(series.metricRef)
      )
        continue;
      if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?%?$/.test(raw) || !period)
        continue;
      const key = `${series.metricCode}|${series.entityCode}|${period}|${valueRef}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const unitRef = series.unitIndex
        ? fieldRef(series.unitIndex)
        : series.unitRef;
      const unitText = evidence.get(unitRef) ?? '';
      if (!unitText) continue;
      const originalUnit = raw.endsWith('%') ? '%' : unitText;
      const unitAmbiguous =
        /\$/.test(originalUnit) &&
        !/美元|\bUSD\b|U\.?S\.?\s*(?:dollars?|\$)/i.test(originalUnit);
      // Only explicit annual labels enter the annual checker. Subannual and
      // point-in-time data remain visible without silently annualizing them.
      const yearEnd =
        series.annualSelection === 'year_end_stock'
          ? yearEndPeriod(period)
          : undefined;
      if (series.annualSelection === 'year_end_stock' && yearEnd == null)
        continue;
      const year =
        yearEnd ??
        (series.frequency === 'annual' && /^\d{4}年?$/.test(period)
          ? Number(period.replace(/年$/, ''))
          : period);
      rows.push({
        countryCode: series.entityCode,
        entityCode: series.entityCode,
        entity:
          context.entityCodes?.find((e) => e.code === series.entityCode)
            ?.name ?? series.entityCode,
        ...(series.categoryRef
          ? { category: evidence.get(series.categoryRef) }
          : {}),
        indicatorCode: series.metricCode,
        indicator:
          context.metricCodes?.find((m) => m.code === series.metricCode)
            ?.label ?? evidence.get(series.metricRef),
        year,
        period,
        value: Number(raw.replace(/[,%]/g, '')),
        unit: unitAmbiguous
          ? `未确认币种(${originalUnit})`
          : explicitUnit(originalUnit),
        originalUnit,
        frequency: series.frequency,
        unitAmbiguous,
        extractionMethod: 'model_layout',
        ...(yearEnd != null
          ? { periodSelection: 'year_end_stock', sourcePeriod: period }
          : {}),
        citation: {
          valueRef,
          periodRef,
          metricRef,
          entityRef,
          ...(entityCodeRef ? { entityCodeRef } : {}),
          unitRef,
          frequencyRef: series.frequencyRef,
          ...(series.categoryRef
            ? {
                categoryRef: series.categoryRef,
                category: evidence.get(series.categoryRef),
              }
            : {}),
          ...(yearEnd != null
            ? {
                periodSelection: 'year_end_stock',
                measureTypeRef: series.measureTypeRef,
              }
            : {}),
          rawValue: raw,
          period,
          metric: evidence.get(metricRef),
          entity: evidence.get(entityRef),
          unit: unitText,
        },
      });
    }
  }
  return { rows, errors };
}

function annualFrequencyEvidence(
  grid: DataDocument['grids'][number],
  ref: string,
  value: string,
): boolean {
  if (/annual|year|年度|年份|每年/i.test(value)) return true;
  if (!/^\d{4}$/.test(value.trim())) return false;
  if (!ref.startsWith(`${grid.id}:`)) return false;
  const match = /^r(\d+):c\d+$/.exec(ref.slice(grid.id.length + 1));
  if (!match) return false;
  const row = grid.rows[Number(match[1]) - 1] ?? [];
  return row.filter((cell) => /^\d{4}$/.test(cell.trim())).length >= 2;
}

function explicitUnit(text: string): string {
  // A unit can be stated explicitly in a longer title or definition.
  if (/\bper\s*cent\b|\bpercent(?:age)?\b|百分比|百分率/i.test(text))
    return 'percent';
  // Translate explicit currency/scale labels only; never infer currency from a
  // country, the requested target unit or an unqualified dollar sign.
  if (/美元|\bUSD\b|U\.?S\.?\s*(?:dollars?|\$)/i.test(text)) {
    const scale = /trillions?/i.test(text)
      ? '万亿'
      : /billions?/i.test(text)
        ? '十亿'
        : /millions?/i.test(text)
          ? '百万'
          : /thousands?/i.test(text)
            ? '千'
            : '';
    if (scale) return `${scale}美元`;
    if (!/per\s*capita|per\s*person|%|ratio|percent|人均|每人|占比/i.test(text))
      return '美元';
  }
  return normalizeUnit(text);
}

function yearEndPeriod(period: string): number | undefined {
  // This is execution of a declared stock-selection operation, not a field-name
  // adapter. The model identifies the source period column independently.
  const normalized = period.normalize('NFKC').trim();
  const quarter =
    /^(\d{4})\s*[- /]?\s*Q4$/i.exec(normalized) ??
    /^Q4\s*[- /]?\s*(\d{4})$/i.exec(normalized) ??
    /^(\d{4})年?\s*第?4季度$/.exec(normalized);
  if (quarter) return Number(quarter[1]);
  const date = /^(\d{4})-12-(?:01|31)(?:T.*)?$/.exec(normalized);
  return date ? Number(date[1]) : undefined;
}
