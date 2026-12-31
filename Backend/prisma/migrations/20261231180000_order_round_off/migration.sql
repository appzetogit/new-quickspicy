-- Order totals are whole rupees, rounded down: the paise left off each bill.
ALTER TABLE "food_orders" ADD COLUMN "roundOff" DECIMAL(5,2) NOT NULL DEFAULT 0;
