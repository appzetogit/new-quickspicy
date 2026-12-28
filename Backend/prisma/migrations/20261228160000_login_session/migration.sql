-- Set only on what a customer creates while signed in without an OTP (admin,
-- Login Setup). That login sees rows carrying its own session id, nothing else.
ALTER TABLE "food_orders" ADD COLUMN "loginSession" VARCHAR(36);
ALTER TABLE "food_user_addresses" ADD COLUMN "loginSession" VARCHAR(36);
