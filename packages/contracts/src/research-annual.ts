import { z } from 'zod';

export const annualMetricSchema = z.enum([
  'external_debt_stocks_usd',
  'gdp_current_usd',
  'gdp_per_capita',
  'gdp_real_growth',
  'population_total',
  'population_growth',
  'crude_birth_rate',
  'unemployment_rate',
  'cpi_inflation',
  'regional_gdp_current_cny',
  'regional_goods_trade_total',
  'regional_goods_trade_to_gdp',
  'regional_resident_population',
]);

export const annualRequirementsSchema = z
  .object({
    version: z.literal(1),
    entities: z
      .array(
        z.object({
          kind: z.enum(['country', 'region']),
          code: z.string().trim().min(1).max(24),
          name: z.string().trim().min(1).max(64),
        }),
      )
      .min(1)
      .max(20),
    years: z.array(z.number().int().min(1900).max(2199)).min(1).max(100),
    metrics: z
      .array(annualMetricSchema)
      .min(1)
      .max(annualMetricSchema.options.length),
    sourcePolicy: z.enum(['prefer', 'only']),
    sources: z.array(z.string().url().max(200)).max(8),
    documentRef: z
      .object({
        checksum: z.string().regex(/^[a-f0-9]{64}$/),
        paragraph: z.number().int().positive().optional(),
      })
      .optional(),
  })
  .refine(
    (scope) => scope.sourcePolicy !== 'only' || scope.sources.length > 0,
    {
      message: '限定来源时必须指定来源。',
    },
  );

export const annualCoverageSchema = z.object({
  status: z.enum(['complete', 'partial', 'unavailable']),
  expected: z.number().int().nonnegative(),
  verified: z.number().int().nonnegative(),
  cells: z.array(
    z.object({
      entity: z.string(),
      year: z.number(),
      metric: annualMetricSchema,
      status: z.enum([
        'verified',
        'missing',
        'pending_review',
        'conflict',
        'insufficient_inputs',
      ]),
      sourceUrls: z.array(z.string()),
      value: z.number().optional(),
      unit: z.string().optional(),
    }),
  ),
});

export const retrievalTraceSchema = z.object({
  stopReason: z.string(),
  rounds: z.array(
    z.object({
      round: z.number(),
      queries: z.array(z.object({ websiteUrl: z.string(), query: z.string() })),
      attempted: z.number(),
      failed: z.number(),
      hits: z.number(),
      verified: z.number().optional(),
      gaps: z.array(z.string()),
      actions: z
        .array(
          z.object({
            kind: z.enum([
              'cache',
              'api',
              'search',
              'navigate',
              'download',
              'ocr',
            ]),
            target: z.string(),
            status: z.string(),
          }),
        )
        .optional(),
    }),
  ),
});

export type AnnualMetric = z.infer<typeof annualMetricSchema>;
export type AnnualRequirements = z.infer<typeof annualRequirementsSchema>;
export type AnnualCoverage = z.infer<typeof annualCoverageSchema>;
export type RetrievalTrace = z.infer<typeof retrievalTraceSchema>;
export type RetrievalAction = NonNullable<
  RetrievalTrace['rounds'][number]['actions']
>[number];

const tableField = z.string().trim().min(1).max(160);
export const researchTableMappingSchema = z
  .object({
    sourceId: z.string().min(1).max(120),
    entityField: tableField.optional(),
    sheet: tableField.optional(),
    yearField: tableField.optional(),
    valueField: tableField.optional(),
    yearColumns: z
      .array(z.string().regex(/^(?:19|20|21)\d{2}年?$/))
      .min(1)
      .max(300)
      .optional(),
    label: tableField,
    unit: tableField,
  })
  .refine((mapping) => {
    const fields = mapping.yearColumns
      ? [mapping.entityField, ...mapping.yearColumns]
      : [mapping.entityField, mapping.yearField, mapping.valueField];
    if (
      mapping.yearColumns
        ? mapping.yearField || mapping.valueField
        : !mapping.yearField || !mapping.valueField
    )
      return false;
    const selected = fields.filter(Boolean);
    return new Set(selected).size === selected.length;
  });
export type ResearchTableMapping = z.infer<typeof researchTableMappingSchema>;

export const annualMetricLabels: Record<AnnualMetric, string> = {
  external_debt_stocks_usd: '外债存量总额（现价美元）',
  gdp_current_usd: '国内生产总值（现价美元）',
  gdp_per_capita: '人均国内生产总值（现价美元）',
  gdp_real_growth: '国内生产总值实际增长率',
  population_total: '总人口',
  population_growth: '人口增长率',
  crude_birth_rate: '粗出生率',
  unemployment_rate: '失业率（ILO 模型估计）',
  cpi_inflation: '居民消费价格年度涨幅',
  regional_gdp_current_cny: '地区生产总值（现价人民币）',
  regional_goods_trade_total: '货物进出口总额（境内目的地和货源地）',
  regional_goods_trade_to_gdp: '货物进出口总额占 GDP 比重',
  regional_resident_population: '年末常住人口',
};

export function annualMetricEntityKind(
  metric: AnnualMetric,
): 'region' | 'country' {
  return metric.startsWith('regional_') ? 'region' : 'country';
}
