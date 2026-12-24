-- Up to two offers on one order. "appliedOffers" keeps each offer's own part
-- (NULL on orders from before this, which have "couponCode" and "discount").
ALTER TYPE "DiscountType" ADD VALUE IF NOT EXISTS 'free_delivery';
ALTER TABLE "food_offers" ADD COLUMN "isExclusive" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "food_orders" ADD COLUMN "appliedOffers" JSONB;
ALTER TABLE "food_transactions" ADD COLUMN "appliedOffers" JSONB;
