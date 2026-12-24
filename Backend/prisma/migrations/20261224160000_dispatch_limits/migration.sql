-- How often a rider is asked for one order, the pause before asking again
-- (NULL = the accept window), and how near a rider must be to tap "Reached".
ALTER TABLE "food_settings"
  ADD COLUMN "maxRequestsPerRider" INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN "retryIntervalSeconds" INTEGER,
  ADD COLUMN "restaurantArrivalMeters" INTEGER NOT NULL DEFAULT 50,
  ADD COLUMN "customerArrivalMeters" INTEGER NOT NULL DEFAULT 50;
