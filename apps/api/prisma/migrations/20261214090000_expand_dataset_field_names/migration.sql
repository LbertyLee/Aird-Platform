-- Spreadsheet headers are retained as dataset record JSON keys and may exceed 128 chars.
DROP INDEX IF EXISTS "dataset_fields_field_name_idx";

ALTER TABLE "dataset_fields"
    ALTER COLUMN "field_name" TYPE TEXT,
    ALTER COLUMN "display_name" TYPE TEXT;

-- Hash supports equality lookups without PostgreSQL B-tree's per-entry size limit.
CREATE INDEX "dataset_fields_field_name_idx"
    ON "dataset_fields" USING HASH ("field_name");
