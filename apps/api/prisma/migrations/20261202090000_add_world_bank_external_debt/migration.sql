BEGIN;
LOCK TABLE "indicators" IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO "indicators" ("id", "code", "name", "definition", "unit", "category", "source", "updated_at")
SELECT 'wb_external_debt_stocks_usd', 'external_debt_stocks_usd', '外债存量总额',
       '世界银行 DT.DOD.DECT.CD，按现价美元计的外债存量总额。', '美元', '国际收支', '世界银行', CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM "indicators" WHERE "code" = 'external_debt_stocks_usd' AND "deleted_at" IS NULL
)
ON CONFLICT DO NOTHING;

INSERT INTO "indicator_aliases" ("id", "indicator_id", "alias")
SELECT 'wb_debt_alias_' || md5(i.id || ':' || a.alias), i.id, a.alias
FROM "indicators" i
CROSS JOIN (VALUES ('外债总量'), ('外债总额'), ('外债余额'), ('DT.DOD.DECT.CD')) a(alias)
WHERE i.code = 'external_debt_stocks_usd' AND i.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "indicator_aliases" existing WHERE existing.indicator_id = i.id AND existing.alias = a.alias
  );
COMMIT;
