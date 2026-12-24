import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';

/**
 * Restaurant commissions and the delivery payout slabs, extracted from
 * admin.service.js.
 *
 * Two shape changes came with Postgres. The nested `defaultCommission`
 * subdocument is two columns (commissionType / commissionValue), rebuilt on the
 * way out because the admin screens read it nested. And the slab overlap rule,
 * which was a JS pass over every rule before each write, is now also a database
 * EXCLUDE constraint — see constraints.sql. The JS check stays for the clear
 * error message; the constraint is what makes it true under concurrency.
 */

/** Flat columns → the nested shape the admin screens read. */
const toDefaultCommission = (row) => ({
    type: row.commissionType || 'percentage',
    value: Number(row.commissionValue) || 0,
});

const serializeCommission = (row, index = 0) => ({
    _id: row.id,
    id: row.id,
    sl: index + 1,
    restaurantId: row.restaurantId,
    restaurantName: row.restaurant?.restaurantName || '',
    restaurant: row.restaurant
        ? { _id: row.restaurant.id, name: row.restaurant.restaurantName }
        : null,
    defaultCommission: toDefaultCommission(row),
    notes: row.notes || '',
    status: row.status !== false,
});

/** The nested input the admin screens still send → flat columns. */
const fromDefaultCommission = (defaultCommission = {}) => {
    // 'amount' is the flat-fee type; the validator and the enum both use it.
    const type = defaultCommission?.type === 'amount' ? 'amount' : 'percentage';
    const value = Number(defaultCommission?.value);

    if (!Number.isFinite(value) || value < 0) {
        throw new ValidationError('Commission value must be a non-negative number');
    }
    // A percentage over 100 would pay the platform more than the order was
    // worth; the database CHECK refuses it too.
    if (type === 'percentage' && value > 100) {
        throw new ValidationError('A percentage commission cannot exceed 100');
    }

    return { commissionType: type, commissionValue: value };
};

const WITH_RESTAURANT = { restaurant: { select: { id: true, restaurantName: true } } };

const BILLING_MODES = ['commission_overall', 'commission_dish', 'subscription'];

/** Dishes with no rate in force. In dish mode they would earn nothing. */
const WITHOUT_RATE = { OR: [{ commissionRule: { is: null } }, { commissionRule: { is: { status: false } } }] };

const isDishMode = async (restaurantId) => {
    const row = await prisma.foodRestaurant.findUnique({
        where: { id: String(restaurantId) },
        select: { billingMode: true },
    });
    return row?.billingMode === 'commission_dish';
};

/** In dish mode a dish cannot lose its rate, or be added without one. */
export async function assertDishRateNotRemoved(restaurantId, itemId = null) {
    if (!(await isDishMode(restaurantId))) return;
    // One that has none yet (added by the restaurant) can still be edited.
    if (itemId && !(await prisma.foodItemCommission.count({ where: { itemId: String(itemId) } }))) return;
    throw new ValidationError('This restaurant is billed per dish, so the dish needs its own commission rate');
}

const toItemRate = (payload = {}) => {
    const commissionType = payload.commissionType === 'amount' ? 'amount' : 'percentage';
    const raw = payload.commissionValue;
    const commissionValue = raw === '' || raw === null || raw === undefined ? NaN : Number(raw);
    if (!Number.isFinite(commissionValue) || commissionValue < 0) {
        throw new ValidationError('Commission value must be zero or more');
    }
    if (commissionType === 'percentage' && commissionValue > 100) {
        throw new ValidationError('A percentage commission cannot exceed 100');
    }
    return { commissionType, commissionValue };
};

/** Gives every dish without a rate this one; dishes with a rate keep theirs. */
export async function fillItemCommissions(restaurantId, payload = {}) {
    if (!isId(restaurantId)) throw new ValidationError('Restaurant not found');
    const rate = toItemRate(payload);
    const dishes = await prisma.foodItem.findMany({
        where: { restaurantId: String(restaurantId), ...WITHOUT_RATE },
        select: { id: true },
    });
    const ids = dishes.map((d) => d.id);
    await prisma.$transaction([
        prisma.foodItemCommission.updateMany({ where: { itemId: { in: ids } }, data: { ...rate, status: true } }),
        prisma.foodItemCommission.createMany({
            data: ids.map((itemId) => ({ itemId, restaurantId: String(restaurantId), ...rate, status: true })),
            skipDuplicates: true,
        }),
    ]);
    return { updated: ids.length };
}

/**
 * How a restaurant is billed. Commission and subscription both already
 * existed and could be configured at the same time with nothing choosing
 * between them; this is the choice.
 */
export async function setRestaurantBillingMode(restaurantId, mode) {
    if (!isId(restaurantId)) throw new ValidationError('Restaurant not found');
    if (!BILLING_MODES.includes(String(mode))) {
        throw new ValidationError(`Billing mode must be one of: ${BILLING_MODES.join(', ')}`);
    }

    if (mode === 'commission_dish') {
        const missing = await prisma.foodItem.count({ where: { restaurantId: String(restaurantId), ...WITHOUT_RATE } });
        if (missing) {
            throw new ValidationError(`${missing} ${missing === 1 ? 'dish has' : 'dishes have'} no commission rate and would be charged nothing. Set them under View rates first`);
        }
    }

    const { count } = await prisma.foodRestaurant.updateMany({
        where: { id: String(restaurantId) },
        data: { billingMode: String(mode) },
    });
    if (!count) throw new ValidationError('Restaurant not found');

    return { restaurantId: String(restaurantId), billingMode: String(mode) };
}

/** Per-dish rates for one restaurant, with every item listed so the admin can see what is unset. */
export async function getItemCommissions(restaurantId) {
    if (!isId(restaurantId)) throw new ValidationError('Restaurant not found');

    const [restaurant, items, rules] = await Promise.all([
        prisma.foodRestaurant.findUnique({
            where: { id: String(restaurantId) },
            select: { id: true, restaurantName: true, billingMode: true },
        }),
        prisma.foodItem.findMany({
            where: { restaurantId: String(restaurantId) },
            select: { id: true, name: true, price: true },
            orderBy: { name: 'asc' },
        }),
        prisma.foodItemCommission.findMany({ where: { restaurantId: String(restaurantId) } }),
    ]);

    if (!restaurant) throw new ValidationError('Restaurant not found');

    const byItem = new Map(rules.map((r) => [String(r.itemId), r]));

    return {
        restaurant,
        // Every dish, not just the ones with a rate: an admin needs to see
        // which dishes have none.
        items: items.map((item) => {
            const rule = byItem.get(String(item.id)) || null;
            return {
                itemId: item.id,
                name: item.name,
                price: Number(item.price) || 0,
                hasOwnRate: Boolean(rule?.status),
                commissionType: rule?.commissionType || 'percentage',
                commissionValue: Number(rule?.commissionValue) || 0,
                status: rule ? rule.status : true,
            };
        }),
    };
}

/** Set or clear one dish's rate. A null value clears it. */
export async function upsertItemCommission(restaurantId, itemId, payload = {}) {
    if (!isId(restaurantId) || !isId(itemId)) throw new ValidationError('Item not found');

    const item = await prisma.foodItem.findFirst({
        where: { id: String(itemId), restaurantId: String(restaurantId) },
        select: { id: true },
    });
    // Checked against the restaurant, not just by id: without this an admin
    // could set a rate on another restaurant's dish by passing its id.
    if (!item) throw new ValidationError('Item not found for this restaurant');

    if (payload.commissionValue === null || payload.clear === true) {
        await assertDishRateNotRemoved(restaurantId, itemId);
        await prisma.foodItemCommission.deleteMany({ where: { itemId: String(itemId) } });
        return { itemId: String(itemId), cleared: true };
    }

    const { commissionType: type, commissionValue: value } = toItemRate(payload);

    const row = await prisma.foodItemCommission.upsert({
        where: { itemId: String(itemId) },
        create: {
            itemId: String(itemId),
            restaurantId: String(restaurantId),
            commissionType: type,
            commissionValue: value,
            status: payload.status !== false,
        },
        update: {
            commissionType: type,
            commissionValue: value,
            ...(payload.status === undefined ? {} : { status: payload.status !== false }),
        },
    });

    return {
        itemId: row.itemId,
        commissionType: row.commissionType,
        commissionValue: Number(row.commissionValue),
        status: row.status,
    };
}

export async function getRestaurantCommissions() {
    const list = await prisma.foodRestaurantCommission.findMany({
        orderBy: { createdAt: 'desc' },
        include: WITH_RESTAURANT,
    });
    return { commissions: list.map(serializeCommission) };
}

export async function getRestaurantCommissionBootstrap() {
    // Imported lazily: getRestaurants still lives in admin.service.js, which
    // re-exports this file, so a top-level import would be circular.
    const { getRestaurants } = await import('./admin.service.js');

    const [commissionsData, restaurantsData] = await Promise.all([
        getRestaurantCommissions(),
        getRestaurants({ status: 'approved', limit: 1000, page: 1 }),
    ]);

    const configured = new Set(commissionsData.commissions.map((c) => String(c.restaurantId)));

    const restaurants = (restaurantsData.restaurants || []).map((r) => {
        const id = String(r.id || r._id || '');
        return {
            _id: id,
            name: r.restaurantName || r.name || '',
            // The human-facing code the admin screens show, not the row id.
            restaurantId: id ? `REST${id.slice(-6).padStart(6, '0')}` : '',
            ownerName: r.ownerName || '',
            hasCommissionSetup: configured.has(id),
        };
    });

    return { commissions: commissionsData.commissions, restaurants };
}

export async function getRestaurantCommissionById(id) {
    if (!isId(id)) return null;

    const doc = await prisma.foodRestaurantCommission.findUnique({
        where: { id: String(id) },
        include: WITH_RESTAURANT,
    });
    return doc ? serializeCommission(doc) : null;
}

export async function createRestaurantCommission(body = {}) {
    if (!isId(body.restaurantId)) throw new ValidationError('Invalid restaurant id');

    try {
        const created = await prisma.foodRestaurantCommission.create({
            data: {
                restaurantId: String(body.restaurantId),
                ...fromDefaultCommission(body.defaultCommission),
                notes: body.notes || '',
                status: true,
            },
            include: WITH_RESTAURANT,
        });
        return serializeCommission(created);
    } catch (error) {
        // restaurantId is unique, so the insert settles it rather than a lookup
        // that two admins could both pass.
        if (error?.code === 'P2002') {
            throw new ValidationError('Commission already exists for this restaurant');
        }
        if (error?.code === 'P2003') throw new ValidationError('Restaurant not found');
        throw error;
    }
}

export async function updateRestaurantCommission(id, body = {}) {
    if (!isId(id)) return null;

    const { count } = await prisma.foodRestaurantCommission.updateMany({
        where: { id: String(id) },
        data: { ...fromDefaultCommission(body.defaultCommission), notes: body.notes || '' },
    });
    if (!count) return null;

    return getRestaurantCommissionById(id);
}

/**
 * Set one restaurant's commission from the Billing Mode screen: creates its
 * rule or updates the one it has (switching it back on), keyed on the
 * restaurant, so the admin never has to know whether a row exists yet.
 */
export async function setRestaurantCommissionForRestaurant(restaurantId, body = {}) {
    if (!isId(restaurantId)) throw new ValidationError('Invalid restaurant id');
    const rate = fromDefaultCommission(body.defaultCommission ?? { type: body.type, value: body.value });
    // Read through the admin's city scope first: the commission table has no
    // zone of its own, so this is what stops a city sub-admin setting the rate
    // of a restaurant in another city.
    const restaurant = await prisma.foodRestaurant.findUnique({
        where: { id: String(restaurantId) },
        select: { id: true },
    });
    if (!restaurant) throw new ValidationError('Restaurant not found');
    try {
        const saved = await prisma.foodRestaurantCommission.upsert({
            where: { restaurantId: String(restaurantId) },
            create: { restaurantId: String(restaurantId), ...rate, status: true },
            update: { ...rate, status: true },
            include: WITH_RESTAURANT,
        });
        return serializeCommission(saved);
    } catch (error) {
        if (error?.code === 'P2003') throw new ValidationError('Restaurant not found');
        throw error;
    }
}

export async function deleteRestaurantCommission(id) {
    if (!isId(id)) return null;
    const { count } = await prisma.foodRestaurantCommission.deleteMany({ where: { id: String(id) } });
    return count ? { id: String(id) } : null;
}

export async function toggleRestaurantCommissionStatus(id) {
    if (!isId(id)) return null;

    const current = await prisma.foodRestaurantCommission.findUnique({
        where: { id: String(id) },
        select: { status: true },
    });
    if (!current) return null;

    await prisma.foodRestaurantCommission.update({
        where: { id: String(id) },
        data: { status: !current.status },
    });
    return getRestaurantCommissionById(id);
}

// ─── Delivery payout slabs ───────────────────────────────────────────────────

const serializeRule = (row, index = 0) => ({
    _id: row.id,
    id: row.id,
    sl: index + 1,
    name: row.name || '',
    // Decimal columns; the admin table does arithmetic on these.
    minDistance: Number(row.minDistance),
    maxDistance: row.maxDistance === null ? null : Number(row.maxDistance),
    commissionPerKm: Number(row.commissionPerKm),
    basePayout: Number(row.basePayout),
    status: row.status !== false,
});

export async function getDeliveryCommissionRules() {
    const list = await prisma.foodDeliveryCommissionRule.findMany({
        orderBy: { createdAt: 'desc' },
    });
    return { commissions: list.map(serializeRule) };
}

/**
 * The slab ladder has to be continuous and non-overlapping.
 *
 * Kept in JS so the admin gets a sentence naming the problem. The database
 * enforces the overlap half as well (delivery_commission_rule_no_overlap),
 * because this check reads the current set and then writes — two admins saving
 * at once each validate against a set missing the other's slab.
 */
function validateCommissionRuleSet(rules) {
    const active = (rules || []).filter((r) => r && r.status !== false);
    if (!active.length) throw new ValidationError('A base slab with minDistance = 0 is required');

    const baseRules = active.filter((r) => Number(r.minDistance || 0) === 0);
    if (baseRules.length !== 1) {
        throw new ValidationError('A base slab with minDistance = 0 is required');
    }

    const sorted = [...active].sort((a, b) => Number(a.minDistance || 0) - Number(b.minDistance || 0));

    for (let i = 0; i < sorted.length; i += 1) {
        const min = Number(sorted[i].minDistance || 0);
        const max = sorted[i].maxDistance == null ? null : Number(sorted[i].maxDistance);

        if (max != null && max <= min) {
            throw new ValidationError('maxDistance must be greater than minDistance');
        }

        if (i > 0) {
            const prevMin = Number(sorted[i - 1].minDistance || 0);
            // A null upper bound means "and everything beyond".
            const prevMax = sorted[i - 1].maxDistance == null ? Infinity : Number(sorted[i - 1].maxDistance);

            if (min < prevMax) throw new ValidationError('Distance slabs must not overlap');
            if (min === prevMin) {
                throw new ValidationError('Distance slabs must not share the same minDistance');
            }
        }
    }
}

/** Turn the database's exclusion violation back into the admin-facing message. */
const asOverlapError = (error) => {
    if (error?.code === 'P2010' || /no_overlap/.test(error?.message || '')) {
        return new ValidationError('Distance slabs must not overlap');
    }
    return error;
};

const ruleFields = (body = {}) => ({
    minDistance: Number(body.minDistance) || 0,
    maxDistance: body.maxDistance == null ? null : Number(body.maxDistance),
    commissionPerKm: Number(body.commissionPerKm) || 0,
    basePayout: Number(body.basePayout) || 0,
});

export async function createDeliveryCommissionRule(body = {}) {
    const existing = await prisma.foodDeliveryCommissionRule.findMany();
    validateCommissionRuleSet([
        ...existing.map(serializeRule),
        { ...ruleFields(body), status: body.status ?? true },
    ]);

    try {
        const created = await prisma.foodDeliveryCommissionRule.create({
            data: { name: body.name || '', ...ruleFields(body), status: body.status ?? true },
        });
        return serializeRule(created);
    } catch (error) {
        throw asOverlapError(error);
    }
}

export async function updateDeliveryCommissionRule(id, body = {}) {
    if (!isId(id)) return null;

    const existing = await prisma.foodDeliveryCommissionRule.findMany();
    if (!existing.some((r) => r.id === String(id))) return null;

    validateCommissionRuleSet(
        existing.map((r) =>
            r.id === String(id)
                ? { ...serializeRule(r), ...ruleFields(body), status: r.status !== false }
                : serializeRule(r)
        )
    );

    try {
        const updated = await prisma.foodDeliveryCommissionRule.update({
            where: { id: String(id) },
            data: { name: body.name || '', ...ruleFields(body) },
        });
        return serializeRule(updated);
    } catch (error) {
        throw asOverlapError(error);
    }
}

export async function deleteDeliveryCommissionRule(id) {
    if (!isId(id)) return null;
    const { count } = await prisma.foodDeliveryCommissionRule.deleteMany({ where: { id: String(id) } });
    return count ? { id: String(id) } : null;
}

export async function toggleDeliveryCommissionRuleStatus(id, status) {
    if (!isId(id)) return null;

    const { count } = await prisma.foodDeliveryCommissionRule.updateMany({
        where: { id: String(id) },
        data: { status: Boolean(status) },
    });
    if (!count) return null;

    const updated = await prisma.foodDeliveryCommissionRule.findUnique({ where: { id: String(id) } });
    return serializeRule(updated);
}

/**
 * What each restaurant is actually charged, for the Billing Mode screen.
 *
 * Commission read ₹0 across the platform because no restaurant had a rate:
 * overall-mode restaurants had none and the dish-mode one had every dish at
 * 0%. Nothing on the screen said so. This spells it out per restaurant, so a
 * restaurant that will pay nothing is visible before its orders come in.
 */
export async function getCommissionOverview() {
    const [restaurants, overall, dishes, dishCounts] = await Promise.all([
        prisma.foodRestaurant.findMany({ where: { status: 'approved' }, select: { id: true, billingMode: true } }),
        prisma.foodRestaurantCommission.findMany({
            where: { status: true },
            select: { restaurantId: true, commissionType: true, commissionValue: true },
        }),
        prisma.foodItemCommission.findMany({
            where: { status: true },
            select: { restaurantId: true, commissionValue: true },
        }),
        prisma.foodItem.groupBy({ by: ['restaurantId'], _count: { _all: true } }),
    ]);
    const rateOf = new Map(overall.map((r) => [r.restaurantId, r]));
    const itemsOf = new Map(dishCounts.map((d) => [d.restaurantId, d._count._all]));
    const dishOf = new Map();
    for (const d of dishes) {
        const e = dishOf.get(d.restaurantId) || { set: 0, positive: 0 };
        e.set += 1;
        if (Number(d.commissionValue) > 0) e.positive += 1;
        dishOf.set(d.restaurantId, e);
    }
    const overview = {};
    for (const r of restaurants) {
        const rule = rateOf.get(r.id);
        const restaurantRate = rule ? { type: rule.commissionType, value: Number(rule.commissionValue) } : null;
        const dish = dishOf.get(r.id) || { set: 0, positive: 0 };
        const totalDishes = itemsOf.get(r.id) || 0;
        let charges;
        if (r.billingMode === 'subscription') charges = 'subscription';
        else if (r.billingMode === 'commission_dish') {
            charges = dish.positive > 0 ? 'yes' : 'nothing';
        } else charges = restaurantRate && restaurantRate.value > 0 ? 'yes' : 'nothing';
        overview[r.id] = { billingMode: r.billingMode, restaurantRate, dishRates: dish.set, dishRatesAboveZero: dish.positive, totalDishes, charges };
    }
    return { overview };
}
