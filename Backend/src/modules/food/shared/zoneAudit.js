import { prisma } from '../../../config/prisma.js';
import { isId } from '../../../utils/helpers.js';
import { logger } from '../../../utils/logger.js';

/**
 * The zone audit trail (FoodZoneAuditLog): zones created, changed and deleted,
 * riders moved between zones, and cohort changes, with the admin who did it.
 *
 * A failed log write is reported and swallowed. The change itself has already
 * happened, and refusing it after the fact would tell the admin it failed when
 * it did not.
 *
 * @param {{action: string, zoneId?: string|null, riderId?: string|null, cohortId?: string|null, adminId?: string|null,
 *          before?: object|null, after?: object|null}} entry
 * @param {object} [db] a transaction client, to log inside the same transaction
 */
export async function logZoneAudit(entry, db = prisma) {
    try {
        await db.foodZoneAuditLog.create({
            data: {
                action: String(entry.action).slice(0, 32),
                zoneId: isId(entry.zoneId) ? String(entry.zoneId) : null,
                riderId: isId(entry.riderId) ? String(entry.riderId) : null,
                cohortId: isId(entry.cohortId) ? String(entry.cohortId) : null,
                adminId: isId(entry.adminId) ? String(entry.adminId) : null,
                before: entry.before ?? undefined,
                after: entry.after ?? undefined,
            },
        });
    } catch (err) {
        logger.warn(`[ZoneAudit] could not log ${entry.action}: ${err?.message || err}`);
    }
}

/**
 * The fields of `next` whose value differs from `prev`, as { before, after }.
 * Values are compared as JSON, so a redrawn ring with the same points is not a
 * change. Returns null when nothing changed.
 */
export function changedFields(prev = {}, next = {}) {
    const before = {};
    const after = {};
    for (const [key, value] of Object.entries(next)) {
        if (JSON.stringify(prev[key] ?? null) !== JSON.stringify(value ?? null)) {
            before[key] = prev[key] ?? null;
            after[key] = value ?? null;
        }
    }
    return Object.keys(after).length ? { before, after } : null;
}
