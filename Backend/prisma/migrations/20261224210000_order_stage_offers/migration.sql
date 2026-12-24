-- Offers for a customer's first, second and third order. The second unlocks when
-- the first order is delivered, the third when the second is.
ALTER TABLE "food_offers"
  ADD COLUMN "orderStage" INTEGER,
  ADD COLUMN "unlockValidDays" INTEGER,
  ADD COLUMN "countRefundedOrders" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "unlockTitle" VARCHAR(120),
  ADD COLUMN "unlockMessage" VARCHAR(500),
  ADD COLUMN "unlockImage" VARCHAR(1000);
CREATE INDEX "food_offers_orderStage_idx" ON "food_offers" ("orderStage");

-- One row per customer and offer: the order that unlocked it, until when it
-- works, and whether the push went and the popup was seen.
CREATE TABLE "food_offer_unlocks" (
  "id" VARCHAR(24) NOT NULL DEFAULT encode(gen_random_bytes(12), 'hex'),
  "offerId" VARCHAR(24) NOT NULL,
  "userId" VARCHAR(24) NOT NULL,
  "stage" INTEGER NOT NULL,
  "orderId" VARCHAR(24),
  "unlockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3),
  "notifiedAt" TIMESTAMP(3),
  "seenAt" TIMESTAMP(3),
  CONSTRAINT "food_offer_unlocks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "food_offer_unlocks_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "food_offers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "food_offer_unlocks_userId_fkey" FOREIGN KEY ("userId") REFERENCES "food_users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "food_offer_unlocks_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "food_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "food_offer_unlocks_offerId_userId_key" ON "food_offer_unlocks" ("offerId", "userId");
CREATE INDEX "food_offer_unlocks_userId_idx" ON "food_offer_unlocks" ("userId");
CREATE INDEX "food_offer_unlocks_orderId_idx" ON "food_offer_unlocks" ("orderId");
