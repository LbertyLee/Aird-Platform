export type ResearchCustomOptionKind = 'indicators' | 'sources';

const storageKeys: Record<ResearchCustomOptionKind, string> = {
  indicators: 'research.custom-indicators.v1',
  sources: 'research.custom-sources.v1',
};

export function readResearchCustomOptions(
  kind: ResearchCustomOptionKind,
): string[] {
  try {
    const raw = localStorage.getItem(storageKeys[kind]);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? [
          ...new Set(
            parsed
              .filter((value): value is string => typeof value === 'string')
              .map((value) => value.trim())
              .filter(Boolean),
          ),
        ]
      : [];
  } catch {
    return [];
  }
}

export function rememberResearchCustomOptions(
  kind: ResearchCustomOptionKind,
  values: string[],
): string[] {
  const next = [
    ...new Set([
      ...readResearchCustomOptions(kind),
      ...values.map((value) => value.trim()).filter(Boolean),
    ]),
  ];
  try {
    localStorage.setItem(storageKeys[kind], JSON.stringify(next.slice(-100)));
  } catch {
    // Search still accepts the current values when browser storage is unavailable.
  }
  return next.slice(-100);
}
