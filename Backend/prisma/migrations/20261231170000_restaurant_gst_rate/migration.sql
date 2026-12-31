-- GST is set per restaurant, not per zone. NULL = no GST on its orders.
ALTER TABLE "food_restaurants" ADD COLUMN "gstRate" DECIMAL(5,2);
-- The rate an order was charged, so its invoice keeps it when the restaurant's changes.
ALTER TABLE "food_orders" ADD COLUMN "gstRate" DECIMAL(5,2);
