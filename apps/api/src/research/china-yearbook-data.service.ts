import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AnnualRequirements, RetrievalAction } from '@agent/contracts';
import {
  annualRow,
  annualSourceAllowed,
  type AnnualRow,
} from './annual-observations';
import { decodeExternalHtml } from '../common/utils/external-text-quality';
import {
  canonicalQueryRegion,
  isProvinceLevelRegion,
} from '../common/utils/query-regions';
import { PdfTextExtractor } from './pdf-text.extractor';
import * as XLSX from 'xlsx';

const origin = 'https://www.stats.gov.cn';
const yearbookPath = '/sj/ndsj/';
export const htmlYearbookEditions = { first: 2005, last: 2014 };
const historicGdp = /^\d+-\d+\s+地区生产总值和指数$/;
const historicTrade =
  /^\d+-\d+\s+各地区按境内目的地和货源地分(?:货物|商品)进出口总额$/;
const datedTrade = /^\d+-\d+\s+分地区货物进出口总额\((\d{4})年\)$/;

@Injectable()
export class ChinaYearbookDataService {
  constructor(private readonly ocr: PdfTextExtractor) {}

  async inspect(
    scope: AnnualRequirements,
    year: number,
    deadline: number,
    allowOcr: boolean,
    historicalOnly = false,
  ) {
    const actions: RetrievalAction[] = [];
    const candidates: Array<{
      sourceUrl: string;
      label: string;
      year: number;
      edition: number;
      checksum?: string;
      excerpt?: string;
    }> = [];
    const observations: AnnualRow[] = [];
    const edition = year + 1;
    const directory = `${origin}${yearbookPath}${edition}/left.htm`;
    if (!annualSourceAllowed(scope, directory))
      return { actions, candidates, observations };
    const fetchFile = async (
      url: string,
      kind: 'navigate' | 'download',
      sizeLimit: number,
    ) => {
      if (!annualSourceAllowed(scope, url) || new URL(url).origin !== origin)
        return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      try {
        const response = await fetch(url, {
          redirect: 'manual',
          signal: AbortSignal.timeout(Math.min(remaining, 6000)),
        });
        actions.push({ kind, target: url, status: `HTTP ${response.status}` });
        if (
          !response.ok ||
          !response.body ||
          Number(response.headers.get('content-length')) > sizeLimit
        )
          return;
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            size += next.value.byteLength;
            if (size > sizeLimit) {
              await reader.cancel();
              actions.push({ kind, target: url, status: '超过文件大小上限' });
              return;
            }
            chunks.push(next.value);
          }
        } finally {
          reader.releaseLock();
        }
        return {
          buffer: Buffer.concat(chunks),
          contentType: response.headers.get('content-type') ?? '',
        };
      } catch {
        actions.push({ kind, target: url, status: '访问失败或超时' });
      }
    };
    const index = await fetchFile(directory, 'navigate', 450_000);
    if (!index) return { candidates, actions, observations };
    const html = decodeExternalHtml(
      new Uint8Array(index.buffer).buffer,
      index.contentType,
    );
    const links = [
      ...html.matchAll(
        /<a\b[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
      ),
    ];
    for (const [, href, content] of links) {
      const label = content
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .trim();
      const metric = historicGdp.test(label)
        ? 'regional_gdp_current_cny'
        : historicTrade.test(label) || datedTrade.test(label.normalize('NFKC'))
          ? 'regional_goods_trade_total'
          : undefined;
      if (metric && scope.metrics.includes(metric) && /\.html?$/i.test(href)) {
        let url: URL;
        try {
          url = new URL(href, directory);
        } catch {
          continue;
        }
        if (
          url.origin !== origin ||
          !url.pathname.startsWith(yearbookPath + edition + '/')
        )
          continue;
        const file = await fetchFile(url.href, 'download', 3_000_000);
        if (!file) continue;
        const data = decodeExternalHtml(
          new Uint8Array(file.buffer).buffer,
          file.contentType,
        );
        let sourceUrl = url.href;
        let table = [...data.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(
          ([, row]) =>
            [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(
              ([, cell]) =>
                cell.replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;/gi, ''),
            ),
        );
        if (!table.length) {
          const link = [...data.matchAll(/<a\b[^>]*?href=["']([^"']+)["']/gi)]
            .map(([, value]) => value.trim())
            .find((value) => /^[a-z0-9]+\.xls$/i.test(value));
          if (link) {
            sourceUrl = new URL(link, url).href;
            const workbook = await fetchFile(sourceUrl, 'download', 3_000_000);
            if (
              workbook?.buffer
                .subarray(0, 8)
                .equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'))
            ) {
              try {
                const book = XLSX.read(workbook.buffer, {
                  type: 'buffer',
                  sheets: 0,
                });
                table = XLSX.utils.sheet_to_json<string[]>(
                  book.Sheets[book.SheetNames[0]],
                  { header: 1, raw: false, defval: '' },
                );
              } catch {
                actions.push({
                  kind: 'download',
                  target: sourceUrl,
                  status: '年鉴 Excel 无法读取',
                });
              }
            }
          }
        }
        const verified = readHistoricalYearbookTable(
          scope,
          table,
          metric,
          sourceUrl,
          edition,
        );
        observations.push(...verified);
        actions.push({
          kind: 'download',
          target: sourceUrl,
          status: verified.length
            ? '年鉴原表已核验 ' + verified.length + ' 项'
            : '原表未匹配到已知口径和字段',
        });
        continue;
      }
      if (historicalOnly) continue;
      const gdp = /\d\s+地区生产总值\s*[（(]\d{4}年[）)]/.test(label);
      const trade = /(?:分地区|各地区)\s*(?:海关)?货物进出口总额/.test(label);
      if (
        (!gdp || !scope.metrics.includes('regional_gdp_current_cny')) &&
        (!trade || !scope.metrics.includes('regional_goods_trade_total'))
      )
        continue;
      if (Number(label.match(/[（(](\d{4})年[）)]/)?.[1]) !== year) continue;
      let url: URL;
      try {
        url = new URL(href, directory);
      } catch {
        continue;
      }
      if (
        url.origin !== origin ||
        !url.pathname.startsWith(`${yearbookPath}${edition}/`) ||
        !/\.jpe?g$/i.test(url.pathname) ||
        !annualSourceAllowed(scope, url.href)
      )
        continue;
      candidates.push({ sourceUrl: url.href, label, edition, year });
    }
    // One image per task. OCR output remains a review candidate until the table is checked.
    const first = candidates[0];
    if (allowOcr && first && Date.now() + 20_000 < deadline) {
      const downloaded = await fetchFile(
        first.sourceUrl,
        'download',
        2_000_000,
      );
      if (
        downloaded &&
        downloaded.buffer[0] === 0xff &&
        downloaded.buffer[1] === 0xd8
      ) {
        first.checksum = createHash('sha256')
          .update(downloaded.buffer)
          .digest('hex');
        try {
          first.excerpt = (
            await this.ocr.recognizeTableImage(downloaded.buffer)
          )?.slice(0, 12_000);
          actions.push({
            kind: 'ocr',
            target: first.sourceUrl,
            status: first.excerpt ? '已识别，待复核单元格' : '未启用或未识别',
          });
        } catch {
          actions.push({
            kind: 'ocr',
            target: first.sourceUrl,
            status: '识别失败',
          });
        }
      }
    }
    return { candidates, actions, observations };
  }
}

function readHistoricalYearbookTable(
  scope: AnnualRequirements,
  table: string[][],
  metric: 'regional_gdp_current_cny' | 'regional_goods_trade_total',
  sourceUrl: string,
  edition: number,
) {
  const rows = table.map((row) =>
    row.map((cell) => String(cell).normalize('NFKC').replace(/\s+/g, '')),
  );
  const isGdp = metric === 'regional_gdp_current_cny';
  const title = rows[0]?.[0]?.replace(/^(\d+-\d+)/, '$1 ');
  if (!title) return [];
  const tradeYear = isGdp ? undefined : datedTrade.exec(title)?.[1];
  if (!tradeYear && !(isGdp ? historicGdp : historicTrade).test(title))
    return [];
  const headerIndex = rows.findIndex((row) => row[0] === '地区');
  if (headerIndex < 1) return [];
  const yearPattern = /^(?:19|20|21)\d{2}$/;
  let years: string[];
  let unit: string;
  let dataStart: number;
  let valueColumns: number[];
  if (isGdp) {
    if (
      rows[headerIndex][1] !== '地区生产总值(亿元)' ||
      !rows[headerIndex].slice(2).some((cell) => cell.startsWith('指数'))
    )
      return [];
    const yearRow = rows.findIndex(
      (row, index) =>
        index > headerIndex &&
        row.filter(Boolean).every((cell) => yearPattern.test(cell)) &&
        row.filter(Boolean).length >= 2,
    );
    if (yearRow < 0) return [];
    const headings = rows[yearRow].filter(Boolean);
    years = headings.slice(0, Math.floor(headings.length / 2));
    if (headings.slice(years.length).join(',') !== years.join(',')) return [];
    unit = '亿元';
    dataStart = yearRow + 1;
    valueColumns = years.map((_, index) => index + 1);
  } else {
    const headings = rows[headerIndex + 1]?.filter(Boolean) ?? [];
    if (tradeYear) {
      const totalIndex = rows[headerIndex].indexOf('按境内目的地和货源地分');
      if (
        totalIndex !== 4 ||
        headings.join(',') !== '进出口,出口,进口,进出口,出口,进口'
      )
        return [];
      years = [tradeYear];
      valueColumns = [totalIndex];
    } else {
      years = rows[headerIndex].slice(1).filter(Boolean);
      if (
        !years.length ||
        years.some((year) => !yearPattern.test(year)) ||
        headings.join(',') !== years.map(() => '进出口,出口,进口').join(',')
      )
        return [];
      valueColumns = years.map((_, index) => 1 + index * 3);
    }
    unit =
      rows
        .slice(0, headerIndex)
        .flat()
        .map((cell) => /^单位:(万元|亿元|万美元|亿美元)$/.exec(cell)?.[1])
        .find(Boolean) ?? '';
    if (!unit) return [];
    dataStart = headerIndex + 2;
  }
  if (
    new Set(years).size !== years.length ||
    years.some((year) => Number(year) >= edition)
  )
    return [];
  const entities = new Map(
    scope.entities
      .filter(
        (entity) =>
          entity.kind === 'region' && isProvinceLevelRegion(entity.code),
      )
      .map((entity) => [entity.code, entity]),
  );
  return rows.flatMap((row, rowIndex) => {
    if (rowIndex < dataStart || !row[0]) return [];
    const entity = entities.get(canonicalQueryRegion(row[0]) ?? '');
    if (!entity || row.length <= valueColumns.at(-1)!) return [];
    return years.flatMap((year, index) => {
      if (!scope.years.includes(Number(year))) return [];
      const columnIndex = valueColumns[index];
      const parsed = annualRow(
        metric,
        entity,
        Number(year),
        row[columnIndex],
        unit,
        sourceUrl,
        { edition, rowIndex, columnIndex },
      );
      return parsed ? [parsed] : [];
    });
  });
}
