-- Each zone has its own colour ('#RRGGBB') for maps, the zone list and the
-- rider form. Existing zones get the palette in order within their city
-- (oldest first), the same rule new zones follow (shared/zoneColors.js).

ALTER TABLE "food_zones" ADD COLUMN "color" VARCHAR(7);
ALTER TABLE "food_zones"
    ADD CONSTRAINT "food_zones_color_hex" CHECK ("color" IS NULL OR "color" ~ '^#[0-9A-F]{6}$');

WITH palette(i, c) AS (
    VALUES (0, '#FF6B00'), (1, '#2878D0'), (2, '#2E9D58'), (3, '#8755B5'), (4, '#E74C3C'),
           (5, '#0E9F9A'), (6, '#D4A017'), (7, '#D63384'), (8, '#4F46E5'), (9, '#6B8E23')
),
ranked AS (
    SELECT "id", (row_number() OVER (PARTITION BY coalesce("cityId", '') ORDER BY "createdAt", "id") - 1) % 10 AS i
    FROM "food_zones"
)
UPDATE "food_zones" z
SET "color" = p.c
FROM ranked r JOIN palette p ON p.i = r.i
WHERE z."id" = r."id" AND z."color" IS NULL;
