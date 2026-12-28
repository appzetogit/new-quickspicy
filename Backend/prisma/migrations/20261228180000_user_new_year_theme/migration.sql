-- The customer app's New Year theme ('newyear' in userAppTheme) and the colour it paints the app with.
ALTER TABLE "food_business_settings" ADD COLUMN IF NOT EXISTS "userNewYearColor" TEXT NOT NULL DEFAULT '#5B21B6';
