import {
  entityGranularitySearchTerms,
  siteDataDiscoveryTargets,
  structuredDownloadSearchDomains,
  structuredDownloadSearchQuery,
} from './site-data-discovery-targets';

it('uses a planned archive directly without appending catalogue routes to its filename', () => {
  const url = 'https://apps.bea.gov/regional/zip/SAGDP.zip';
  expect(siteDataDiscoveryTargets(
    [{ websiteUrl: url }], [], new Set(['bea.gov']), new Set(),
  )).toEqual([url]);
});

it('reserves crawl roots for catalogues before parameter variants of one API', () => {
  const targets = siteDataDiscoveryTargets(
    [
      { websiteUrl: 'https://stats.example.org/itable/regional' },
      { websiteUrl: 'https://stats.example.org/regional/downloads' },
    ],
    [1, 2, 3].map((version) => ({
      url: `https://stats.example.org/api/data?version=${version}`,
      title: 'Regional GDP',
    })),
    new Set(['stats.example.org']),
    new Set(),
    3,
  );
  expect(targets).toContain('https://stats.example.org/regional/downloads');
  expect(targets.filter((url) => url.includes('/api/data'))).toHaveLength(1);
});

it('allows a new file search after extraction rejects an observed file, but deduplicates identical feedback', () => {
  const searched = new Set(['stats.example.org']);
  const sources = ['https://stats.example.org/regional'];
  const files = ['https://stats.example.org/national-gdp.xlsx'];
  const feedback = 'Downloaded file contains national quarterly data, not state annual data';
  expect(structuredDownloadSearchDomains(sources, files, searched, feedback))
    .toEqual(['stats.example.org']);
  expect(structuredDownloadSearchDomains(sources, files, searched, feedback))
    .toEqual([]);
  const query = structuredDownloadSearchQuery(
    'state GDP annual data', ['real GDP growth'], ['2000', '2025'], [], [feedback],
  );
  expect(query).toContain('not state annual data');
  expect(query).toContain('different dataset');
});

it('builds a bounded raw-file query from the requested metric scope', () => {
  const granularity = entityGranularitySearchTerms([
    '美国各州',
    'state-level annual GDP',
  ]);
  const query = structuredDownloadSearchQuery(
    '查找美国年度货物进出口数据',
    ['货物出口额', 'Goods Exports', '货物进口额', 'Goods Imports'],
    ['1980', '2025'],
    granularity,
  );
  expect(query).toContain('货物出口额');
  expect(query).toContain('Goods Imports');
  expect(query).toContain('1980 2025');
  expect(query).toContain('Excel XLSX CSV JSON');
  expect(query).toContain('按州');
  expect(query).toContain('state-by-state');
  expect(query.length).toBeLessThanOrEqual(1400);
});

it('performs raw-file search per source domain rather than skipping all sources for one unrelated file', () => {
  const searched = new Set<string>();
  expect(
    structuredDownloadSearchDomains(
      [
        'https://bea.gov/data/gdp-by-state',
        'https://stats.example.org/catalog',
        'https://www.bea.gov/data/gdp-by-state',
      ],
      ['https://stats.example.org/files/unrelated.csv'],
      searched,
    ),
  ).toEqual(['bea.gov']);
  expect(
    structuredDownloadSearchDomains(
      ['https://bea.gov/news'],
      [],
      searched,
    ),
  ).toEqual([]);
});

it('prioritizes model-planned pages and follows a document to its topical site directory', () => {
  const targets = siteDataDiscoveryTargets(
    [
      { websiteUrl: 'https://population.un.org/wup/downloads/' },
      { websiteUrl: 'https://data.un.org/' },
    ],
    [
      'https://population.un.org/wup/assets/Publications/summary.pdf#page=10',
      'https://untrusted.example/data.csv',
    ],
    new Set(['population.un.org', 'data.un.org']),
    new Set(),
    3,
  );

  expect(targets).toEqual([
    'https://population.un.org/wup/downloads/',
    'https://data.un.org/',
    'https://data.un.org/downloads',
  ]);
});

it('probes a topical download route from an official publication result', () => {
  const targets = siteDataDiscoveryTargets(
    [],
    ['https://population.un.org/wup/assets/Publications/summary.pdf#page=10'],
    new Set(['population.un.org']),
    new Set(),
  );
  expect(targets[0]).toBe('https://population.un.org/wup/downloads');
});

it('keeps download catalogues and document topic roots ahead of generic search hits', () => {
  const targets = siteDataDiscoveryTargets(
    [{ websiteUrl: 'https://stats.example.org/' }],
    [
      ...Array.from(
        { length: 10 },
        (_, i) => `https://stats.example.org/news/${i}`,
      ),
      'https://stats.example.org/urban/assets/Publications/summary.pdf',
    ],
    new Set(['stats.example.org']),
    new Set(),
    3,
  );
  expect(targets).toEqual([
    'https://stats.example.org/',
    'https://stats.example.org/news/0',
    'https://stats.example.org/news/1',
  ]);
});

it('keeps observed pages ahead of guessed catalogue routes', () => {
  const targets = siteDataDiscoveryTargets(
    [{ websiteUrl: 'https://apps.bea.gov/scb/' }],
    [
      'https://www.bea.gov/international-trade/',
      'https://apps.bea.gov/scb/article/2025/annual-trade',
    ],
    new Set(['bea.gov']),
    new Set(),
    4,
  );

  expect(targets).toEqual([
    'https://apps.bea.gov/scb/',
    'https://www.bea.gov/international-trade/',
    'https://apps.bea.gov/scb/article/2025/annual-trade',
    'https://apps.bea.gov/scb/downloads',
  ]);
});

it('prioritizes directly searchable data files and skips roots already visited', () => {
  const targets = siteDataDiscoveryTargets(
    [{ websiteUrl: 'https://stats.gov.cn/catalog/' }],
    [
      'https://stats.gov.cn/files/table.xlsx?download=1',
      'https://stats.gov.cn/report/overview',
    ],
    new Set(['stats.gov.cn']),
    new Set(['https://stats.gov.cn/catalog/']),
    2,
  );

  expect(targets).toEqual([
    'https://stats.gov.cn/files/table.xlsx?download=1',
    'https://stats.gov.cn/report/overview',
  ]);
});

it.each(['https://statistics.example.org', 'https://research.example.net'])(
  'prioritizes observed API entry points over homepages and guessed routes on %s',
  (origin) => {
    expect(
      siteDataDiscoveryTargets(
        [{ websiteUrl: origin }],
        [
          `${origin}/news`,
          `${origin}/developers`,
          `${origin}/api/observations`,
        ],
        new Set(),
        new Set(),
        2,
      ),
    ).toEqual([`${origin}/developers`, `${origin}/api/observations`]);
  },
);

it('reserves a root for an observed subject page when file and API hits fill the budget', () => {
  const host = 'https://stats.example.org';
  const topic = `${host}/data/series/12`;
  const files = ['a', 'b', 'c', 'd'].map((name) => `${host}/${name}.xlsx`);
  const targets = siteDataDiscoveryTargets(
    [{ websiteUrl: `${host}/developers` }],
    [
      ...files,
      { url: `${host}/data/archive`, title: 'Annual tables 2020' },
      { url: `${host}/data/home`, title: 'Solar archives' },
      { url: 'https://elsewhere.example/data', title: 'Solar generation' },
      { url: topic, title: 'Solar generation by region' },
    ],
    new Set(['stats.example.org']),
    new Set([files[0]]),
    3,
    { query: '太阳能发电量 1980-2020', terms: ['solar generation'] },
  );
  expect(targets).toEqual([topic, files[1], files[2]]);
});

it('rejects unsafe planned URLs and keeps subdomains inside an explicitly allowed domain', () => {
  const targets = siteDataDiscoveryTargets(
    [
      { websiteUrl: 'https://user:pass@stats.gov.cn/private' },
      { websiteUrl: 'https://api.stats.gov.cn/data/' },
      { websiteUrl: 'https://stats-gov.cn/' },
    ],
    [],
    new Set(['stats.gov.cn']),
    new Set(),
  );

  expect(targets).toEqual(['https://api.stats.gov.cn/data/']);
});
