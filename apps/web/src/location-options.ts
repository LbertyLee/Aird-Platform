import type { ResearchFilterOption } from '@agent/contracts';

/** Native Select optgroups keep territories out of the top-level country list. */
export function groupLocationOptions(
  options: ResearchFilterOption[],
  selected: string[] = [],
) {
  const groups = new Map<string, Array<{ value: string; label: string }>>();
  for (const option of options) {
    const group = option.group || '国家及其他经济体';
    const values = groups.get(group) || [];
    // CN-HK and HK can both exist in legacy databases; show one canonical label.
    const duplicate = values.findIndex((item) => item.label === option.label);
    if (
      duplicate < 0 ||
      (selected.includes(option.value) &&
        selected.includes(values[duplicate].value))
    )
      values.push(option);
    else if (selected.includes(option.value)) values[duplicate] = option;
    groups.set(group, values);
  }
  return [...groups].map(([label, options]) => ({ label, options }));
}
