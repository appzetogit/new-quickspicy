import { panRegex, aadharRegex, drivingLicenseRegex } from '../../delivery/validators/delivery.validator.js';
import { uploadImageBuffer } from '../../../../services/cloudinary.service.js';
import { dutyPhotosOfSessions, removeRiderDutyPhotos } from '../../delivery/services/riderDutyPhoto.service.js';
import { prisma } from '../../../../config/prisma.js';
import { BRAND_IMAGE_URL } from '../../../../config/brand.js';
import { isId, riderDisplayId, searchTerm } from '../../../../utils/helpers.js';
import { NotFoundError, ValidationError } from '../../../../core/auth/errors.js';
import { logger } from '../../../../utils/logger.js';
import { notifyApplicationDecision } from './decisionNotify.js';
import { logRiderZoneChange, resolveRiderZones, sameCity } from './adminRiderCohort.service.js';
import { assertNoActiveOrderForZoneChange } from '../../shared/riderActiveOrder.js';
import { resolveRiderCohort, logRiderCohortChange, riderAssignmentOf, cohortLabels, saveRider, tellRiderAreaChanged } from './cohort.service.js';
import { resolveRiderCity } from './adminCity.service.js';
import { riderInScope } from '../../../../core/roles/adminScope.context.js';
import { zoneFamilyIds } from '../../shared/zoneHierarchy.js';
import { pageOf, resolveDayWindow } from './reportDays.js';
import { riderGpsFreshSince } from '../../shared/riderServiceArea.js';
import { approvedChangeByRider } from '../../orders/services/changeCredit.service.js';
import { computeRiderPocket, getRiderSettledPayouts } from '../../delivery/services/deliveryFinance.service.js';

/**
 * The admin delivery-partner list and its money summary, extracted from
 * admin.service.js.
 *
 * The summary was six Mongo aggregations fanned out per page. They are six
 * groupBy calls now, which is the same shape but typed — and the two that
 * matter (earnings and cash collected) group on dispatchDeliveryPartnerId,
 * which is what the order column is actually called.
 */

const num = (value) => Number(value || 0);
const toFiniteNumber = (value) => {
    const n = typeof value === 'number' ? value : parseFloat(String(value));
    return Number.isFinite(n) ? n : null;
};

const emptyStats = () => ({
    totalEarning: 0,
    cashCollected: 0,
    totalDeposited: 0,
    bonus: 0,
    totalWithdrawn: 0,
    pendingWithdrawal: 0,
    totalOrders: 0,
});

/**
 * Per-partner money summary for a page of riders.
 *
 * Six grouped queries rather than six per rider — the list shows up to a
 * thousand at a time.
 */
export async function getBulkDeliveryPartnerStats(partnerIds) {
    const ids = (partnerIds || []).map(String).filter(Boolean);
    if (!ids.length) return new Map();

    const deliveredByPartner = {
        dispatchDeliveryPartnerId: { in: ids },
        orderStatus: 'delivered',
    };

    const [earnings, cash, deposits, bonuses, withdrawals, settled, wallets] = await Promise.all([
        // Earnings and the delivered-order count come from one grouping.
        prisma.foodOrder.groupBy({
            by: ['dispatchDeliveryPartnerId'],
            where: deliveredByPartner,
            _sum: { riderEarning: true },
            _count: { _all: true },
        }),
        // Cash the rider physically holds: COD orders they delivered, less any
        // part the customer paid from their wallet when ordering.
        prisma.foodOrder.groupBy({
            by: ['dispatchDeliveryPartnerId'],
            where: { ...deliveredByPartner, paymentMethod: 'cash' },
            _sum: { total: true, walletAmount: true, onlineAmount: true },
        }),
        prisma.foodDeliveryCashDeposit.groupBy({
            by: ['deliveryPartnerId'],
            where: { deliveryPartnerId: { in: ids }, status: 'Completed' },
            _sum: { amount: true },
        }),
        prisma.deliveryBonusTransaction.groupBy({
            by: ['deliveryPartnerId'],
            where: { deliveryPartnerId: { in: ids } },
            _sum: { amount: true },
        }),
        // Approved and pending are summed separately, so one grouping by both.
        prisma.foodDeliveryWithdrawal.groupBy({
            by: ['deliveryPartnerId', 'status'],
            where: { deliveryPartnerId: { in: ids }, status: { in: ['approved', 'pending'] } },
            _sum: { amount: true },
        }),
        getRiderSettledPayouts(ids),
        prisma.wallet.findMany({
            where: { entityType: 'deliveryBoy', entityId: { in: ids } },
            select: { entityId: true, balance: true, lockedAmount: true, totalSettled: true },
        }),
    ]);
    const walletBy = new Map(wallets.map((w) => [String(w.entityId), w]));

    const statsMap = new Map(ids.map((id) => [id, emptyStats()]));
    const at = (id) => statsMap.get(String(id));

    for (const row of earnings) {
        const stats = at(row.dispatchDeliveryPartnerId);
        if (!stats) continue;
        stats.totalEarning = num(row._sum.riderEarning);
        stats.totalOrders = row._count._all;
    }
    for (const row of cash) {
        const stats = at(row.dispatchDeliveryPartnerId);
        if (stats) {
            stats.cashCollected = Math.max(0,
                num(row._sum.total) - num(row._sum.walletAmount) - num(row._sum.onlineAmount));
        }
    }
    // Change kept for customers (approved change-to-wallet) is cash held too.
    for (const [id, amount] of await approvedChangeByRider(ids)) {
        const stats = at(id);
        if (stats) stats.cashCollected += amount;
    }
    for (const row of deposits) {
        const stats = at(row.deliveryPartnerId);
        if (stats) stats.totalDeposited = num(row._sum.amount);
    }
    for (const row of bonuses) {
        const stats = at(row.deliveryPartnerId);
        if (stats) stats.bonus = num(row._sum.amount);
    }
    for (const row of withdrawals) {
        const stats = at(row.deliveryPartnerId);
        if (!stats) continue;
        if (row.status === 'approved') stats.totalWithdrawn = num(row._sum.amount);
        if (row.status === 'pending') stats.pendingWithdrawal = num(row._sum.amount);
    }

    for (const [id, stats] of statsMap) {
        // What the rider can still withdraw: the same figure their app shows.
        const wallet = walletBy.get(id);
        const pocket = computeRiderPocket({
            earned: stats.totalEarning,
            bonus: stats.bonus,
            approvedWithdrawals: stats.totalWithdrawn,
            settledPayouts: settled.get(id) || 0,
            pending: stats.pendingWithdrawal,
            walletBalance: Number(wallet?.balance) || 0,
            walletLocked: Number(wallet?.lockedAmount) || 0,
            walletTotalSettled: Number(wallet?.totalSettled) || 0,
        });
        stats.pocketBalance = pocket.pocketBalance;
        stats.totalWithdrawn = pocket.totalWithdrawn;
        // Cash they collected on our behalf and have not yet handed in.
        stats.cashInHand = stats.cashCollected - stats.totalDeposited;
    }

    return statsMap;
}

/**
 * A rider's identity documents, in the shape the admin screens already read.
 *
 * Both the rider popup and the join-request review have had a Documents
 * section all along -- number, photo and a link per document -- and neither has
 * ever rendered anything, because this file returned none of those columns.
 * `viewDetails.documents` was always undefined, so the whole block was skipped
 * in silence. On the join-request screen that meant approving an application
 * without being able to see what was submitted.
 *
 * Returns null when nothing was supplied, so the section stays hidden rather
 * than appearing empty; each document is likewise omitted unless it has a
 * number or a file.
 *
 * No expiry date. The licence block reads one, but nothing in the system
 * collects it, so a column would only ever be null -- and the UI guards every
 * field separately, so leaving it out renders nothing rather than breaking.
 */
const serializeDocuments = (doc) => {
    const entry = (number, file) => {
        const n = String(number || '').trim();
        const d = String(file || '').trim();
        if (!n && !d) return undefined;
        return { ...(n ? { number: n } : {}), ...(d ? { document: d } : {}) };
    };

    const named = {
        aadhar: entry(doc.aadharNumber, doc.aadharPhoto),
        pan: entry(doc.panNumber, doc.panPhoto),
        drivingLicense: entry(doc.drivingLicenseNumber, doc.drivingLicensePhoto),
    };

    // Files uploaded against admin-defined registration fields. Kept under
    // their own key so a custom field named "pan" cannot shadow the real one.
    const custom =
        doc.customDocuments && typeof doc.customDocuments === 'object'
            ? Object.entries(doc.customDocuments)
                  .filter(([, url]) => String(url || '').trim())
                  .map(([key, url]) => ({ key, document: String(url) }))
            : [];

    const present = Object.fromEntries(
        Object.entries(named).filter(([, value]) => value !== undefined),
    );
    if (!Object.keys(present).length && !custom.length) return null;

    return { ...present, ...(custom.length ? { custom } : {}) };
};

/** Bank details sit under documents because that is where the dialogs read them. */
const withBankDetails = (documents, doc) => {
    const bank = {
        accountHolderName: doc.bankAccountHolderName || '',
        accountNumber: doc.bankAccountNumber || '',
        ifscCode: doc.bankIfscCode || '',
        bankName: doc.bankName || '',
    };
    if (!Object.values(bank).some(Boolean)) return documents;
    return { ...(documents || {}), bankDetails: bank };
};

const partnerZone = { zone: { select: { name: true } } };

const serializePartner = (doc, stats = {}, sl = 0, cohort = null) => {
    const lastLat = toFiniteNumber(doc.lastLat);
    const lastLng = toFiniteNumber(doc.lastLng);

    return {
        _id: doc.id,
        id: doc.id,
        sl,
        name: doc.name || '',
        email: doc.email || '',
        phone: doc.phone || '',
        deliveryId: riderDisplayId(doc.id),
        zone: doc.zone?.name || cohort?.name || doc.city || doc.state || doc.address || '',
        zoneId: doc.zoneId || null,
        zoneName: doc.zone?.name || '',
        serviceZoneIds: doc.serviceZoneIds || [],
        /// The rider's cohort (a group of main zones), or null.
        cohortId: doc.cohortId || null,
        cohortName: cohort?.name || '',
        cohortZones: cohort?.zones || [],
        /// 'gig' (paid per order) | 'salaried'.
        payType: doc.payType || 'gig',
        city: doc.city || '',
        vehicleType: doc.vehicleType || '',
        vehicleName: doc.vehicleName || '',
        vehicleNumber: doc.vehicleNumber || '',
        bankAccountHolderName: doc.bankAccountHolderName || '',
        bankAccountNumber: doc.bankAccountNumber || '',
        bankIfscCode: doc.bankIfscCode || '',
        bankName: doc.bankName || '',
        upiId: doc.upiId || '',
        status: doc.status,
        isBlocked: doc.status === 'deactivated',
        // Why the rider was blocked; null unless they are.
        banReason: doc.status === 'deactivated' ? doc.banReason || null : null,
        bannedAt: doc.status === 'deactivated' ? doc.bannedAt || null : null,
        availabilityStatus: doc.availabilityStatus || 'offline',
        isOnline: doc.availabilityStatus === 'online',
        lastLocation:
            lastLat !== null && lastLng !== null
                ? {
                    lat: lastLat,
                    lng: lastLng,
                    latitude: lastLat,
                    longitude: lastLng,
                    timestamp: doc.lastLocationAt ? new Date(doc.lastLocationAt).getTime() : null,
                }
                : null,
        lastLat,
        lastLng,
        lastLocationAt: doc.lastLocationAt || null,
        // Whether this rider can actually be sent an order offer.
        //
        // A rider with no push token is invisible to dispatch no matter how
        // online they look, and nothing surfaced that: five of six online riders
        // sat unreachable for hours while the list showed them green.
        hasPushToken:
            (doc.fcmTokenMobile || []).length > 0 || (doc.fcmTokens || []).length > 0,
        // Signed per response by the media middleware, so these urls expire.
        documents: withBankDetails(serializeDocuments(doc), doc),
        // The rest of what the registration form collects, in the nested shapes
        // the admin detail dialogs (rider list + join requests) render. Flat
        // columns above stay for the list/edit screens.
        countryCode: doc.countryCode || '',
        address: doc.address || '',
        state: doc.state || '',
        location:
            doc.address || doc.city || doc.state
                ? { addressLine1: doc.address || '', city: doc.city || '', state: doc.state || '' }
                : null,
        vehicle:
            doc.vehicleType || doc.vehicleName || doc.vehicleNumber
                ? { type: doc.vehicleType || '', model: doc.vehicleName || '', number: doc.vehicleNumber || '' }
                : null,
        upiQrCode: doc.upiQrCode || null,
        customFields: doc.customFields && typeof doc.customFields === 'object' ? doc.customFields : {},
        referralCode: doc.referralCode || '',
        referredById: doc.referredById || null,
        rejectionReason: doc.rejectionReason || null,
        approvedAt: doc.approvedAt || null,
        createdAt: doc.createdAt || null,
        profilePhoto: doc.profilePhoto || null,
        profileImage: doc.profilePhoto ? { url: doc.profilePhoto } : null,
        totalOrders: stats.totalOrders || 0,
        pocketBalance: stats.pocketBalance || 0,
        cashInHand: stats.cashInHand || 0,
        totalEarning: stats.totalEarning || 0,
        bonus: stats.bonus || 0,
        totalWithdrawn: stats.totalWithdrawn || 0,
        pendingWithdrawal: stats.pendingWithdrawal || 0,
    };
};

const searchWhere = (search) => {
    const term = searchTerm(search);
    if (!term) return {};
    const contains = { contains: term, mode: 'insensitive' };
    return {
        OR: [
            { name: contains }, { phone: contains }, { email: contains },
            { city: contains }, { state: contains },
        ],
    };
};

export async function getDeliveryPartners(query = {}) {
    const limit = Math.max(1, Math.min(1000, Number(query.limit) || 100));
    const page = Math.max(1, Number(query.page) || 1);
    const skip = (page - 1) * limit;

    // Blocked riders stay in the list (with a badge) so they can be unblocked.
    const statusFilter = { active: 'approved', blocked: 'deactivated' }[String(query.status || '')];
    const where = {
        status: statusFilter || { in: ['approved', 'deactivated'] },
        ...(isId(query.zoneId) ? { zoneId: String(query.zoneId) } : {}),
        ...(['gig', 'salaried'].includes(String(query.payType || '')) ? { payType: String(query.payType) } : {}),
        ...searchWhere(query.search),
        // ?online=true: the riders dispatch would consider -- online, with a
        // GPS fix it still trusts. Zone is not required: most riders have none.
        ...(String(query.online) === 'true'
            ? { availabilityStatus: 'online', lastLat: { not: null }, lastLng: { not: null }, lastLocationAt: { gt: riderGpsFreshSince() } }
            : {}),
    };

    const [list, total] = await Promise.all([
        prisma.foodDeliveryPartner.findMany({
            where,
            include: partnerZone,
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit,
        }),
        prisma.foodDeliveryPartner.count({ where }),
    ]);

    const [statsMap, cohorts] = await Promise.all([
        getBulkDeliveryPartnerStats(list.map((p) => p.id)),
        cohortLabels(list.map((p) => p.cohortId)),
    ]);

    return {
        deliveryPartners: list.map((doc, index) =>
            serializePartner(doc, statsMap.get(doc.id) || {}, skip + index + 1, cohorts.get(doc.cohortId))
        ),
        pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 },
    };
}

// Statuses where a rider is still heading to the restaurant, and where the food
// is on the bike. Everything else (delivered, cancelled) frees the rider.
const TO_PICKUP_STATUSES = ['created', 'confirmed', 'preparing', 'ready_for_pickup', 'reached_pickup'];
const TO_DROP_STATUSES = ['picked_up', 'reached_drop'];

/**
 * What each rider is doing right now, for the live tracking map: which order
 * they hold, whether they are heading to the restaurant or the customer, and
 * where that is. A rider with no row here is vacant.
 *
 * "assigned" is an offer the rider has not accepted yet; it is reported so the
 * planning team can see the order is waiting on that rider.
 */
export async function getRiderActiveOrders() {
    const orders = await prisma.foodOrder.findMany({
        where: {
            dispatchDeliveryPartnerId: { not: null },
            dispatchStatus: { in: ['assigned', 'accepted'] },
            orderStatus: { in: [...TO_PICKUP_STATUSES, ...TO_DROP_STATUSES] },
        },
        select: {
            id: true,
            order_id: true,
            orderStatus: true,
            dispatchStatus: true,
            dispatchDeliveryPartnerId: true,
            dispatchAcceptedAt: true,
            addrStreet: true,
            addrCity: true,
            addrLat: true,
            addrLng: true,
            customerName: true,
            user: { select: { name: true } },
            restaurant: {
                select: { restaurantName: true, area: true, formattedAddress: true, latitude: true, longitude: true },
            },
        },
        orderBy: { createdAt: 'asc' },
    });

    return orders.map((order) => {
        const toDrop = TO_DROP_STATUSES.includes(order.orderStatus);
        const restaurant = order.restaurant || {};
        const pickup = {
            name: restaurant.restaurantName || 'Restaurant',
            area: restaurant.area || restaurant.formattedAddress || '',
            lat: toFiniteNumber(restaurant.latitude),
            lng: toFiniteNumber(restaurant.longitude),
        };
        const customerName = String(order.customerName || order.user?.name || '').trim();
        const drop = {
            name: customerName || 'Customer',
            area: [order.addrStreet, order.addrCity].filter(Boolean).join(', '),
            lat: toFiniteNumber(order.addrLat),
            lng: toFiniteNumber(order.addrLng),
        };
        return {
            riderId: order.dispatchDeliveryPartnerId,
            orderId: order.id,
            orderNumber: order.order_id || order.id,
            orderStatus: order.orderStatus,
            accepted: order.dispatchStatus === 'accepted',
            stage: toDrop ? 'to_drop' : 'to_pickup',
            customerName,
            pickup,
            drop,
            destination: toDrop ? drop : pickup,
        };
    });
}

export async function getDeliveryPartnerById(id) {
    if (!isId(id)) return null;

    const doc = await prisma.foodDeliveryPartner.findUnique({
        where: { id: String(id) },
        include: { ...partnerZone, referredBy: { select: { id: true, name: true, phone: true } } },
    });
    if (!doc) return null;

    const stats = (await getBulkDeliveryPartnerStats([doc.id])).get(doc.id) || {};
    // The referral code entered at sign-up, shown as the referring rider.
    const referredBy = doc.referredBy
        ? { id: doc.referredBy.id, name: doc.referredBy.name || '', phone: doc.referredBy.phone || '' }
        : null;
    const cohort = (await cohortLabels([doc.cohortId])).get(doc.cohortId);
    return { ...serializePartner(doc, stats, 1, cohort), referredBy };
}

/**
 * Applications that are not yet approved.
 *
 * Returns `{ requests }` with no pagination wrapper, and reports a rejected
 * application as 'denied' — both are what the admin screen reads.
 */
/**
 * A rider's shift history: when they went online, when they went offline, and
 * how long each stretch lasted.
 *
 * availabilityStatus on the partner row is only the current state and is
 * overwritten in place, so before the duty log there was no way to answer
 * "when was this rider actually working".
 */
export async function getDeliveryPartnerSessions(id, query = {}) {
    if (!isId(id)) throw new ValidationError('Delivery partner not found');

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));

    const from = query.from ? new Date(query.from) : null;
    const to = query.to ? new Date(query.to) : null;
    const validFrom = from && !Number.isNaN(from.getTime()) ? from : null;
    const validTo = to && !Number.isNaN(to.getTime()) ? to : null;

    // Overlap, not containment: a shift that started before the window and ran
    // into it still belongs in the answer.
    const where = {
        deliveryPartnerId: String(id),
        ...(validTo ? { wentOnlineAt: { lte: validTo } } : {}),
        ...(validFrom
            ? { OR: [{ wentOfflineAt: null }, { wentOfflineAt: { gte: validFrom } }] }
            : {}),
    };

    const [rows, total] = await Promise.all([
        prisma.foodDeliveryPartnerSession.findMany({
            where,
            orderBy: { wentOnlineAt: 'desc' },
            skip: (page - 1) * limit,
            take: limit,
        }),
        prisma.foodDeliveryPartnerSession.count({ where }),
    ]);

    const now = Date.now();
    const photos = await dutyPhotosOfSessions(rows.map((row) => row.id));
    const sessions = rows.map((row) => toDutySession(row, photos, now));

    // Totals are over the whole matching range, not the page.
    //
    // These used to be summed from `sessions`, which is one page of rows, so
    // the shift count was the real total while the hours beside it were only
    // the newest fifty -- two numbers in the same summary counting different
    // things. A rider with more history than that under-reported their hours
    // silently.
    const [closedAgg, openSessions, latest] = await Promise.all([
        prisma.foodDeliveryPartnerSession.aggregate({
            where: { ...where, wentOfflineAt: { not: null } },
            _sum: { durationMinutes: true },
        }),
        // An open shift has no durationMinutes yet, so the aggregate above
        // cannot see it. The time so far still counts.
        prisma.foodDeliveryPartnerSession.findMany({
            where: { ...where, wentOfflineAt: null },
            select: { wentOnlineAt: true },
        }),
        prisma.foodDeliveryPartnerSession.findFirst({
            where: { deliveryPartnerId: String(id) },
            orderBy: { wentOnlineAt: 'desc' },
            select: { wentOnlineAt: true, wentOfflineAt: true },
        }),
    ]);

    const openMinutes = openSessions.reduce(
        (sum, session) =>
            sum + Math.max(0, Math.round((now - new Date(session.wentOnlineAt).getTime()) / 60000)),
        0,
    );
    const totalMinutes = Number(closedAgg._sum.durationMinutes || 0) + openMinutes;

    return {
        sessions,
        summary: {
            totalSessions: total,
            totalMinutes,
            totalHours: Math.floor(totalMinutes / 60),
            remainderMinutes: totalMinutes % 60,
            /// The two questions an admin actually asks of this screen.
            /// Unfiltered by the date range on purpose: "when was this rider
            /// last online" should not change because someone narrowed the
            /// dates to look at one week.
            lastOnlineAt: latest?.wentOnlineAt || null,
            lastOfflineAt: latest?.wentOfflineAt || null,
            isCurrentlyOnline: Boolean(latest && !latest.wentOfflineAt),
        },
        pagination: { page, limit, total },
    };
}

/** One shift as the Duty Log shows it. */
const toDutySession = (row, photos, now) => ({
    id: row.id,
    wentOnlineAt: row.wentOnlineAt,
    wentOfflineAt: row.wentOfflineAt,
    isOpen: row.wentOfflineAt === null,
    // An open shift is measured up to now, so the current stretch is not
    // shown as zero minutes.
    durationMinutes:
        row.durationMinutes ??
        Math.max(0, Math.round((now - new Date(row.wentOnlineAt).getTime()) / 60000)),
    closedBySystem: row.closedBySystem,
    // The photo taken when going online, or null.
    photo: photos.get(row.id) || null,
    onlineLocation: row.onlineLat != null ? { lat: row.onlineLat, lng: row.onlineLng } : null,
    offlineLocation: row.offlineLat != null ? { lat: row.offlineLat, lng: row.offlineLng } : null,
});

const DUTY_LOG_DEFAULT_DAYS = 7;

/**
 * Every rider's shifts, newest first, for the Duty Log screen.
 *
 * Days are India days (default: the last 7), and a shift running into the
 * range counts. A zone or city matches the rider's own zone; a rider with no
 * zone matches by the city they typed, as everywhere else in the admin. A
 * city-limited sub-admin only gets their own riders (adminScope.context.js).
 */
export async function listDutySessions(query = {}) {
    const window = resolveDayWindow(query, { defaultDays: DUTY_LOG_DEFAULT_DAYS });
    const { page, limit, skip } = pageOf(query, { defaultLimit: 50, maxLimit: 200 });
    for (const key of ['cityId', 'zoneId']) {
        if (query[key] && !isId(query[key])) throw new ValidationError(`Invalid ${key}`);
    }

    const rider = [];
    const search = searchTerm(query.search);
    if (search) {
        const contains = { contains: search, mode: 'insensitive' };
        rider.push({ OR: [{ name: contains }, { phone: contains }] });
    }
    if (query.zoneId) {
        const zone = await prisma.foodZone.findUnique({
            where: { id: String(query.zoneId) },
            select: { city: true, cityRef: { select: { name: true } } },
        });
        rider.push(riderInScope({
            zoneIds: zone ? await zoneFamilyIds(query.zoneId) : [],
            cityNames: [zone?.cityRef?.name || zone?.city].filter(Boolean),
        }));
    } else if (query.cityId) {
        const [city, zones] = await Promise.all([
            prisma.foodCity.findUnique({ where: { id: String(query.cityId) }, select: { name: true } }),
            prisma.foodZone.findMany({
                where: { OR: [{ cityId: String(query.cityId) }, { parentZone: { cityId: String(query.cityId) } }] },
                select: { id: true },
            }),
        ]);
        rider.push(riderInScope({ zoneIds: zones.map((z) => z.id), cityNames: [city?.name].filter(Boolean) }));
    }

    const where = {
        AND: [
            { wentOnlineAt: { lte: window.lte } },
            { OR: [{ wentOfflineAt: null }, { wentOfflineAt: { gte: window.gte } }] },
            ...rider.map((match) => ({ deliveryPartner: match })),
        ],
    };

    // Totals cover the whole filter, not the page.
    const [rows, total, closed, open, riders] = await Promise.all([
        prisma.foodDeliveryPartnerSession.findMany({
            where,
            orderBy: [{ wentOnlineAt: 'desc' }, { id: 'desc' }],
            skip,
            take: limit,
            include: {
                deliveryPartner: {
                    select: { id: true, name: true, phone: true, city: true, zone: { select: { name: true, zoneName: true } } },
                },
            },
        }),
        prisma.foodDeliveryPartnerSession.count({ where }),
        prisma.foodDeliveryPartnerSession.aggregate({
            where: { AND: [where, { wentOfflineAt: { not: null } }] },
            _sum: { durationMinutes: true },
        }),
        prisma.foodDeliveryPartnerSession.findMany({
            where: { AND: [where, { wentOfflineAt: null }] },
            select: { wentOnlineAt: true },
        }),
        prisma.foodDeliveryPartnerSession.groupBy({ by: ['deliveryPartnerId'], where }),
    ]);

    const now = Date.now();
    const photos = await dutyPhotosOfSessions(rows.map((row) => row.id));
    const totalMinutes = open.reduce(
        (sum, s) => sum + Math.max(0, Math.round((now - new Date(s.wentOnlineAt).getTime()) / 60000)),
        Number(closed._sum.durationMinutes || 0),
    );

    return {
        range: { from: window.fromDay, to: window.toDay, days: window.days },
        sessions: rows.map((row) => ({
            ...toDutySession(row, photos, now),
            rider: {
                id: row.deliveryPartner.id,
                name: row.deliveryPartner.name || '',
                phone: row.deliveryPartner.phone || '',
                zone: row.deliveryPartner.zone?.zoneName || row.deliveryPartner.zone?.name || '',
                city: row.deliveryPartner.city || '',
            },
        })),
        summary: {
            totalSessions: total,
            riders: riders.length,
            onlineNow: open.length,
            totalMinutes,
            totalHours: Math.floor(totalMinutes / 60),
            remainderMinutes: totalMinutes % 60,
        },
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
}

export async function getDeliveryJoinRequests(query = {}) {
    const { status = 'pending', zone, vehicleType } = query;
    const limit = Math.max(1, Math.min(1000, Number(query.limit) || 100));
    const page = Math.max(1, Number(query.page) || 1);
    const skip = (page - 1) * limit;

    // The screen says 'denied'; the column says 'rejected'.
    const where = { status: status === 'denied' ? 'rejected' : String(status) };

    const AND = [];
    const search = searchTerm(query.search);
    if (search) {
        const contains = { contains: search, mode: 'insensitive' };
        AND.push({ OR: [{ name: contains }, { phone: contains }] });
    }
    if (zone && String(zone).trim()) {
        const contains = { contains: String(zone).trim(), mode: 'insensitive' };
        AND.push({ OR: [{ city: contains }, { state: contains }, { address: contains }] });
    }
    if (AND.length) where.AND = AND;
    if (vehicleType && String(vehicleType).trim()) {
        where.vehicleType = { contains: String(vehicleType).trim(), mode: 'insensitive' };
    }

    const list = await prisma.foodDeliveryPartner.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
    });

    const requests = list.map((doc, index) => ({
        _id: doc.id,
        id: doc.id,
        sl: skip + index + 1,
        name: doc.name || '',
        email: doc.email || '',
        phone: doc.phone || '',
        zone: doc.city || doc.state || doc.address || '',
        // ponytail: Mongo carried a jobType on the application and the schema
        // has no column for it, so this is always ''. Left in place because the
        // admin table renders the key; drop both together, or add the column.
        jobType: '',
        vehicleType: doc.vehicleType || '',
        status: doc.status === 'rejected' ? 'denied' : doc.status,
        rejectionReason: doc.rejectionReason || undefined,
        // Signed per response by the media middleware, so these urls expire.
        documents: withBankDetails(serializeDocuments(doc), doc),
        // The rest of what the registration form collects, in the nested shapes
        // the admin detail dialogs (rider list + join requests) render. Flat
        // columns above stay for the list/edit screens.
        countryCode: doc.countryCode || '',
        address: doc.address || '',
        state: doc.state || '',
        location:
            doc.address || doc.city || doc.state
                ? { addressLine1: doc.address || '', city: doc.city || '', state: doc.state || '' }
                : null,
        vehicle:
            doc.vehicleType || doc.vehicleName || doc.vehicleNumber
                ? { type: doc.vehicleType || '', model: doc.vehicleName || '', number: doc.vehicleNumber || '' }
                : null,
        upiQrCode: doc.upiQrCode || null,
        customFields: doc.customFields && typeof doc.customFields === 'object' ? doc.customFields : {},
        referralCode: doc.referralCode || '',
        referredById: doc.referredById || null,
        rejectionReason: doc.rejectionReason || null,
        approvedAt: doc.approvedAt || null,
        createdAt: doc.createdAt || null,
        profilePhoto: doc.profilePhoto || null,
        profileImage: doc.profilePhoto ? { url: doc.profilePhoto } : null,
    }));

    return { requests };
}

/**
 * Apply a decision to an application.
 *
 * Deliberately not restricted to pending applications: a rejected applicant who
 * sends better documents can be approved afterwards, and that is a real
 * workflow rather than an accident.
 */
const decidePartner = async (id, data) => {
    if (!isId(id)) return null;

    const { count } = await prisma.foodDeliveryPartner.updateMany({
        where: { id: String(id) },
        data,
    });
    if (!count) return null;

    return prisma.foodDeliveryPartner.findUnique({ where: { id: String(id) } });
};

/** A rider is ready to approve once they have a cohort or a zone. */
export const hasRiderAssignment = (p) =>
    Boolean(p?.cohortId || p?.zoneId || (Array.isArray(p?.serviceZoneIds) && p.serviceZoneIds.length));

export const ASSIGN_BEFORE_APPROVE = 'Assign a cohort or a zone to this rider before approving.';

export async function approveDeliveryPartner(id) {
    if (!isId(id)) return null;
    const current = await prisma.foodDeliveryPartner.findUnique({
        where: { id: String(id) },
        select: { cohortId: true, zoneId: true, serviceZoneIds: true },
    });
    if (!current) return null;
    // Review, edit, assign, then approve: a rider with nowhere to work is
    // not approved.
    if (!hasRiderAssignment(current)) throw new ValidationError(ASSIGN_BEFORE_APPROVE);
    const partner = await decidePartner(id, {
        status: 'approved',
        approvedAt: new Date(),
        // Explicit nulls: `undefined` means "leave alone" to Prisma, so a
        // previously rejected application would keep its rejection reason.
        rejectedAt: null,
        rejectionReason: '',
    });
    if (!partner) return null;

    try {
        await notifyApplicationDecision(
            { ownerType: 'DELIVERY_PARTNER', ownerId: partner.id },
            {
                title: 'Welcome Aboard!',
                body: 'Your delivery partner application has been approved. You can now go online and start earning!',
                image: BRAND_IMAGE_URL,
                data: {
                    type: 'delivery_partner_approved',
                    eventType: 'delivery_partner_approved',
                    partnerId: partner.id,
                    targetUrl: '/delivery',
                },
            },
        );
    } catch (e) {
        logger.error('Failed to send delivery partner approval notification:', e);
    }

    // Referral crediting deliberately does NOT happen here. Approval alone does
    // not earn the bonus — the referred rider must also complete one delivery.
    // It is credited by creditDeliveryReferralOnFirstDelivery(), called from
    // completeDelivery in orders/services/order-delivery.service.js.
    return partner;
}

export async function rejectDeliveryPartner(id, reason) {
    const rejectionReason = typeof reason === 'string' ? reason.trim() : '';

    const partner = await decidePartner(id, {
        status: 'rejected',
        rejectedAt: new Date(),
        rejectionReason,
        approvedAt: null,
    });
    if (!partner) return null;

    try {
        await notifyApplicationDecision(
            { ownerType: 'DELIVERY_PARTNER', ownerId: partner.id },
            {
                title: 'Onboarding Update',
                body: `Your application to join as a delivery partner was rejected. Reason: ${rejectionReason || 'Incomplete documents'}.`,
                image: BRAND_IMAGE_URL,
                data: {
                    type: 'onboarding_rejected',
                    partnerId: partner.id,
                    reason: rejectionReason,
                },
            },
        );
    } catch (e) {
        logger.error('Failed to send delivery partner rejection notification:', e);
    }

    return partner;
}

/**
 * Edits a delivery partner's name and phone from the admin panel.
 *
 * Phone is not just a display field — it is how the rider logs in, and it
 * carries a unique index. Two things follow:
 *
 *  - A number already used by another partner has to be rejected with a
 *    readable message. A deactivated partner still holds its number, so the
 *    collision is not always visible in the list, and the message says so.
 *  - Changing the number changes who can sign in, so the rider's existing
 *    sessions are invalidated: the old handset must not keep acting on an
 *    identity that has moved.
 */
export async function updateDeliveryPartnerProfile(id, { name, phone, ...more } = {}, { adminId = null, files = [] } = {}) {
    if (!isId(id)) throw new NotFoundError('Delivery partner not found');

    const partner = await prisma.foodDeliveryPartner.findUnique({ where: { id: String(id) } });
    if (!partner) throw new NotFoundError('Delivery partner not found');

    const nextName = typeof name === 'string' ? name.trim() : undefined;
    const nextPhone = typeof phone === 'string' ? phone.trim() : undefined;

    const data = {};

    if (nextName !== undefined) {
        if (!nextName) throw new ValidationError('Name cannot be empty');
        data.name = nextName;
    }

    if (nextPhone !== undefined && nextPhone !== partner.phone) {
        if (!/^\d{10}$/.test(nextPhone)) {
            throw new ValidationError('Phone must be a 10 digit number');
        }

        const clash = await prisma.foodDeliveryPartner.findFirst({
            where: { phone: nextPhone, id: { not: partner.id } },
            select: { name: true, status: true },
        });
        if (clash) {
            throw new ValidationError(
                `That number already belongs to ${clash.name || 'another delivery partner'}` +
                    (clash.status === 'deactivated' ? ' (a deactivated account)' : ''),
            );
        }

        data.phone = nextPhone;
        // Moving the number moves the login. Bump the token version so sessions
        // issued against the old identity stop being accepted on their next
        // request.
        data.tokenVersion = { increment: 1 };
    }

    Object.assign(data, await editableRiderFields(partner, more));
    const hadZones = [partner.zoneId, ...(partner.serviceZoneIds || [])];
    if (partner.deletedAt && ((data.cohortId && data.cohortId !== partner.cohortId)
        || [data.zoneId, ...(data.serviceZoneIds || [])].some((z) => z && !hadZones.includes(z)))) {
        throw new ValidationError("This rider's account is deleted, so they can't be given a zone or cohort.");
    }
    // Replacement document photos, uploaded once every field above is valid.
    Object.assign(data, await uploadRiderPhotos(files));

    if (!Object.keys(data).length) return partner;

    try {
        const updated = await saveRider(partner.id, data);
        await logRiderZoneChange(partner, updated, adminId);
        if (data.cohortId !== undefined) await logRiderCohortChange(partner.id, partner.cohortId, updated.cohortId, adminId);
        await tellRiderAreaChanged(partner, updated);
        return updated;
    } catch (error) {
        // The unique index is the last word, in case the clash appeared between
        // the check above and this write.
        if (error?.code === 'P2002') {
            throw new ValidationError('Another delivery partner already uses this phone number');
        }
        throw error;
    }
}

const VEHICLE_TYPES = ['bike', 'scooter', 'electric', 'bicycle'];

/**
 * The rest of the admin's Edit rider form: zone, city, vehicle and bank/UPI.
 * Only keys that were sent are touched; an empty string clears an optional one.
 */
async function editableRiderFields(partner, body = {}) {
    const data = {};
    const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
    const text = (key) => String(body[key] ?? '').trim();

    if (has('city')) {
        if (!text('city')) throw new ValidationError('City cannot be empty');
        // One of the cities in Cities (a typed name used to be stored as is).
        data.city = await resolveRiderCity(text('city'), partner.city);
    }
    const city = data.city ?? partner.city ?? null;
    const cityChanged = data.city !== undefined && !sameCity(data.city, partner.city);

    // Home zone plus the other small zones of their main zone: active zones of
    // the rider's city, and a new city needs zones in that city. Not while they
    // are carrying an order.
    // A cohort or a zone, never both: a form sending both is refused, and
    // setting one clears the other.
    const assigning = riderAssignmentOf(body);
    const currentZones = { zoneId: partner.zoneId || null, serviceZoneIds: partner.serviceZoneIds || [] };
    let zoneData = await resolveRiderZones(body, currentZones, { city, cityChanged });
    // Their cohort: one of the city's active cohorts, or none. A new city
    // clears the old one.
    const cohortData = await resolveRiderCohort(body, { id: partner.id, cohortId: partner.cohortId || null }, { city, cityChanged });
    if (assigning.cohort) {
        zoneData = { zoneId: null, serviceZoneIds: [] };
    } else if (assigning.zone && partner.cohortId && cohortData.cohortId === undefined) {
        cohortData.cohortId = null;
    }
    await assertNoActiveOrderForZoneChange({ id: partner.id, ...currentZones }, zoneData);
    Object.assign(data, zoneData, cohortData);
    // Gig (per order) or salaried (first N orders a day covered by salary).
    if (has('payType')) {
        const payType = text('payType').toLowerCase();
        if (!['gig', 'salaried'].includes(payType)) throw new ValidationError('Payment type must be gig or salaried');
        data.payType = payType;
    }
    if (has('vehicleType')) {
        const type = text('vehicleType').toLowerCase();
        if (type && !VEHICLE_TYPES.includes(type)) throw new ValidationError('Choose bike, scooter, electric or bicycle');
        data.vehicleType = type || null;
    }
    if (has('vehicleName')) data.vehicleName = text('vehicleName') || null;
    if (has('vehicleNumber')) {
        const number = text('vehicleNumber').replace(/[\s-]/g, '').toUpperCase();
        if (number && number !== partner.vehicleNumber) {
            const clash = await prisma.foodDeliveryPartner.findFirst({
                where: { vehicleNumber: number, id: { not: partner.id }, status: { not: 'rejected' } },
                select: { name: true },
            });
            if (clash) throw new ValidationError(`Vehicle ${number} already belongs to ${clash.name || 'another rider'}`);
        }
        data.vehicleNumber = number || null;
    }
    if (has('bankAccountHolderName')) data.bankAccountHolderName = text('bankAccountHolderName') || null;
    if (has('bankName')) data.bankName = text('bankName') || null;
    if (has('bankAccountNumber')) {
        const acc = text('bankAccountNumber');
        if (acc && !/^\d{9,18}$/.test(acc)) throw new ValidationError('Account number must be 9 to 18 digits');
        data.bankAccountNumber = acc || null;
    }
    if (has('bankIfscCode')) {
        const ifsc = text('bankIfscCode').toUpperCase();
        if (ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new ValidationError('Invalid IFSC code');
        data.bankIfscCode = ifsc || null;
    }
    if (has('upiId')) {
        const upi = text('upiId');
        if (upi && !/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(upi)) throw new ValidationError('Invalid UPI id');
        data.upiId = upi || null;
    }
    // The rest of what the rider filled in at sign-up, so a joining request
    // can be corrected before it is approved. Same rules as sign-up.
    if (has('email')) {
        const email = text('email').toLowerCase();
        if (email && !/^[a-z0-9._%+\-]+@[a-z0-9\-]+(?:\.[a-z0-9\-]+)*\.[a-z]{2,10}$/.test(email)) {
            throw new ValidationError('Invalid email');
        }
        data.email = email || null;
    }
    if (has('address')) data.address = text('address').slice(0, 500) || null;
    if (has('state')) data.state = text('state').slice(0, 100) || null;
    if (has('panNumber')) {
        const pan = text('panNumber').toUpperCase();
        if (pan && !panRegex.test(pan)) throw new ValidationError('Invalid PAN (e.g. ABCDE1234F)');
        data.panNumber = pan || null;
    }
    if (has('aadharNumber')) {
        const aadhar = text('aadharNumber').replace(/\s/g, '');
        if (aadhar && !aadharRegex.test(aadhar)) throw new ValidationError('Aadhaar must be 12 digits');
        data.aadharNumber = aadhar || null;
    }
    if (has('drivingLicenseNumber')) {
        const dl = text('drivingLicenseNumber').replace(/[\s-]/g, '').toUpperCase();
        if (dl && !drivingLicenseRegex.test(dl)) throw new ValidationError('Invalid driving licence number');
        data.drivingLicenseNumber = dl || null;
    }
    return data;
}

/**
 * Replacement document photos sent with an admin edit (multipart): stored the
 * same way as at sign-up. Returns the columns to update.
 */
const RIDER_PHOTO_FOLDERS = {
    profilePhoto: 'food/delivery/profile',
    aadharPhoto: 'food/delivery/aadhar',
    panPhoto: 'food/delivery/pan',
    drivingLicensePhoto: 'food/delivery/license',
};
export async function uploadRiderPhotos(files = []) {
    const list = Array.isArray(files) ? files : [];
    const tasks = list
        .filter((f) => RIDER_PHOTO_FOLDERS[f?.fieldname] && f.buffer)
        .map((f) => uploadImageBuffer(f.buffer, RIDER_PHOTO_FOLDERS[f.fieldname]).then((url) => [f.fieldname, url]));
    return Object.fromEntries(await Promise.all(tasks));
}

/**
 * Block or unblock a rider. Blocking signs them out and takes them offline
 * (no more offers); unblocking lets them log in again with OTP.
 */
export async function setDeliveryPartnerBlocked(id, blocked, reason) {
    if (!isId(id)) throw new NotFoundError('Delivery partner not found');
    if (blocked) return deleteDeliveryPartner(id, reason);

    const partner = await prisma.foodDeliveryPartner.findUnique({ where: { id: String(id) }, select: { status: true } });
    if (!partner) throw new NotFoundError('Delivery partner not found');
    if (partner.status !== 'deactivated') throw new ValidationError('This delivery partner is not blocked');
    return prisma.foodDeliveryPartner.update({
        where: { id: String(id) },
        data: { status: 'approved', approvedAt: new Date(), banReason: null, bannedAt: null },
    });
}

/**
 * Delete a rider for good. Only one who never carried an order: orders,
 * earnings and cash settlements point at the rider, so anyone with history
 * is blocked instead.
 */
export async function deleteDeliveryPartnerPermanently(id) {
    if (!isId(id)) throw new NotFoundError('Delivery partner not found');
    const partnerId = String(id);
    const partner = await prisma.foodDeliveryPartner.findUnique({ where: { id: partnerId }, select: { id: true } });
    if (!partner) throw new NotFoundError('Delivery partner not found');

    const [orders, transactions] = await Promise.all([
        prisma.foodOrder.count({ where: { dispatchDeliveryPartnerId: partnerId } }),
        prisma.foodTransaction.count({ where: { deliveryPartnerId: partnerId } }),
    ]);
    if (orders || transactions) {
        throw new ValidationError(
            `This delivery partner has ${orders} order${orders === 1 ? '' : 's'} on record, so they can only be blocked, not deleted.`,
        );
    }

    const { deleteDeliveryPartnerAccount } = await import('../../delivery/services/delivery.service.js');
    try {
        await prisma.$transaction([
            prisma.foodDeliveryPartner.updateMany({ where: { referredById: partnerId }, data: { referredById: null } }),
            prisma.foodRefreshToken.deleteMany({ where: { userId: partnerId } }),
            prisma.foodDeliveryPartnerSession.deleteMany({ where: { deliveryPartnerId: partnerId } }),
        ]);
        await removeRiderDutyPhotos(partnerId);
        await deleteDeliveryPartnerAccount(partnerId);
    } catch (error) {
        if (error?.code === 'P2003') {
            throw new ValidationError('This delivery partner has records that need them, so they can only be blocked.');
        }
        throw error;
    }
    return { success: true };
}

/**
 * Deactivate a delivery partner.
 *
 * A soft state, not a delete: their orders, wallet and payout history all
 * reference them, and 'deactivated' still holds the phone number so it cannot
 * be reissued to someone else.
 */
export async function deleteDeliveryPartner(id, reason) {
    if (!isId(id)) throw new NotFoundError('Delivery partner not found');
    // Shown to the rider at login. VARCHAR(300).
    const banReason = String(reason ?? '').trim().slice(0, 300) || null;

    const { count } = await prisma.foodDeliveryPartner.updateMany({
        where: { id: String(id) },
        data: {
            status: 'deactivated',
            banReason,
            bannedAt: new Date(),
            // Sessions end with the account, and a deactivated rider must stop
            // receiving dispatch offers.
            tokenVersion: { increment: 1 },
            availabilityStatus: 'offline',
        },
    });
    if (!count) throw new NotFoundError('Delivery partner not found');

    return prisma.foodDeliveryPartner.findUnique({ where: { id: String(id) } });
}
