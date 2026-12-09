type CatalogSource = { id: string; name: string };

/** An institution may have several URLs; institution identity uses its full name. */
export function deduplicateSourceCatalog<T extends CatalogSource>(rows: T[]) {
  const canonical = new Map<string, T>();
  const duplicates: Array<{ source: T; canonical: T }> = [];
  for (const source of rows) {
    const key = source.name.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    const existing = canonical.get(key);
    if (existing) duplicates.push({ source, canonical: existing });
    else canonical.set(key, source);
  }
  return { sources: [...canonical.values()], duplicates };
}
