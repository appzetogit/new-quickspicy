-- Who receives orders at a saved address, when not the account holder.
-- Null = the account holder. The number is the existing "phone".
ALTER TABLE "food_user_addresses" ADD COLUMN "contactName" VARCHAR(60);
