-- The restaurant's own pick of dishes for the home card's "Must Try" strip.
ALTER TABLE "food_items" ADD COLUMN IF NOT EXISTS "isMustTry" BOOLEAN NOT NULL DEFAULT false;
