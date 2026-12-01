-- Restaurants with no zone that sit inside an active zone get that zone (the
-- smallest one, if more than one covers them). From now on saving a zone does
-- this for restaurants inside it; this catches the ones already there.
UPDATE "food_restaurants" r
SET "zoneId" = pick."zid", "updatedAt" = now()
FROM (
    SELECT r2."id" AS "rid",
           (SELECT z."id" FROM "food_zones" z
            WHERE z."isActive" = true AND z."deletedAt" IS NULL AND z."boundary" IS NOT NULL
              AND ST_Contains(z."boundary"::geometry, ST_SetSRID(ST_MakePoint(r2."longitude", r2."latitude"), 4326))
            ORDER BY ST_Area(z."boundary"::geometry) ASC
            LIMIT 1) AS "zid"
    FROM "food_restaurants" r2
    WHERE r2."zoneId" IS NULL AND r2."deletedAt" IS NULL
      AND r2."latitude" IS NOT NULL AND r2."longitude" IS NOT NULL
) pick
WHERE r."id" = pick."rid" AND pick."zid" IS NOT NULL;
