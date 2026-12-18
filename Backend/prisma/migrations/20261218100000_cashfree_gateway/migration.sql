-- Cashfree next to Razorpay: which gateway took an order's online part and a
-- rider's cash deposit. Existing rows were all Razorpay.
ALTER TABLE "food_orders" ADD COLUMN "paymentGateway" VARCHAR(16) NOT NULL DEFAULT 'razorpay';
ALTER TABLE "food_delivery_cash_deposits" ADD COLUMN "gateway" VARCHAR(16) NOT NULL DEFAULT 'razorpay';
