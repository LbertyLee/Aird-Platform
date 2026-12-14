import type { AnnualMetric } from '@agent/contracts';

/** Explicit statistical contract: stock at year-end, never sum/mean of quarters. */
export const QEDS_EXTERNAL_DEBT = {
  code: 'DT.DOD.DECT.CD.AR.US', sourceId: '22', catalogCode: 'external_debt_stocks_usd',
  label: 'Gross external debt position, all sectors, all maturities, all instruments, USD',
  unit: '美元', periodSelection: 'Q4_year_end',
} as const;

export const WORLD_BANK_INDICATORS = [
  {
    code: 'PA.NUS.FCRF',
    catalogCode: 'official_exchange_rate',
    unit: '本币/美元',
    label: 'Official exchange rate (LCU per US$, period average)',
    pattern: /^PA\.NUS\.FCRF$/i,
  },
  {
    code: 'DT.DOD.DECT.CD',
    catalogCode: 'external_debt_stocks_usd',
    unit: '美元',
    label: 'External debt stocks, total (DOD, current US$)',
    pattern:
      /DT\.DOD\.DECT\.CD\b|外债(?:存量|余额)?(?:总量|总额|规模)|外债存量|外债余额|external debt stocks,?\s+total/i,
  },
  {
    code: 'SP.DYN.CBRT.IN',
    catalogCode: 'crude_birth_rate',
    unit: '‰',
    label: 'Birth rate, crude (per 1,000 people)',
    pattern: /出生率|birth rate/i,
  },
  {
    code: 'SP.POP.GROW',
    catalogCode: 'population_growth',
    unit: '%',
    label: 'Population growth (annual %)',
    pattern: /人口增长率|population growth/i,
  },
  {
    code: 'NY.GDP.PCAP.CD',
    catalogCode: 'gdp_per_capita',
    unit: '美元/人',
    label: 'GDP per capita (current US$)',
    pattern:
      /人均\s*(gdp|国内生产总值)|gdp\s*per\s*capita|per[\s-]+capita\s+gdp/i,
  },
  {
    code: 'NY.GDP.MKTP.KD.ZG',
    catalogCode: 'gdp_real_growth',
    unit: '%',
    label: 'GDP growth (annual %)',
    pattern:
      /(?:gdp|国内生产总值).{0,8}(?:增长|增速|growth)|(?:growth).{0,8}gdp/i,
  },
  {
    code: 'NY.GDP.MKTP.CD',
    catalogCode: 'gdp_current_usd',
    unit: '美元',
    label: 'GDP (current US$)',
    pattern: /\bgdp\b|国内生产总值|gross domestic product/i,
  },
  {
    code: 'SP.POP.TOTL',
    catalogCode: 'population_total',
    unit: '人',
    label: 'Population, total',
    pattern: /人口|population/i,
  },
  {
    code: 'SL.UEM.TOTL.ZS',
    catalogCode: 'unemployment_rate',
    unit: '%',
    label: 'Unemployment, total (% of total labor force)',
    pattern: /失业率|unemployment/i,
  },
  {
    code: 'FP.CPI.TOTL.ZG',
    catalogCode: 'cpi_inflation',
    unit: '%',
    label: 'Inflation, consumer prices (annual %)',
    pattern: /通货膨胀|cpi|inflation/i,
  },
] as const;

export function worldBankAnnualIndicator(metric: AnnualMetric) {
  return WORLD_BANK_INDICATORS.find((item) => item.catalogCode === metric);
}
