import { parse, type DefaultTreeAdapterMap } from 'parse5';
import type ExcelJS from 'exceljs';

type Node = DefaultTreeAdapterMap['node'];
export type DataGrid = { id: string; rows: string[][] };
export type DataDocument = {
  grids: DataGrid[];
  text: Record<string, string>;
  links: Array<{ id: string; url: string; label: string }>;
  truncated: boolean;
};
function children(node: Node): Node[] {
  return 'childNodes' in node ? node.childNodes : [];
}
function tag(node: Node): string {
  return 'tagName' in node ? node.tagName : '';
}
function attr(node: Node, name: string): string | undefined {
  return 'attrs' in node
    ? node.attrs.find((a) => a.name === name)?.value
    : undefined;
}
function text(node: Node): string {
  if (['script', 'style', 'noscript', 'svg'].includes(tag(node))) return '';
  return 'value' in node ? node.value : children(node).map(text).join(' ');
}
function descendants(node: Node, name: string): Node[] {
  return children(node).flatMap((child) =>
    tag(child) === name ? [child] : descendants(child, name),
  );
}
function documentBase(root: Node, fallback: string): string {
  const first = descendants(root, 'base').find(
    (node) => attr(node, 'href') !== undefined,
  );
  try {
    const url = new URL(attr(first ?? root, 'href') ?? '', fallback);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password
      ? url.href
      : fallback;
  } catch {
    return fallback;
  }
}

export function htmlDocumentBase(html: string, fallback: string): string {
  return documentBase(parse(html), fallback);
}

export function htmlDataDocument(html: string, base: string): DataDocument {
  const root = parse(html);
  base = documentBase(root, base);
  const document: DataDocument = {
    grids: [],
    text: {},
    links: [],
    truncated: false,
  };
  let cells = 0;
  const walk = (node: Node, inTable = false) => {
    const name = tag(node);
    if (['script', 'style', 'noscript', 'svg'].includes(name)) return;
    if (name === 'a' && document.links.length < 500) {
      try {
        const url = new URL(attr(node, 'href') ?? '', base);
        if (
          attr(node, 'href') &&
          url.href.length <= 2048 &&
          /^https?:$/.test(url.protocol) &&
          !url.username &&
          !url.password
        )
          document.links.push({
            id: `link:${document.links.length}`,
            url: url.href,
            label: text(node).trim().slice(0, 400),
          });
      } catch {
        /* Malformed links are evidence, never executable instructions. */
      }
    }
    if (name === 'table' && document.grids.length < 16) {
      // Read physical cells, including irregular/layout rows. The model interprets
      // their meaning; no inferred header names or guessed numeric values.
      const rows = descendants(node, 'tr')
        .slice(0, 2000)
        .map((row) =>
          children(row)
            .filter((cell) => ['td', 'th'].includes(tag(cell)))
            .slice(0, 200)
            .map((cell) => {
              cells++;
              return text(cell).trim().slice(0, 2000);
            }),
        );
      if (cells <= 100_000)
        document.grids.push({ id: `table:${document.grids.length}`, rows });
      else document.truncated = true;
    }
    if (
      !inTable &&
      /^(title|h[1-6]|p|caption)$/.test(name) &&
      Object.keys(document.text).length < 80
    )
      document.text[`text:${Object.keys(document.text).length}`] = text(node)
        .trim()
        .slice(0, 2000);
    for (const child of children(node))
      walk(child, inTable || name === 'table');
  };
  const main = descendants(root, 'main')[0];
  if (main) {
    descendants(root, 'title').forEach((node) => walk(node));
    walk(main);
  } else walk(root);
  return document;
}
// ExcelJS can return a rich-text object for a hyperlink's display text.
// Read only the displayed runs; never evaluate the hyperlink or formula.
function workbookDisplayText(value: unknown): string {
  if (typeof value === 'string') return value.slice(0, 2000);
  if (
    value &&
    typeof value === 'object' &&
    'richText' in value &&
    Array.isArray(value.richText)
  ) {
    return value.richText
      .map((run: unknown) =>
        run &&
        typeof run === 'object' &&
        'text' in run &&
        typeof run.text === 'string'
          ? run.text
          : '',
      )
      .join('')
      .slice(0, 2000);
  }
  return '';
}

export function workbookDataDocument(workbook: ExcelJS.Workbook): DataDocument {
  const document: DataDocument = {
    grids: [],
    text: {},
    links: [],
    truncated: false,
  };
  let count = 0;
  for (const sheet of workbook.worksheets.slice(0, 16)) {
    const rows: string[][] = [];
    for (let r = 1; r <= Math.min(sheet.rowCount, 5000); r++) {
      const row: string[] = [];
      for (let c = 1; c <= Math.min(sheet.columnCount, 200); c++) {
        if (++count > 250_000) {
          document.truncated = true;
          break;
        }
        const cell = sheet.getRow(r).getCell(c);
        row.push(
          cell.value instanceof Date
            ? cell.value.toISOString().slice(0, 10)
            : workbookDisplayText(cell.text),
        );
      }
      if (count > 250_000) break;
      rows.push(row);
    }
    document.grids.push({ id: `sheet:${document.grids.length}`, rows });
    document.text[`sheet-name:${document.grids.length - 1}`] = sheet.name;
    if (sheet.rowCount > rows.length || sheet.columnCount > 200)
      document.truncated = true;
    if (count > 250_000) break;
  }
  return document;
}

/** Preserve arbitrary JSON field paths; no country/date/value key whitelist. */
export function jsonDataDocument(payload: unknown): DataDocument {
  const document: DataDocument = {
    grids: [],
    text: {},
    links: [],
    truncated: false,
  };
  let cells = 0;
  const scalar = (value: unknown): string =>
    value == null ? '' : String(value).slice(0, 2000);
  const flatten = (
    value: unknown,
    prefix = '',
    depth = 0,
  ): Record<string, string> => {
    if (
      depth > 8 ||
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value)
    )
      return { [prefix || 'value']: scalar(value) };
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 200)
        .flatMap(([key, item]) =>
          Object.entries(
            flatten(item, prefix ? `${prefix}.${key}` : key, depth + 1),
          ),
        ),
    );
  };
  const walk = (value: unknown, path: string, depth: number) => {
    if (depth > 10 || document.grids.length >= 16 || cells >= 100_000) {
      document.truncated = true;
      return;
    }
    if (Array.isArray(value)) {
      if (
        value.length &&
        value.every(
          (item) => item && typeof item === 'object' && !Array.isArray(item),
        )
      ) {
        const objects = value.slice(0, 4999).map((item) => flatten(item));
        const columns = [
          ...new Set(objects.flatMap((row) => Object.keys(row))),
        ].slice(0, 200);
        const rows = [columns];
        for (const row of objects) {
          if (cells + columns.length > 100_000) {
            document.truncated = true;
            break;
          }
          rows.push(columns.map((column) => row[column] ?? ''));
          cells += columns.length;
        }
        const id = `json:${document.grids.length}`;
        document.grids.push({ id, rows });
        document.text[`path:${id}`] = path;
        if (value.length > objects.length) document.truncated = true;
      } else
        value
          .slice(0, 32)
          .forEach((item, i) => walk(item, `${path}[${i}]`, depth + 1));
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value).slice(0, 200)) {
        if (item && typeof item === 'object')
          walk(item, `${path}.${key}`, depth + 1);
        else if (Object.keys(document.text).length < 80)
          document.text[`json-meta:${Object.keys(document.text).length}`] =
            `${path}.${key}: ${scalar(item)}`;
      }
    }
  };
  walk(payload, '$', 0);
  return document;
}
export function cellReference(
  grid: string,
  row: number,
  column: number,
): string {
  return `${grid}:r${row}:c${column}`;
}
export function documentEvidence(document: DataDocument): Map<string, string> {
  const evidence = new Map(Object.entries(document.text));
  for (const grid of document.grids)
    grid.rows.forEach((row, r) =>
      row.forEach((value, c) => {
        if (value.trim())
          evidence.set(cellReference(grid.id, r + 1, c + 1), value);
      }),
    );
  return evidence;
}
/** Bounded structural samples. Execution always reads the complete retained grid. */
export function documentPlanningPacket(
  document: DataDocument,
  periods: string[] = [],
  entities: string[] = [],
  relevanceTerms: string[] = [],
) {
  let remaining = 40_000;
  const normalizedEntities = entities
    .map((value) => value.normalize('NFKC').trim().toLowerCase())
    .filter(Boolean);
  const orderedGrids = [...document.grids].sort((left, right) => {
    const score = (grid: DataGrid) => {
      const name =
        document.text[`sheet-name:${grid.id.replace('sheet:', '')}`] ?? '';
      const text = name.normalize('NFKC').toLowerCase();
      let value = 0;
      const sampleText = [
        name,
        ...grid.rows.slice(0, 80).flatMap((row) => row.slice(0, 40)),
      ]
        .join(' ')
        .normalize('NFKC')
        .toLowerCase();
      const terms = relevanceTerms
        .map((term) => term.normalize('NFKC').trim().toLowerCase())
        .filter((term) => term.length >= 3);
      for (const term of terms) {
        if (text.includes(term)) value += 12;
        else if (sampleText.includes(term)) value += 4;
      }
      if (
        /table|data|annual|series|trade|export|import|统计|数据|年度|时间序列/.test(
          text,
        )
      )
        value += 30;
      if (/readme|note|说明|目录|footnote/.test(text)) value -= 30;
      return value;
    };
    return score(right) - score(left);
  });
  const grids = orderedGrids.map((grid, gridIndex) => {
    let gridBudget = Math.min(
      12_000,
      Math.floor(remaining / (document.grids.length - gridIndex)),
    );
    const samples: Array<{
      row: number;
      cells: Array<{ ref: string; text: string }>;
    }> = [];
    // Include observed request-period boundaries even when years are numeric
    // and therefore absent from rowLabels. Never infer a row from a year offset.
    const periodRows = grid.rows.flatMap((row, index) =>
      row.some((value) => periods.includes(value.trim())) ? [index] : [],
    );
    const periodBoundaries = periodRows.length
      ? [
          // Wide workbooks commonly place multi-level headers immediately
          // above the first requested annual row. Include that header window
          // so the model can distinguish Total, Goods and Services columns.
          ...Array.from(
            { length: 4 },
            (_, offset) => periodRows[0] - 1 - offset,
          ),
          periodRows[0],
          periodRows[periodRows.length - 1],
        ]
      : [];
    const priorityRows = grid.rows
      .map((row, index) => ({
        index,
        cells: row.map((value) => value.normalize('NFKC').trim().toLowerCase()),
      }))
      .filter(({ cells }) =>
        normalizedEntities.some((entity) => cells.includes(entity)),
      )
      .map(({ index }) => index)
      .slice(0, 12);
    for (const index of [
      ...new Set([
        0,
        ...priorityRows,
        ...Array.from({ length: Math.min(12, grid.rows.length) }, (_, i) => i),
        ...periodBoundaries,
        grid.rows.length - 1,
      ]),
    ]) {
      if (
        index < 0 ||
        index >= grid.rows.length ||
        remaining <= 0 ||
        gridBudget <= 0
      )
        continue;
      let rowBudget = index === 0 ? Math.floor(gridBudget / 2) : 1_000;
      const cells = grid.rows[index].flatMap((value, c) => {
        if (
          !value.trim() ||
          remaining <= 30 ||
          gridBudget <= 30 ||
          rowBudget <= 30
        )
          return [];
        const content = value.slice(
          0,
          Math.min(500, remaining - 30, gridBudget - 30, rowBudget - 30),
        );
        remaining -= content.length + 30;
        gridBudget -= content.length + 30;
        rowBudget -= content.length + 30;
        return [
          { ref: cellReference(grid.id, index + 1, c + 1), text: content },
        ];
      });
      samples.push({ row: index + 1, cells });
    }
    const rowLabels = grid.rows.flatMap((row, r) => {
      if (remaining <= 0 || gridBudget <= 0) return [];
      const labels = row
        .map((value, c) => ({ value, c }))
        .filter(({ value }) => value.trim() && !/^[\d\s,./:%+-]+$/.test(value))
        .slice(0, 2)
        .flatMap(({ value, c }) => {
          if (remaining <= 0 || gridBudget <= 0) return [];
          const content = value.slice(0, Math.min(180, remaining, gridBudget));
          remaining -= content.length + 30;
          gridBudget -= content.length + 30;
          return [{ ref: cellReference(grid.id, r + 1, c + 1), text: content }];
        });
      return labels.length ? [{ row: r + 1, labels }] : [];
    });
    return {
      id: grid.id,
      rowCount: grid.rows.length,
      columnCount: Math.max(0, ...grid.rows.map((r) => r.length)),
      samples,
      rowLabels,
    };
  });
  const text = Object.fromEntries(
    Object.entries(document.text)
      .slice(0, 30)
      .map(([ref, value]) => [ref, value.slice(0, 300)]),
  );
  let linkBudget = 32_000;
  const years = new Set(
    periods.flatMap((period) => period.match(/(?:19|20|21)\d{2}/g) ?? []),
  );
  const occurrences = new Map<string, number>();
  const ranked = document.links.map((link, order) => {
    const year = (link.url.match(/(?:19|20|21)\d{2}/g) ?? []).find((item) =>
      years.has(item),
    );
    const rank = year ? (occurrences.get(year) ?? 0) : Infinity;
    if (year) occurrences.set(year, rank + 1);
    return { link, rank, order };
  });
  // Balance structural samples across requested years so a long latest-release
  // catalogue cannot hide older years from the model's bounded context.
  const links = ranked
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map(({ link }) => link)
    .slice(0, 250)
    .flatMap((link) => {
      const cost = link.url.length + link.label.length + 40;
      if (cost > linkBudget) return [];
      linkBudget -= cost;
      return [{ ...link, label: link.label.slice(0, 120) }];
    });
  return {
    grids,
    text,
    links,
    truncated:
      document.truncated ||
      remaining <= 0 ||
      document.links.length > links.length,
  };
}
