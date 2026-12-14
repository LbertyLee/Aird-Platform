import { htmlToPlainText } from './exa-content-hydration.service';

/** Read explicit HTML cells only; never infer observations from prose or chart pixels. */
export function portalHtmlRows(html: string): Array<Record<string, string>> {
  const output: Array<Record<string, string>> = [];
  let tableIndex = 0;
  for (const table of html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table\s*>/gi)) {
    tableIndex++;
    if (/<table\b/i.test(table[1])) continue; // Nested layout tables are ambiguous.
    const rows = [...table[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)];
    const grid: string[][] = [];
    let headerRows = 0;
    let invalid = false;
    for (const [rowIndex, row] of rows.entries()) {
      grid[rowIndex] ??= [];
      const cells = [...row[1].matchAll(/<(th|td)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)];
      if (!cells.length) continue;
      if (rowIndex === headerRows && cells.every((cell) => cell[1].toLowerCase() === 'th' && !/scope\s*=\s*["']row["']/i.test(cell[2]))) headerRows++;
      let column = 0;
      for (const cell of cells) {
        while (grid[rowIndex][column] !== undefined) column++;
        const span = (name: string) => Number(cell[2].match(new RegExp(`\\b${name}\\s*=\\s*["']?(\\d+)`, 'i'))?.[1] ?? 1);
        const colspan = span('colspan');
        const rowspan = span('rowspan');
        if (colspan < 1 || rowspan < 1 || colspan > 100 || rowspan > 100 || rowIndex + rowspan > rows.length) { invalid = true; break; }
        const text = htmlToPlainText(cell[3]).replace(/\s+/g, ' ').trim();
        for (let r = rowIndex; r < rowIndex + rowspan; r++) {
          grid[r] ??= [];
          for (let c = column; c < column + colspan; c++) grid[r][c] = text;
        }
        column += colspan;
      }
      if (invalid) break;
    }
    if (invalid || grid.length < 2) continue;
    // A plain first row may be a header; require at least two distinct labels.
    if (!headerRows && (grid[0].every((value) => !numeric(value)) ||
        (!numeric(grid[0][0] ?? '') && grid[0].slice(1).every((value) => /^(?:19|20|21)\d{2}$/.test(value))))) headerRows = 1;
    if (!headerRows) continue;
    const width = grid[0].length;
    if (width < 2 || grid.some((row) => row.length !== width || Array.from(row).some((value) => value === undefined))) continue;
    const headers = grid[0].map((_, c) => [...new Set(grid.slice(0, headerRows).map((row) => row[c]).filter(Boolean))].join(' | '));
    if (headers.some((header) => !header) || new Set(headers).size !== headers.length || headers.includes('__table')) continue;
    const caption = table[1].match(/<caption\b[^>]*>([\s\S]*?)<\/caption\s*>/i)?.[1];
    for (const row of grid.slice(headerRows)) {
      if (!row.some((value, c) => !/^(?:year|年份|年度|id|code)$/i.test(headers[c]) && numeric(value))) continue;
      output.push({ ...Object.fromEntries(headers.map((header, c) => [header, row[c]])), __table: caption ? htmlToPlainText(caption) : String(tableIndex) });
    }
  }
  return output;
}

function numeric(value: string) {
  return /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?%?$/.test(value.trim());
}
