-- Commission is added to the menu price instead of being taken from the restaurant.
-- Orders placed before this keep 0 here: theirs was taken from the restaurant.
ALTER TABLE "food_orders" ADD COLUMN "commissionOnTop" DECIMAL(14,2) NOT NULL DEFAULT 0;
ALTER TABLE "food_transactions" ADD COLUMN "commissionOnTop" DECIMAL(14,2) NOT NULL DEFAULT 0;
