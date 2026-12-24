import {
  portalPageModule,
  portalCatalogueRequests,
  portalCatalogueFiles,
} from './portal-data-links';

it('resolves only the page-specific module declared by a loader', () => {
  const loader = `var p=window.location.pathname; app.REQUIRED.push(["modules/"+app.TEMPLATE]);`;
  expect(
    portalPageModule(
      loader,
      'https://stats.gov/regional/js/app.js',
      'https://stats.gov/regional/downloadzip.htm',
    ),
  ).toEqual(['https://stats.gov/regional/js/modules/downloadzip.js']);
  expect(
    portalPageModule('', 'https://stats.gov/app.js', 'https://stats.gov/data'),
  ).toEqual([]);
});

it('builds catalogue GETs from literal script parameters and observed select options', () => {
  const script = `$.ajax({url: '/catalogue?kind='+kind});`;
  const html = `<select id="kind"><option value="-1">select</option><option value="1">GDP</option></select>`;
  expect(
    portalCatalogueRequests(script, html, 'https://stats.gov/download'),
  ).toEqual(['https://stats.gov/catalogue?kind=1']);
  expect(
    portalCatalogueRequests(script, '', 'https://stats.gov/download'),
  ).toEqual([]);
});

it('expands an explicit archive template using catalogue fields without executing JavaScript', () => {
  const script = `var html='<a href="/regional/zip/'+e.Zip+'.zip">data</a>';`;
  expect(
    portalCatalogueFiles(
      script,
      { CSV: [{ Zip: 'AnnualGDP', TableDesc: 'Annual GDP by State' }] },
      'https://stats.gov/data',
    ),
  ).toEqual([
    {
      url: 'https://stats.gov/regional/zip/AnnualGDP.zip',
      label: 'AnnualGDP Annual GDP by State',
    },
  ]);
  expect(
    portalCatalogueFiles(
      script,
      { CSV: [{ Zip: '../../private' }] },
      'https://stats.gov/data',
    ),
  ).toEqual([]);
});
