import type { SourceEntity } from './research.types';

type RankedSource = Omit<SourceEntity, 'textContent'>;

const INTERNATIONAL_SOURCE =
  /world\s*bank|世界银行|united nations|\bun\b|联合国|imf|国际货币基金|oecd|经合组织|eurostat|欧盟统计|who|世界卫生组织|ilo|国际劳工组织|unesco|教科文组织|fao|粮农组织/i;
const NATIONAL_SOURCE =
  /国家统计局|统计局|政府部门|政府统计|national statistics|statistics bureau|statistical office|\bministry\b|\bdepartment of\b|\.gov(?:\.[a-z]{2,})?$|\.gov\.cn\b/i;

function metadataText(source: RankedSource): string {
  const metadata = source.metadata ?? {};
  const rowText = Array.isArray(source.structuredData)
    ? source.structuredData
        .slice(0, 50)
        .flatMap((row) => {
          if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
          const value = row as Record<string, unknown>;
          return [
            value.sourceOrganization,
            value.sourceProject,
            value['数据指标来源机构'],
            value['数据指标来源项目'],
          ].filter((item): item is string => typeof item === 'string');
        })
        .join(' ')
    : '';
  return [
    source.title,
    source.sourceUrl,
    metadata.provider,
    metadata.sourceOrganization,
    metadata.sourceProject,
    metadata.originalName,
    rowText,
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
}

export function researchSourcePriority(source: RankedSource): number {
  if (
    source.origin === 'upload' ||
    source.metadata?.uploadChannel === 'research_deposit' ||
    source.metadata?.origin === 'upload'
  ) {
    return 3;
  }
  const text = metadataText(source);
  if (INTERNATIONAL_SOURCE.test(text)) return 0;
  if (NATIONAL_SOURCE.test(text)) return 1;
  return 2;
}

export function sortResearchSources<T extends RankedSource>(sources: T[]): T[] {
  return sources
    .map((source, index) => ({ source, index }))
    .sort(
      (left, right) =>
        researchSourcePriority(left.source) -
          researchSourcePriority(right.source) ||
        (right.source.score ?? 0) - (left.source.score ?? 0) ||
        left.index - right.index,
    )
    .map(({ source }) => source);
}

const SOURCE_ALIASES: Record<string, string[]> = {
  worldbank: ['worldbank', '世界银行', 'wdi'],
  unitednations: ['unitednations', '联合国', 'un'],
  imf: ['imf', '国际货币基金'],
  oecd: ['oecd', '经合组织'],
};

function normalizedSourceTerm(value: string): string {
  try {
    const url = new URL(
      /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`,
    );
    return url.hostname
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/[^\p{L}\p{N}]/gu, '');
  } catch {
    return value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  }
}

export function researchSourceMatchesFilter(
  source: RankedSource,
  requestedSources: string[],
): boolean {
  if (!requestedSources.length) return true;
  const sourceTerms = [metadataText(source)]
    .concat(source.sourceUrl ?? '')
    .map(normalizedSourceTerm)
    .filter(Boolean);
  return requestedSources.some((requested) => {
    const normalized = normalizedSourceTerm(requested);
    if (!normalized) return false;
    const aliasGroup = Object.values(SOURCE_ALIASES).find((aliases) =>
      aliases.some((alias) => normalizedSourceTerm(alias) === normalized),
    );
    const terms = aliasGroup?.map(normalizedSourceTerm) ?? [normalized];
    return terms.some((term) =>
      sourceTerms.some(
        (candidate) => candidate.includes(term) || term.includes(candidate),
      ),
    );
  });
}
