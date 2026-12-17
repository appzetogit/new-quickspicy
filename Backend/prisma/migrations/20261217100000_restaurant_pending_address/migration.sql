-- The address typed with a proposed restaurant location (addressLine1, city,
-- ...), published with the new pin when an admin approves the move.
ALTER TABLE "food_restaurants" ADD COLUMN "pendingAddress" JSONB;
