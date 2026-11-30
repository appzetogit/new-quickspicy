-- Cohorts come back as city groups of main zones (Cohort user stories, Dec 2026).
-- The cohorts retired on 26 Nov had no city; they are archived and their riders
-- released, so the new feature starts clean.

CREATE SEQUENCE IF NOT EXISTS "food_rider_cohort_code_seq";

ALTER TABLE "food_rider_cohorts" ADD COLUMN "code" VARCHAR(32);
ALTER TABLE "food_rider_cohorts" ADD COLUMN "cityId" VARCHAR(24);
ALTER TABLE "food_rider_cohorts" ADD COLUMN "deletedAt" TIMESTAMP(3);

UPDATE "food_rider_cohorts"
   SET "code" = 'RETIRED-' || "id",
       "isActive" = false,
       "deletedAt" = CURRENT_TIMESTAMP;

ALTER TABLE "food_rider_cohorts"
    ALTER COLUMN "code" SET DEFAULT ('CHT'::text || lpad((nextval('food_rider_cohort_code_seq'::regclass))::text, 3, '0'::text));
ALTER TABLE "food_rider_cohorts" ALTER COLUMN "code" SET NOT NULL;
ALTER SEQUENCE "food_rider_cohort_code_seq" OWNED BY "food_rider_cohorts"."code";

DROP INDEX IF EXISTS "food_rider_cohorts_name_key";
CREATE UNIQUE INDEX IF NOT EXISTS "food_rider_cohorts_code_key" ON "food_rider_cohorts"("code");
CREATE INDEX IF NOT EXISTS "food_rider_cohorts_cityId_deletedAt_idx" ON "food_rider_cohorts"("cityId", "deletedAt");
ALTER TABLE "food_rider_cohorts"
    ADD CONSTRAINT "food_rider_cohorts_cityId_fkey" FOREIGN KEY ("cityId") REFERENCES "food_cities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "food_rider_cohort_zones" (
    "zoneId" VARCHAR(24) NOT NULL,
    "cohortId" VARCHAR(24) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "food_rider_cohort_zones_pkey" PRIMARY KEY ("zoneId")
);
CREATE INDEX IF NOT EXISTS "food_rider_cohort_zones_cohortId_idx" ON "food_rider_cohort_zones"("cohortId");
ALTER TABLE "food_rider_cohort_zones"
    ADD CONSTRAINT "food_rider_cohort_zones_zoneId_fkey" FOREIGN KEY ("zoneId") REFERENCES "food_zones"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "food_rider_cohort_zones"
    ADD CONSTRAINT "food_rider_cohort_zones_cohortId_fkey" FOREIGN KEY ("cohortId") REFERENCES "food_rider_cohorts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Riders of the retired cohorts: nothing has read it since 26 Nov.
UPDATE "food_delivery_partners" SET "cohortId" = NULL WHERE "cohortId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "food_delivery_partners_cohortId_idx" ON "food_delivery_partners"("cohortId");

ALTER TABLE "food_orders" ADD COLUMN IF NOT EXISTS "cohortId" VARCHAR(24);
CREATE INDEX IF NOT EXISTS "food_orders_cohortId_idx" ON "food_orders"("cohortId");

ALTER TABLE "food_zone_audit_logs" ADD COLUMN IF NOT EXISTS "cohortId" VARCHAR(24);
CREATE INDEX IF NOT EXISTS "food_zone_audit_logs_cohortId_createdAt_idx" ON "food_zone_audit_logs"("cohortId", "createdAt" DESC);
