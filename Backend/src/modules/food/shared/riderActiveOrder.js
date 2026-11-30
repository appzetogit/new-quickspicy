import { prisma } from '../../../config/prisma.js';
import { isId } from '../../../utils/helpers.js';
import { ValidationError } from '../../../core/auth/errors.js';

/** Order states in which an order is still being worked on. */
export const ONGOING_ORDER_STATUSES = [
    'created', 'confirmed', 'preparing', 'ready_for_pickup', 'reached_pickup', 'picked_up', 'reached_drop',
];

/**
 * The order a rider is carrying right now (assigned to them or accepted, and
 * not yet delivered or cancelled), or null.
 *
 * @returns {Promise<{id: string, order_id: string|null, orderStatus: string}|null>}
 */
export async function activeOrderOfRider(riderId) {
    if (!isId(riderId)) return null;
    return prisma.foodOrder.findFirst({
        where: {
            dispatchDeliveryPartnerId: String(riderId),
            dispatchStatus: { in: ['assigned', 'accepted'] },
            orderStatus: { in: ONGOING_ORDER_STATUSES },
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true, order_id: true, orderStatus: true },
    });
}

const sameZones = (a = {}, b = {}) => {
    const set = (z) => [z.zoneId || null, ...[...(z.serviceZoneIds || [])].sort()].join(',');
    return set(a) === set(b);
};

/**
 * Refuses to change a rider's zones while they have an order in progress, so
 * the change never lands mid-delivery and they are never in two zones' pools
 * at once. Nothing to check when the zones stay the same.
 *
 * @param {{id: string, zoneId?: string|null, serviceZoneIds?: string[]}} rider current zones
 * @param {{zoneId?: string|null, serviceZoneIds?: string[]}} next zones about to be saved
 */
export async function assertNoActiveOrderForZoneChange(rider, next) {
    if (!next || !Object.keys(next).length) return;
    const merged = {
        zoneId: next.zoneId !== undefined ? next.zoneId : rider.zoneId,
        serviceZoneIds: next.serviceZoneIds !== undefined ? next.serviceZoneIds : rider.serviceZoneIds,
    };
    if (sameZones(rider, merged)) return;
    const order = await activeOrderOfRider(rider.id);
    if (order) {
        throw new ValidationError(
            `This rider has an order in progress (${order.order_id || order.id}). Change their zones after it is delivered or cancelled.`,
        );
    }
}
