import { parse as parseCsv } from 'csv-parse/sync';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { Readable } from 'node:stream';
import { DeepSeekChatService } from '../infrastructure/ai/deepseek-chat.service';
import {
  normalizeUnit,
  unitDimension,
} from '../modules/analysis/unit-normalize';
import { readLegacyExcel } from '../modules/dataset/legacy-office';
import type { DataDiscoveryContext } from './data-discovery-intent';
import { metricTranslationKey } from '../modules/search/research-metric-aliases';
import {
  countryCode,
  countrySearchAliases,
} from '../common/utils/query-countries';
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

const index = z.number().int().min(1).max(10000);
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
  metricRefs: z.array(z.string().min(1).max(100)).max(6).optional(),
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
  series: z.array(seriesSchema).max(128),
  linkIds: z.array(z.string()).max(4),
  // Some models include a useful table-layout trace here. Keep it bounded, but
  // do not reject an otherwise valid extraction because the explanation is long.
  reason: z.string().max(4000),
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
        ...(context.metricCodes ?? []).flatMap(({ code, label, aliases }) => [
          code,
          label,
          ...(aliases ?? []),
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
    if (
      /\.zip$/i.test(filename) ||
      /application\/(?:zip|x-zip-compressed)/i.test(mime)
    ) {
      const archive = await JSZip.loadAsync(buffer);
      const entries = Object.values(archive.files);
      if (entries.length > 2000)
        throw new Error('Archive entry limit exceeded');
      const files = entries
        .filter(
          (entry) =>
            !entry.dir &&
            /\.(?:csv|xlsx?|json)$/i.test(entry.name) &&
            !entry.name.split(/[\\/]/).includes('..'),
        )
        .sort(
          (a, b) =>
            Number(
              /all[_ -]?(?:areas|regions|entities)|complete|summary/i.test(
                b.name,
              ),
            ) -
            Number(
              /all[_ -]?(?:areas|regions|entities)|complete|summary/i.test(
                a.name,
              ),
            ),
        );
      const definitionCache = new Map<string, string>();
      let definitionBytes = 0;
      const fileLabel = async (name: string) => {
        const table = /^(.+?)__(?:ALL_AREAS|[A-Z0-9_]+)_\d{4}/i.exec(name)?.[1];
        if (!table) return name;
        const definitionName = `${table}__definition.xml`;
        let definition = definitionCache.get(definitionName);
        const definitionFile = archive.file(definitionName);
        if (definition === undefined && definitionFile && definitionCache.size < 100) {
          try {
            const raw = await definitionFile.async('string');
            const bounded = raw.slice(0, 64_000);
            definitionBytes += bounded.length;
            if (definitionBytes <= 1_000_000) {
              const title = /<TABLE_DEFINITIONS\b[^>]*\bName="([^"]{1,300})"/i.exec(bounded)?.[1];
              const descriptions = [...bounded.matchAll(/<Description>([^<]{1,240})<\/Description>/gi)]
                .slice(0, 12)
                .map((match) => match[1].replace(/&amp;/g, '&').trim());
              definition = [title, ...descriptions].filter(Boolean).join('; ');
              definitionCache.set(definitionName, definition);
            }
          } catch {
            /* File names remain usable if an optional definition is malformed. */
          }
        }
        return definition ? `${name} — ${definition}` : name;
      };
      const links = files.slice(0, 600).map((entry, i) => ({
        id: `archive:${i}`,
        url: `${sourceUrl.split('#')[0]}#archive-entry=${encodeURIComponent(entry.name)}`,
        label: entry.name,
      }));
      for (let i = 0; i < links.length; i++) links[i].label = await fileLabel(files[i].name);
      const selection = await this.analyze(
        {
          grids: [],
          text: { 'source:filename': filename },
          links,
          truncated: files.length > links.length,
        },
        query,
        context,
        deadline,
        budget,
      );
      const rows: Array<Record<string, unknown>> = [];
      const reasons: string[] = [];
      let expandedBytes = 0;
      for (const link of selection.links.slice(0, 4)) {
        if (Date.now() >= deadline || budget.calls <= 0) break;
        const index = links.findIndex((item) => item.url === link.url);
        if (index < 0) continue;
        const entry = files[index];
        // Stream into a bounded buffer: compressed size is not an expansion limit.
        const data = await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          const stream = entry.nodeStream() as Readable;
          stream.on('data', (chunk: Buffer) => {
            expandedBytes += chunk.length;
            if (expandedBytes > 24_000_000) {
              stream.destroy(new Error('Archive expansion limit exceeded'));
            } else chunks.push(chunk);
          });
          stream.on('error', reject);
          stream.on('end', () => resolve(Buffer.concat(chunks)));
        });
        const result = await this.fromBuffer(
          data,
          entry.name,
          'application/octet-stream',
          sourceUrl,
          query,
          context,
          deadline,
          budget,
          sourceTitle,
        );
        if (result) {
          rows.push(
            ...result.rows.map((row) => ({
              ...row,
              sourceArchiveEntry: entry.name,
            })),
          );
          reasons.push(
            `${entry.name}: ${result.diagnostic.reason.slice(0, 240)}`,
          );
        }
      }
      return {
        rows,
        links: [],
        diagnostic: {
          status: rows.length ? 'extracted' : 'no_observations',
          reason: reasons.join('；') || selection.diagnostic.reason,
          accepted: rows.length,
          rejected: 0,
          attempts: selection.diagnostic.attempts,
          truncated: files.length > links.length,
        },
      };
    }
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
        to: 10001,
        max_record_size: 256_000,
        on_record: (row: string[]) => {
          cells += row.length;
          if (cells > 400_000 || row.length > 200)
            throw new Error('CSV layout budget exceeded');
          return row;
        },
      });
      document = {
        grids: [{ id: 'csv:0', rows: rows.slice(0, 10000) }],
        text: {},
        links: [],
        truncated: rows.length > 10000,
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
    // A failed repair must not discard observations already verified against the source.
    let best: AdaptiveExtraction | undefined;
    const fallback = (
      status: string,
      reason: string,
      attempts = 0,
    ): AdaptiveExtraction => {
      if (best)
        return {
          ...best,
          diagnostic: {
            ...best.diagnostic,
            reason: `${best.diagnostic.reason}；${reason}`,
            attempts,
          },
        };
      return {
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
      };
    };
    if (!this.configured)
      return fallback('unavailable', '未配置可用的大模型，保留原始解析结果');
    const basePacket = documentPlanningPacket(
      document,
      context.periods,
      context.entityCodes?.flatMap(({ code, name }) => [code, name]) ?? [],
      [
        ...(context.metricCodes ?? []).flatMap((metric) => [
          metric.label,
          ...(metric.aliases ?? []),
        ]),
        ...(context.metrics ?? []),
        ...(context.terms ?? []),
      ],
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
        return fallback('budget_exhausted', '模型提取预算已耗尽', attempt - 1);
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
            return fallback('invalid_plan', feedback.join('；'), attempt);
          continue;
        }
        if (parsed.data.inspect?.length) {
          if (!document.grids.length && packetLinks(packet).length) {
            feedback = [
              '当前输入只有已观察文件链接，没有任何表格网格。不要请求 inspect；请依据文件名和附带定义直接选择相关 linkIds，series 返回空数组。',
            ];
            if (attempt < MAX_PLAN_ATTEMPTS && budget.calls > 0) continue;
            return fallback('invalid_plan', feedback[0], attempt);
          }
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
          return fallback(
            'invalid_plan',
            '证据查看后已无剩余提取轮次',
            attempt,
          );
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
          parsed.data.series.length &&
          !rows.length &&
          !links.length &&
          !errors.length
        )
          errors.push(
            '序列未匹配请求范围内的原始数值，请核对数据区域、期间、实体和单位',
          );
        const result: AdaptiveExtraction = {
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
        // A complete correction or an observed next link supersedes an earlier
        // partial extraction, even when it intentionally contains fewer rows.
        if (links.length || (rows.length && !errors.length)) return result;
        if (rows.length && (!best || rows.length >= best.rows.length))
          best = result;
        if (
          errors.length &&
          !links.length &&
          attempt < MAX_PLAN_ATTEMPTS &&
          budget.calls > 0 &&
          Date.now() < deadline
        ) {
          feedback = errors.slice(0, 8);
          continue;
        }
        return best && best.rows.length > rows.length
          ? { ...best, diagnostic: { ...best.diagnostic, attempts: attempt } }
          : result;
      } catch (error) {
        // A transient model timeout must not discard the remaining bounded plan
        // attempts. Keep the feedback short and never persist provider details.
        feedback = [
          '上一轮模型调用失败，请基于同一份原始证据重新提交完整提取方案',
        ];
        if (
          attempt < MAX_PLAN_ATTEMPTS &&
          budget.calls > 0 &&
          Date.now() < deadline
        )
          continue;
        return fallback(
          'model_failed',
          `大模型提取请求失败或超时（${error instanceof Error ? error.name : 'unknown'}），保留原始来源继续补查`,
          attempt,
        );
      }
    }
    return fallback('invalid_plan', feedback.join('；'), MAX_PLAN_ATTEMPTS);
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
  const periods = new Set(
    context.periods?.map((period) => period.trim().replace(/年$/, '')),
  );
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
      ...(series.metricRefs ?? []),
      series.unitRef,
      series.frequencyRef,
      ...(series.annualSelection === 'year_end_stock'
        ? [series.measureTypeRef ?? '']
        : []),
      ...(series.periodIndex == null ? [series.periodRef ?? ''] : []),
    ];
    if (!grid) {
      errors.push(`拒绝不存在的表格：${series.tableId}`);
      continue;
    }
    const missingEvidence = refs.filter(
      (ref) => !evidence.has(ref) || !visible.has(ref),
    );
    if (missingEvidence.length) {
      errors.push(
        `拒绝未展示或不存在的原文证据：${series.tableId} refs=${missingEvidence.slice(0, 4).join(',')}`,
      );
      continue;
    }
    if (series.start > series.end) {
      errors.push(`拒绝反向数据范围：${series.tableId}`);
      continue;
    }
    if (series.axis === 'wide' && series.periodIndex == null) {
      errors.push(`拒绝缺少期间表头的宽表序列：${series.tableId}`);
      continue;
    }
    if (
      context.metricCodes?.length &&
      !context.metricCodes.some((m) => m.code === series.metricCode)
    ) {
      errors.push(
        `拒绝不在请求指标范围内的编码：${series.metricCode}；允许=${context.metricCodes.map((m) => m.code).join(',')}`,
      );
      continue;
    }
    if (
      context.entityCodes?.length &&
      !context.entityCodes.some((e) => e.code === series.entityCode)
    ) {
      errors.push(
        `拒绝不在请求实体范围内的编码：${series.entityCode}；允许=${context.entityCodes.map((e) => e.code).join(',')}`,
      );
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
    const entity = context.entityCodes?.find(
      (item) => item.code === series.entityCode,
    );
    if (
      !series.entityIndex &&
      !supportsEntity(
        evidence.get(series.entityRef)!,
        series.entityCode,
        entity?.name,
      )
    ) {
      errors.push(
        `实体证据不支持 ${series.entityCode}，请核对标题或选择实体字段：${series.entityRef}`,
      );
      continue;
    }
    const metric = context.metricCodes?.find(
      (item) => item.code === series.metricCode,
    );
    const labelKey = metric && metricTranslationKey(metric.label);
    const translation =
      labelKey &&
      context.translations?.find(
        ({ zh, en }) =>
          metricTranslationKey(zh) === labelKey ||
          metricTranslationKey(en) === labelKey,
      );
    const labels = [
      ...(translation ? [translation.zh, translation.en] : []),
      ...(metric ? [metric.label, ...(metric.aliases ?? [])] : []),
    ].filter((label, index, all) => label && all.indexOf(label) === index);
    if (!validMetricHeaders(grid, series, labels)) {
      errors.push(
        `指标 ${series.metricCode} 的表头与 valueIndex=${series.valueIndex} 不符，请在 metricRefs 中依次引用同组的上层和末级表头，核对总计与分项：${series.metricRef}`,
      );
      continue;
    }
    const metricPath = series.metricRefs?.map((ref) => evidence.get(ref)!);
    let invalidPeriod = false;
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
        if (
          rawEntity !== series.entityCode &&
          rawEntity !== entity?.name &&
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
      if (series.frequency === 'annual' && !/^\d{4}年?$/.test(period)) {
        if (!invalidPeriod)
          errors.push(
            `年度范围包含非年度期间 ${periodRef}，请核对 ${series.metricCode} 的 start/end`,
          );
        invalidPeriod = true;
        continue;
      }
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
        (series.frequency === 'annual'
          ? Number(period.replace(/年$/, ''))
          : period);
      const sourceYear = /(?:^|\D)(\d{4})(?!\d)/.exec(period)?.[1];
      if (
        periods.size &&
        !periods.has(String(year)) &&
        !(
          series.frequency !== 'annual' &&
          sourceYear &&
          periods.has(sourceYear)
        )
      )
        continue;
      const key = `${series.metricCode}|${series.entityCode}|${period}|${valueRef}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        countryCode: series.entityCode,
        entityCode: series.entityCode,
        entity: entity?.name ?? series.entityCode,
        ...(series.categoryRef
          ? { category: evidence.get(series.categoryRef) }
          : {}),
        indicatorCode: series.metricCode,
        indicator: metric?.label ?? evidence.get(series.metricRef),
        // Re-analysis can have only the original request label. Preserve its
        // explicit translation without replacing the source header citation.
        ...(translation
          ? {
              indicatorChinese: translation.zh,
              indicatorEnglish: translation.en,
            }
          : {}),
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
          ...(metricPath ? { metricRefs: series.metricRefs, metricPath } : {}),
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

let localizedRegions: Map<string, string[]> | undefined;

/** ICU supplies established locale names without adding a source-specific alias list. */
function localizedRegionAliases(terms: string[]): string[] {
  if (!localizedRegions) {
    localizedRegions = new Map();
    const displays = ['en', 'zh'].map(
      (locale) =>
        new Intl.DisplayNames(locale, { type: 'region', fallback: 'none' }),
    );
    for (let first = 65; first <= 90; first++) {
      for (let second = 65; second <= 90; second++) {
        const code = String.fromCharCode(first, second);
        const names = displays
          .map((display) => display.of(code))
          .filter((name): name is string => !!name);
        if (!names.length) continue;
        const aliases = [code, ...names];
        for (const alias of aliases)
          localizedRegions.set(alias.normalize('NFKC').toLowerCase(), aliases);
      }
    }
  }
  return terms.flatMap(
    (term) =>
      localizedRegions!.get(term.normalize('NFKC').trim().toLowerCase()) ?? [],
  );
}

function supportsEntity(text: string, code: string, name?: string): boolean {
  // Keep short acronyms case-sensitive in prose (e.g. US vs “contact us”).
  const title = text
    .normalize('NFKC')
    .replace(/\b(?:[A-Z]\.){2,}/g, (word) => word.replaceAll('.', ''));
  const aliases = [code, name, ...countrySearchAliases(code)].filter(
    (alias): alias is string => !!alias?.trim(),
  );
  const matches = (alias: string) => {
    const term = alias.normalize('NFKC').trim();
    if (/\p{Script=Han}/u.test(term)) return title.includes(term);
    return new RegExp(
      `(?:^|[^\\p{L}\\p{N}])${escapeRegExp(term)}(?=$|[^\\p{L}\\p{N}])`,
      /^[A-Z]{2,3}$/.test(term) ? 'u' : 'iu',
    ).test(title);
  };
  return aliases.some(matches) || localizedRegionAliases(aliases).some(matches);
}

/** Repeated leaf labels establish group boundaries independently of parent placement. */
function repeatedHeaderGroup(
  values: string[],
  first: number,
  index: number,
  parents?: string[],
) {
  const labels = values
    .slice(0, values.findLastIndex((value) => value.trim()) + 1)
    .map((value) => value.trim());
  if (index < first) return;
  for (let candidate = first; candidate < labels.length; candidate++) {
    const width = labels.indexOf(labels[candidate], candidate + 1) - candidate;
    const length = labels.length - candidate;
    if (
      width < 2 ||
      !labels[candidate] ||
      length < width * 2 ||
      length % width !== 0
    )
      continue;
    if (
      labels
        .slice(candidate)
        .some(
          (label, offset) =>
            !label || label !== labels[candidate + (offset % width)],
        )
    )
      continue;
    if (index < candidate) return;
    const start = candidate + Math.floor((index - candidate) / width) * width;
    return { start, end: start + width };
  }
  if (!parents) return;
  // Unequal-width groups can share an exact first leaf label. Accept that
  // partition only when every block contains one distinct observed parent.
  for (let candidate = first; candidate <= index; candidate++) {
    if (
      !labels[candidate] ||
      parents.slice(first, candidate).some((label) => label.trim())
    )
      continue;
    const starts = labels.flatMap((label, position) =>
      position >= candidate && label === labels[candidate] ? [position] : [],
    );
    if (starts.length < 2) continue;
    const groups = starts.map((start, offset) => ({
      start,
      end: starts[offset + 1] ?? labels.length,
    }));
    const headings = groups.map(({ start, end }) => [
      ...new Set(
        parents
          .slice(start, end)
          .map((label) => label.trim())
          .filter(Boolean),
      ),
    ]);
    if (
      groups.some(
        ({ start, end }) =>
          end - start < 2 || labels.slice(start, end).some((label) => !label),
      ) ||
      headings.some((names) => names.length !== 1) ||
      new Set(headings.map((names) => names[0])).size !== groups.length
    )
      continue;
    return groups.find(({ start, end }) => index >= start && index < end);
  }
  return;
}

function validMetricHeaders(
  grid: DataDocument['grids'][number],
  series: z.infer<typeof seriesSchema>,
  requestedLabels: string[],
): boolean {
  const { metricRefs, metricRef, axis, valueIndex, start } = series;
  const coordinate = (ref: string) => {
    if (!ref.startsWith(`${grid.id}:`)) return;
    const match = /^r(\d+):c(\d+)$/.exec(ref.slice(grid.id.length + 1));
    if (!match) return;
    const [level, index] =
      axis === 'column' ? [+match[1], +match[2]] : [+match[2], +match[1]];
    return { level, index };
  };
  const line = (level: number) =>
    axis === 'column'
      ? (grid.rows[level - 1] ?? [])
      : grid.rows.map((row) => row[level - 1] ?? '');
  const groupAt = (level: number, parentLevel?: number, index = valueIndex) =>
    repeatedHeaderGroup(
      line(level),
      series.periodIndex ?? 0,
      index - 1,
      parentLevel ? line(parentLevel) : undefined,
    );
  if (axis === 'wide' || series.metricIndex) return !metricRefs;
  // A path ending above the repeated leaf cannot distinguish a total from a
  // component. Limit the search to this table, skipping preceding data rows.
  const lower = metricRefs
    ? (coordinate(metricRefs.at(-1) ?? '')?.level ?? 0) + 1
    : Math.max(1, coordinate(metricRef)?.level ?? 1);
  for (let level = start - 1; level >= lower; level--) {
    const labels = line(level);
    const value = labels[valueIndex - 1]?.trim() ?? '';
    const period = series.periodIndex
      ? (labels[series.periodIndex - 1]?.trim() ?? '')
      : '';
    if (/\d{4}/.test(period) || /^[+-]?[\d,.]+%?$/.test(value)) continue;
    if (groupAt(level, level - 1)) return false;
    if (value && !metricRefs && !coordinate(metricRef)) break;
  }
  if (!metricRefs) return true;
  if (metricRefs.length < 2 || !metricRefs.includes(metricRef)) return false;
  let previous = 0;
  for (const ref of metricRefs) {
    const cell = coordinate(ref);
    if (
      !cell ||
      cell.level <= previous ||
      cell.level >= start ||
      !line(cell.level)[cell.index - 1]?.trim()
    )
      return false;
    previous = cell.level;
  }
  const leaf = coordinate(metricRefs.at(-1)!)!;
  if (leaf.index !== valueIndex) return false;
  const requested = new Set(
    requestedLabels.map(metricTranslationKey).filter(Boolean),
  );
  const total = /^(?:total|总计|合计)$/i;
  const ancestors: string[] = [];
  const matchesPath = (path: string[]) => {
    const reversed = [...path].reverse();
    return (
      requested.has(path.join(' ')) ||
      requested.has(reversed.join(' ')) ||
      requested.has(path.join(' of ')) ||
      requested.has(path.join('')) ||
      requested.has(reversed.join(''))
    );
  };
  for (let index = 1; index < metricRefs.length; index++) {
    const parent = coordinate(metricRefs[index - 1])!;
    const child = coordinate(metricRefs[index])!;
    const group = groupAt(child.level, parent.level, child.index);
    if (
      group &&
      (parent.index - 1 < group.start || parent.index - 1 >= group.end)
    )
      return false;
    const headings = line(parent.level);
    if (
      group &&
      new Set(
        headings
          .slice(group.start, group.end)
          .map((label) => label.trim())
          .filter(Boolean),
      ).size !== 1
    )
      return false;
    if (!group && parent.index !== child.index) return false;
    if (group) {
      // A blank spacer is harmless. A populated level within the selected
      // group must be cited, or a subtotal could be presented as the total.
      for (let level = parent.level + 1; level < child.level; level++) {
        const populated = line(level)
          .slice(group.start, group.end)
          .map((cell) => cell.trim())
          .filter(Boolean);
        if (!populated.length) continue;
        const unit = coordinate(series.unitRef);
        if (
          !unit ||
          unit.level !== level ||
          unit.index - 1 < group.start ||
          unit.index - 1 >= group.end ||
          populated.some((cell) => {
            const normalized = explicitUnit(cell);
            return (
              unitDimension(normalized) === 'unknown' ||
              normalized !== explicitUnit(line(level)[unit.index - 1])
            );
          })
        )
          return false;
      }
    }
    const labels = line(child.level).map((label) => label.trim());
    if (!requested.size) continue;
    const heading = metricTranslationKey(headings[parent.index - 1]);
    ancestors.push(heading);
    const selected = labels[child.index - 1];
    if (
      group &&
      labels.slice(group.start, group.end).some((label) => total.test(label))
    ) {
      // A repeated total/component block must support both parts of the
      // requested label. A detached footnote is optional only if unambiguous.
      const siblings = labels.slice(group.start, group.end);
      const withoutNote = (label: string) =>
        metricTranslationKey(label).replace(/\s+\d{1,2}$/, '');
      const parts = [metricTranslationKey(selected)];
      const plain = withoutNote(selected);
      if (siblings.filter((label) => withoutNote(label) === plain).length === 1)
        parts.push(plain);
      if (total.test(selected) && matchesPath(ancestors)) continue;
      if (!parts.some((part) => matchesPath([...ancestors, part])))
        return false;
    } else if (
      headings.some((label) => requested.has(metricTranslationKey(label))) &&
      !requested.has(heading)
    ) {
      return false;
    }
  }
  return true;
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
  const normalized = normalizeUnit(text);
  return unitDimension(normalized) === 'unknown' ? text : normalized;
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
