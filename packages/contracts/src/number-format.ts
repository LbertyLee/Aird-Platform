/** Display research values consistently across the web app and API exports. */
export function formatResearchNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 4 });
}

/** Excel keeps the underlying numeric value while displaying at most four decimals. */
export const RESEARCH_NUMBER_EXCEL_FORMAT = '#,##0.####';
