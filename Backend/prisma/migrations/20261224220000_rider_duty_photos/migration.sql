-- A rider's live photo when they go online, once a day (client CR-7).
ALTER TABLE "food_settings"
  ADD COLUMN "riderPhotoMode" VARCHAR(10) NOT NULL DEFAULT 'off',
  ADD COLUMN "riderPhotoKeepDays" INTEGER NOT NULL DEFAULT 90;

CREATE TABLE "food_rider_duty_photos" (
  "id" VARCHAR(24) NOT NULL DEFAULT encode(gen_random_bytes(12), 'hex'),
  "deliveryPartnerId" VARCHAR(24) NOT NULL,
  "sessionId" VARCHAR(24),
  "file" VARCHAR(200) NOT NULL,
  "takenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lat" DOUBLE PRECISION,
  "lng" DOUBLE PRECISION,
  CONSTRAINT "food_rider_duty_photos_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "food_rider_duty_photos_deliveryPartnerId_fkey" FOREIGN KEY ("deliveryPartnerId") REFERENCES "food_delivery_partners"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "food_rider_duty_photos_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "food_delivery_partner_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "food_rider_duty_photos_deliveryPartnerId_takenAt_idx" ON "food_rider_duty_photos" ("deliveryPartnerId", "takenAt" DESC);
CREATE INDEX "food_rider_duty_photos_sessionId_idx" ON "food_rider_duty_photos" ("sessionId");
CREATE INDEX "food_rider_duty_photos_takenAt_idx" ON "food_rider_duty_photos" ("takenAt");
