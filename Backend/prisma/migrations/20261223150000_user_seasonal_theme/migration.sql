-- The customer app's seasonal theme, chosen by the admin: 'default' or 'christmas',
-- and the red the Christmas theme paints the app with.
ALTER TABLE "food_business_settings" ADD COLUMN IF NOT EXISTS "userAppTheme" TEXT NOT NULL DEFAULT 'default';
ALTER TABLE "food_business_settings" ADD COLUMN IF NOT EXISTS "userChristmasColor" TEXT NOT NULL DEFAULT '#C8102E';
