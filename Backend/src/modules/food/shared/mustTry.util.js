import { prisma } from '../../../config/prisma.js';
import { ValidationError } from '../../../core/auth/errors.js';

/**
 * How many dishes a restaurant can mark "Must Try". The home card's Must Try
 * strip turns through them one at a time; more than this and a customer never
 * sees the last ones.
 */
export const MUST_TRY_LIMIT = 5;

/**
 * The isMustTry value to save for a create or update, or undefined when the
 * body does not set it. Refuses a sixth dish with a clear message, so the
 * restaurant and admin panels can just show it.
 */
export async function mustTryUpdate(body, restaurantId, foodId = null) {
    if (body?.isMustTry === undefined) return undefined;
    const value = body.isMustTry === true;
    if (!value) return false;
    const others = await prisma.foodItem.count({
        where: { restaurantId: String(restaurantId), isMustTry: true, ...(foodId ? { id: { not: String(foodId) } } : {}) },
    });
    if (others >= MUST_TRY_LIMIT) {
        throw new ValidationError(`Up to ${MUST_TRY_LIMIT} dishes can be Must Try. Remove one first.`);
    }
    return true;
}
