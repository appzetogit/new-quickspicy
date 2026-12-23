-- Coupon limits, as in the old app: how many dishes per order and of one dish,
-- and which dishes or categories the coupon covers (both empty = every dish).
ALTER TABLE "food_offers" ADD COLUMN IF NOT EXISTS "maxDiscountedQuantity" INTEGER;
ALTER TABLE "food_offers" ADD COLUMN IF NOT EXISTS "maxQuantityPerDish" INTEGER;
ALTER TABLE "food_offers" ADD COLUMN IF NOT EXISTS "itemIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "food_offers" ADD COLUMN IF NOT EXISTS "categoryNames" TEXT[] DEFAULT ARRAY[]::TEXT[];
