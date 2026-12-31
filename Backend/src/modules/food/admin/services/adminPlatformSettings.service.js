import { dayRange } from '../../../../utils/timezone.js';
import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { loadOrderLimits } from '../../shared/orderLimits.js';

/**
 * Fee settings, referral settings and the safety/emergency inbox, extracted
 * from admin.service.js.
 *
 * The fee settings are the interesting one. `deliveryFeeRanges` was a Json
 * array on the settings document; it is the delivery_fee_bands table now, with
 * an EXCLUDE constraint that stops two bands covering the same distance. So
 * saving them is a replace of the child rows rather than an overwrite of a
 * column, and it shares a transaction with the settings write — a half-applied
 * save would price deliveries from a mix of the old and new ladders.
 */

const SAFETY_STATUSES = ['unread', 'read', 'urgent', 'resolved'];
const SAFETY_PRIORITIES = ['low', 'medium', 'high', 'critical'];

/** Band rows → the `{ min, max, fee, … }` shape the admin UI and pricing read. */
const toFeeRanges = (bands = []) =>
    bands.map((band) => ({
        id: band.id,
        min: Number(band.minDistanceKm),
        max: Number(band.maxDistanceKm),
        fee: Number(band.fee),
        feePerKm: Number(band.feePerKm),
        deliveryBoyBasePay: Number(band.deliveryBoyBasePay),
        deliveryBoyPerKm: Number(band.deliveryBoyPerKm),
    }));

/** Decimal columns → numbers, plus the legacy nested band array. */
const serializeFeeSettings = (doc) => {
    if (!doc) return null;
    const { deliveryFeeBands, ...rest } = doc;
    const num = (v) => (v === null || v === undefined ? null : Number(v));

    return {
        ...rest,
        deliveryFee: num(doc.deliveryFee),
        platformFee: num(doc.platformFee),
        quickDeliveryFee: num(doc.quickDeliveryFee),
        // GST is set per restaurant (31 Dec 2026); an old stored rate is ignored.
        gstRate: null,
        // GST is on food only (admin issue #28); an old stored rate is ignored.
        deliveryFeeGstRate: null,
        riderMinPayPerTrip: num(doc.riderMinPayPerTrip),
        codMaxOrderValue: num(doc.codMaxOrderValue),
        maxItemQuantity: doc.maxItemQuantity ?? null,
        deliveryDistanceMode: doc.deliveryDistanceMode || null,
        roadDistanceCapFactor: num(doc.roadDistanceCapFactor),
        deliveryFeeRanges: toFeeRanges(deliveryFeeBands),
    };
};

const FEE_INCLUDE = { deliveryFeeBands: { orderBy: { minDistanceKm: 'asc' } } };

/**
 * Fee settings for one zone, or the global default when no zone is given.
 *
 * A zone with no row of its own returns null rather than the global row: the
 * admin screen has to be able to tell "this zone overrides the default" from
 * "this zone inherits it", and handing back the global row would make every
 * zone look configured.
 */
export async function getFeeSettings(zoneId = null) {
    const scope = isId(zoneId) ? { zoneId: String(zoneId) } : { zoneId: null };
    const doc = await prisma.foodFeeSettings.findFirst({
        where: scope,
        orderBy: { createdAt: 'desc' },
        include: FEE_INCLUDE,
    });
    // Null rather than defaults: the admin screen must not imply a fee is
    // configured when none is.
    return { feeSettings: serializeFeeSettings(doc) };
}

/**
 * `null` clears a fee, `undefined` leaves it alone.
 *
 * The distinction is the whole point: an unset platform fee means it is not
 * charged, which is different from "this request did not mention it".
 */
const feeColumns = (body = {}, { isDefaultRow = false } = {}) => {
    const data = {};
    // The order limits apply to every zone, so only the default row holds them;
    // on a zone row they would look set and do nothing.
    if (isDefaultRow) {
        if (body.codMaxOrderValue === null) data.codMaxOrderValue = null;
        else if (body.codMaxOrderValue !== undefined) data.codMaxOrderValue = Number(body.codMaxOrderValue);
        if (body.maxItemQuantity !== undefined) data.maxItemQuantity = Number(body.maxItemQuantity);
    }
    for (const key of ['deliveryFee', 'platformFee', 'quickDeliveryFee', 'riderMinPayPerTrip']) {
        if (body[key] === null) data[key] = null;
        else if (body[key] !== undefined) data[key] = Number(body[key]);
    }
    // The delivery fee is never taxed (GST on food only), so saving clears any
    // rate left over from before.
    data.deliveryFeeGstRate = null;
    // Nor is there a zone-wide GST: each registered restaurant has its own.
    data.gstRate = null;

    // Which distance the fee is charged on, and the road-distance cap.
    if (body.deliveryDistanceMode !== undefined) data.deliveryDistanceMode = body.deliveryDistanceMode || null;
    if (body.roadDistanceCapFactor !== undefined) {
        data.roadDistanceCapFactor = body.roadDistanceCapFactor === null ? null : Number(body.roadDistanceCapFactor);
    }

    if (body.isActive !== undefined) data.isActive = Boolean(body.isActive);
    return data;
};

const bandRows = (ranges = []) =>
    ranges.map((range) => ({
        minDistanceKm: Number(range.min ?? range.minDistanceKm) || 0,
        maxDistanceKm: Number(range.max ?? range.maxDistanceKm) || 0,
        fee: Number(range.fee) || 0,
        feePerKm: Number(range.feePerKm) || 0,
        deliveryBoyBasePay: Number(range.deliveryBoyBasePay) || 0,
        deliveryBoyPerKm: Number(range.deliveryBoyPerKm) || 0,
    }));

/** Turn a band constraint violation into something an admin can act on. */
const asBandError = (error) => {
    const message = error?.message || '';
    if (/no_overlap/.test(message)) {
        return new ValidationError('Distance bands must not overlap');
    }
    if (/band_range_valid|band_fee_non_negative/.test(message)) {
        return new ValidationError('Each band needs a valid distance range and a non-negative fee');
    }
    return error;
};

export async function upsertFeeSettings(body = {}) {
    // Absent means the global default, which is what every existing caller
    // means and what the single pre-zone row already is.
    const zoneId = isId(body.zoneId) ? String(body.zoneId) : null;
    const data = feeColumns(body, { isDefaultRow: zoneId === null });
    const ranges = body.deliveryFeeRanges;

    try {
        const saved = await prisma.$transaction(async (tx) => {
            // Scoped: editing a zone must not overwrite the global row, which
            // is what a bare findFirst would have done once zone rows existed.
            const existing = await tx.foodFeeSettings.findFirst({
                where: { zoneId },
                orderBy: { createdAt: 'desc' },
            });

            // One settings row, edited in place — the Mongo version called this
            // the "single active doc pattern".
            const row = existing
                ? await tx.foodFeeSettings.update({ where: { id: existing.id }, data })
                : await tx.foodFeeSettings.create({ data: { isActive: body.isActive !== false, zoneId, ...data } });

            if (ranges !== undefined) {
                // Replaced wholesale, in the same transaction as the settings.
                // Bands have no stable identity for the admin to edit one by
                // one, and a partial apply would price from a mixed ladder.
                await tx.deliveryFeeBand.deleteMany({ where: { feeSettingsId: row.id } });
                const rows = bandRows(ranges);
                if (rows.length) {
                    await tx.deliveryFeeBand.createMany({
                        data: rows.map((band) => ({ ...band, feeSettingsId: row.id })),
                    });
                }
            }

            return tx.foodFeeSettings.findUnique({ where: { id: row.id }, include: FEE_INCLUDE });
        });

        return serializeFeeSettings(saved);
    } catch (error) {
        throw asBandError(error);
    }
}

/**
 * What the apps read from GET /fee-settings/public: the zone's row as before
 * (the app draws its fee explainer from the bands), plus the order limits in
 * force everywhere -- a COD limit that was never set comes back as the ₹2000
 * default, so the app never has to guess it.
 */
export async function getPublicFeeSettings(zoneId = null) {
    const [{ feeSettings }, limits] = await Promise.all([getFeeSettings(zoneId), loadOrderLimits()]);
    return { feeSettings: { ...(feeSettings || {}), ...limits } };
}

// ─── Referral settings ───────────────────────────────────────────────────────

const serializeReferralSettings = (doc) =>
    doc
        ? {
            ...doc,
            referralRewardUser: Number(doc.referralRewardUser),
            referralRewardDelivery: Number(doc.referralRewardDelivery),
            referralRewardReferee: Number(doc.referralRewardReferee ?? 0),
        }
        : null;

export async function getReferralSettings() {
    const doc = await prisma.foodReferralSettings.findFirst({
        where: { isActive: true },
        orderBy: { createdAt: 'desc' },
    });
    return { referralSettings: serializeReferralSettings(doc) };
}

export async function upsertReferralSettings(body = {}) {
    // Rewards and limits are money and quota, so a negative is clamped rather
    // than stored.
    const nonNegative = (value) => Math.max(0, Number(value) || 0);

    const data = {};
    if (body.referralRewardUser !== undefined) data.referralRewardUser = nonNegative(body.referralRewardUser);
    if (body.referralRewardDelivery !== undefined) {
        data.referralRewardDelivery = nonNegative(body.referralRewardDelivery);
    }
    if (body.referralRewardReferee !== undefined) data.referralRewardReferee = nonNegative(body.referralRewardReferee);
    if (body.referralLimitUser !== undefined) data.referralLimitUser = nonNegative(body.referralLimitUser);
    if (body.referralLimitDelivery !== undefined) {
        data.referralLimitDelivery = nonNegative(body.referralLimitDelivery);
    }
    if (body.referralLinkUser !== undefined) data.referralLinkUser = String(body.referralLinkUser || '').trim();
    if (body.referralLinkDelivery !== undefined) {
        data.referralLinkDelivery = String(body.referralLinkDelivery || '').trim();
    }
    if (body.isActive !== undefined) data.isActive = Boolean(body.isActive);

    const saved = await prisma.$transaction(async (tx) => {
        const existing = await tx.foodReferralSettings.findFirst({
            where: { isActive: true },
            orderBy: { createdAt: 'desc' },
        });

        if (existing) {
            if (!Object.keys(data).length) return existing;
            return tx.foodReferralSettings.update({ where: { id: existing.id }, data });
        }

        return tx.foodReferralSettings.create({ data: { isActive: body.isActive !== false, ...data } });
    });

    return serializeReferralSettings(saved);
}

// ─── Safety / emergency reports ──────────────────────────────────────────────

export async function getSafetyEmergencyReports(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 10, 1), 100);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const where = {};
    // From/to, as whole India days; the list had no date filter.
    const range = dayRange(query);
    if (range) where.createdAt = range;
    if (SAFETY_STATUSES.includes(String(query.status))) where.status = String(query.status);
    if (SAFETY_PRIORITIES.includes(String(query.priority))) where.priority = String(query.priority);

    if (query.search && String(query.search).trim()) {
        const contains = { contains: String(query.search).trim().slice(0, 120), mode: 'insensitive' };
        where.OR = [{ userName: contains }, { userEmail: contains }, { message: contains }];
    }

    const [safetyEmergencies, total] = await Promise.all([
        prisma.foodSafetyEmergencyReport.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit,
        }),
        prisma.foodSafetyEmergencyReport.count({ where }),
    ]);

    return {
        safetyEmergencies,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 },
    };
}

/** Apply one field to a report, returning null if it no longer exists. */
const updateSafetyReport = async (id, data) => {
    if (!isId(id)) throw new ValidationError('Invalid report id');

    const { count } = await prisma.foodSafetyEmergencyReport.updateMany({
        where: { id: String(id) },
        data,
    });
    if (!count) return null;

    return prisma.foodSafetyEmergencyReport.findUnique({ where: { id: String(id) } });
};

export async function updateSafetyEmergencyStatus(id, status) {
    const next = String(status);
    if (!SAFETY_STATUSES.includes(next)) throw new ValidationError('Invalid status');
    return updateSafetyReport(id, { status: next });
}

export async function updateSafetyEmergencyPriority(id, priority) {
    const next = String(priority);
    if (!SAFETY_PRIORITIES.includes(next)) throw new ValidationError('Invalid priority');
    return updateSafetyReport(id, { priority: next });
}

export async function deleteSafetyEmergencyReport(id) {
    if (!isId(id)) throw new ValidationError('Invalid report id');

    const report = await prisma.foodSafetyEmergencyReport.findUnique({ where: { id: String(id) } });
    if (!report) return null;

    await prisma.foodSafetyEmergencyReport.delete({ where: { id: String(id) } });
    return report;
}
