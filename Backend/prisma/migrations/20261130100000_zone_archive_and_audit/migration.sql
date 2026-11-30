-- Deleting a zone archives it: the row stays, switched off, so past orders and
-- reports keep their zone. Zone and rider-zone changes are logged.

ALTER TABLE "food_zones" ADD COLUMN "deletedAt" TIMESTAMP(3);

CREATE TABLE "food_zone_audit_logs" (
    "id" VARCHAR(24) NOT NULL DEFAULT encode(gen_random_bytes(12), 'hex'),
    "zoneId" VARCHAR(24),
    "riderId" VARCHAR(24),
    "action" VARCHAR(32) NOT NULL,
    "adminId" VARCHAR(24),
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "food_zone_audit_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "food_zone_audit_logs_zoneId_createdAt_idx" ON "food_zone_audit_logs"("zoneId", "createdAt" DESC);
CREATE INDEX "food_zone_audit_logs_riderId_createdAt_idx" ON "food_zone_audit_logs"("riderId", "createdAt" DESC);
