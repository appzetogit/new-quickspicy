-- Zones are flat: each city has its own zones and cohorts group them, no zones
-- inside zones. Every small zone becomes a zone of its own. Nothing else moves:
-- restaurants, riders, colours and cohort membership stay as they are.
--
-- Small zones that are switched on and whose own setting is blank used to
-- follow the zone they were inside; they now follow the platform. Checked on
-- staging before this ran: no zone with small zones had any setting of its own
-- (COD, online payment, dispatch mode, fees, surge, landing, offers), so
-- nothing a customer or rider sees changes.
--
-- The new zones overlap the zone they were inside until an admin redraws it;
-- a point in both is matched to the smaller one (findZoneForPoint), as before.

UPDATE "food_zones" SET "parentZoneId" = NULL, "updatedAt" = CURRENT_TIMESTAMP WHERE "parentZoneId" IS NOT NULL;
