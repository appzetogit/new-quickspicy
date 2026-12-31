-- Wallet payment on/off per zone (ADM-06). NULL = on, as before.
-- Riders go offline by themselves at a set time (DA-02): HH:MM in India, or 'off'.
ALTER TABLE "food_zones"
  ADD COLUMN "walletPaymentEnabled" BOOLEAN,
  ADD COLUMN "riderAutoOfflineTime" VARCHAR(5);
ALTER TABLE "food_settings"
  ADD COLUMN "riderAutoOfflineTime" VARCHAR(5) NOT NULL DEFAULT '23:30';
ALTER TABLE "food_delivery_partners"
  ADD COLUMN "autoOfflineAt" TIMESTAMP(3);

-- The road a rider really took with each order (ADM-09).
ALTER TABLE "food_orders"
  ADD COLUMN "travelledKm" DECIMAL(8,2);
CREATE TABLE "food_order_route_points" (
  "id" BIGSERIAL NOT NULL,
  "orderId" VARCHAR(24) NOT NULL,
  "riderId" VARCHAR(24) NOT NULL,
  "lat" DOUBLE PRECISION NOT NULL,
  "lng" DOUBLE PRECISION NOT NULL,
  "at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "food_order_route_points_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "food_order_route_points_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "food_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "food_order_route_points_orderId_at_idx" ON "food_order_route_points" ("orderId", "at");
CREATE INDEX "food_order_route_points_at_idx" ON "food_order_route_points" ("at");
