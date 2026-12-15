import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { notifyAdminsSafely } from '../../../../core/notifications/firebase.service.js';
import { logger } from '../../../../utils/logger.js';
import { toMenuPrice } from '../validators/restaurant.validator.js';

/**
 * The restaurant's own side of add-ons.
 *
 * `draft` is what the restaurant edits and `published` is what the customer app
 * serves; the two only converge when an admin approves. Both are Json columns,
 * so any edit is a read-merge-write — Prisma replaces a Json column whole, and
 * writing a partial object would silently drop the other keys.
 */

const ADDON_STATUSES = ['pending', 'approved', 'rejected'];
const MAX_IMAGES = 10;

/** A live add-on: soft-deleted rows are invisible to every path here. */
const live = (extra = {}) => ({ isDeleted: false, ...extra });

/**
 * Drops the cached public add-on responses.
 *
 * `GET /restaurants/:id/addons` is cached for 600s and NOTHING was clearing it, so a
 * newly created, edited, approved or deleted add-on could take ten minutes to appear
 * in the user app. Keyed per foodId as well, so a targeted delete would have to know
 * every item id; wiping the whole prefix is both simpler and complete, and add-on
 * edits are far too rare for the extra misses to matter.
 */
export async function invalidatePublicAddonCache() {
    try {
        const { invalidateCache } = await import('../../../../middleware/cache.js');
        await invalidateCache('restaurant_addons:*');
    } catch (err) {
        logger.warn(`Add-on cache invalidation failed: ${err?.message || err}`);
    }
}

const assertRestaurantId = (restaurantId) => {
    if (!isId(restaurantId)) throw new ValidationError('Invalid restaurant id');
    return String(restaurantId);
};

/**
 * Keeps only ids that are real menu items of THIS restaurant.
 *
 * Without this check a restaurant could attach its add-ons to another restaurant's
 * menu items, and those add-ons would then surface on that restaurant's item sheet
 * at a price its owner never set.
 */
async function sanitizeFoodIds(restaurantId, foodIds) {
    const ids = [...new Set(
        (Array.isArray(foodIds) ? foodIds : []).map((v) => String(v || '').trim())
    )].filter(isId);
    if (!ids.length) return [];

    const owned = await prisma.foodItem.findMany({
        where: { restaurantId, id: { in: ids } },
        select: { id: true },
    });

    if (owned.length !== ids.length) {
        throw new ValidationError('One or more selected menu items do not belong to this restaurant');
    }
    return owned.map((f) => f.id);
}

/**
 * Is this name already taken at this restaurant?
 *
 * Prisma's Json filters can only match a string case-insensitively with
 * `string_contains`, so the exact comparison happens here. The candidate set is
 * one restaurant's add-ons, so it stays small.
 */
async function nameIsTaken(restaurantId, name, exceptId = null) {
    const candidates = await prisma.foodAddon.findMany({
        where: live({
            restaurantId,
            ...(exceptId ? { id: { not: exceptId } } : {}),
            draft: { path: ['name'], string_contains: name, mode: 'insensitive' },
        }),
        select: { draft: true },
    });

    const target = name.toLowerCase();
    return candidates.some((a) => String(a.draft?.name || '').trim().toLowerCase() === target);
}


/**
 * Prices for an add-on on individual dish variants, replaced as a set.
 *
 * Each variant must belong to a dish of this restaurant, and to one of the
 * dishes the add-on is attached to when it is attached to specific dishes --
 * otherwise a restaurant could price its add-on against another restaurant's
 * variant, or against a dish the add-on never appears on.
 *
 * Returns the rows to write, or null when the caller sent nothing.
 */
async function resolveVariantPrices(restaurantId, addonFoodIds, variantPrices) {
    if (variantPrices === undefined) return null;
    const entries = (Array.isArray(variantPrices) ? variantPrices : [])
        .map((v) => ({ variantId: String(v?.variantId || '').trim(), price: v?.price }))
        .filter((v) => isId(v.variantId));

    for (const entry of entries) {
        entry.price = toMenuPrice(entry.price, 'Add-on variant price', { allowZero: true });
    }
    if (!entries.length) return [];

    const ids = [...new Set(entries.map((e) => e.variantId))];
    const variants = await prisma.foodItemVariant.findMany({
        where: { id: { in: ids }, foodItem: { restaurantId } },
        select: { id: true, foodItemId: true },
    });
    if (variants.length !== ids.length) {
        throw new ValidationError('One or more variants do not belong to this restaurant');
    }
    if (Array.isArray(addonFoodIds) && addonFoodIds.length) {
        const allowed = new Set(addonFoodIds);
        if (variants.some((v) => !allowed.has(v.foodItemId))) {
            throw new ValidationError('A variant priced here belongs to a dish this add-on is not attached to');
        }
    }

    // Last one wins if the caller repeats a variant, rather than failing the save.
    const byVariant = new Map(entries.map((e) => [e.variantId, e]));
    return [...byVariant.values()];
}

/** Writes the variant prices as a set: rows not sent are removed. */
async function writeVariantPrices(tx, addonId, rows) {
    if (rows === null) return;
    await tx.foodAddonVariantPrice.deleteMany({ where: { addonId } });
    if (rows.length) {
        await tx.foodAddonVariantPrice.createMany({
            data: rows.map((r) => ({ addonId, variantId: r.variantId, price: r.price })),
        });
    }
}

const cleanImages = (images) =>
    (Array.isArray(images) ? images : []).filter(Boolean).slice(0, MAX_IMAGES);

/** 'veg' unless explicitly non-veg — the same rule the old sub-schema had. */
const normalizeAddonFoodType = (value) => (value === 'non-veg' ? 'non-veg' : 'veg');

const serializeContent = (content) => {
    if (!content) return null;
    return {
        name: content.name || '',
        description: content.description || '',
        foodType: normalizeAddonFoodType(content.foodType),
        isVeg: content.foodType !== 'non-veg',
        price: Number(content.price) || 0,
        image: content.image || '',
        images: Array.isArray(content.images) ? content.images : [],
    };
};

const serializeAddon = (a) => {
    if (!a) return null;
    const draft = a.draft || {};
    const foodIds = Array.isArray(a.foodIds) ? a.foodIds : [];
    return {
        _id: a.id,
        id: a.id,
        restaurantId: a.restaurantId,
        approvalStatus: a.approvalStatus || 'pending',
        rejectionReason: a.rejectionReason || '',
        requestedAt: a.requestedAt,
        approvedAt: a.approvedAt,
        rejectedAt: a.rejectedAt,
        isAvailable: a.isAvailable !== false,
        // Empty => applies to the whole menu.
        foodIds,
        isItemSpecific: foodIds.length > 0,
        group: {
            name: a.groupName || '',
            minSelect: a.groupMinSelect || 0,
            maxSelect: a.groupMaxSelect || 1,
            sortOrder: a.groupSortOrder || 0,
        },
        // Draft fields (what the restaurant edits), flattened for the editor.
        ...serializeContent(draft),
        // Published snapshot (what the user app sees).
        published: serializeContent(a.published),
        // Per-variant prices; an absent variant is charged the price above.
        variantPrices: (a.variantPrices || []).map((v) => ({
            variantId: v.variantId,
            price: Number(v.price) || 0,
        })),
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
    };
};

export async function listRestaurantAddons(restaurantId, query = {}) {
    const rid = assertRestaurantId(restaurantId);

    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 100);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const where = { restaurantId: rid };
    if (query.includeDeleted !== true) where.isDeleted = false;
    if (ADDON_STATUSES.includes(String(query.status || '').trim())) {
        where.approvalStatus = String(query.status).trim();
    }

    const search = typeof query.search === 'string' ? query.search.trim().slice(0, 80) : '';
    if (search) {
        where.draft = { path: ['name'], string_contains: search, mode: 'insensitive' };
    }

    const [list, total] = await Promise.all([
        prisma.foodAddon.findMany({
            where,
            orderBy: [{ requestedAt: 'desc' }, { createdAt: 'desc' }],
            skip,
            take: limit,
            include: { variantPrices: true },
        }),
        prisma.foodAddon.count({ where }),
    ]);

    return { addons: list.map(serializeAddon), total, page, limit };
}

/** A pure-veg restaurant's add-ons are veg too, as its dishes and categories are. */
async function assertPureVegAllows(restaurantId, foodType) {
    if (foodType !== 'non-veg') return;
    const restaurant = await prisma.foodRestaurant.findUnique({
        where: { id: restaurantId },
        select: { pureVegRestaurant: true },
    });
    if (restaurant?.pureVegRestaurant === true) {
        throw new ValidationError('Pure veg restaurants can only add veg add-ons');
    }
}

const notifyAdminsOfAddonReview = (id, name, edited) =>
    void notifyAdminsSafely({
        title: edited ? 'Addon Changed: Approval Needed 🍟' : 'New Addon Approval Request 🍟',
        body: edited
            ? `Restaurant has edited the addon "${name}" and it needs approval again.`
            : `Restaurant has submitted a new addon "${name}" for approval.`,
        data: { type: 'approval_request', subType: 'addon', id },
    }).catch((err) => logger.warn(`Addon approval notification failed: ${err?.message || err}`));

export async function createRestaurantAddon(restaurantId, body = {}) {
    const rid = assertRestaurantId(restaurantId);

    const name = String(body?.name || '').trim();
    if (!name) throw new ValidationError('Add-on name is required');
    const price = toMenuPrice(body?.price, 'Price', { allowZero: true });
    await assertPureVegAllows(rid, normalizeAddonFoodType(body?.foodType));
    if (await nameIsTaken(rid, name)) throw new ValidationError('Add-on already exists');

    const foodIds = await sanitizeFoodIds(rid, body?.foodIds);

    const variantPriceRows = await resolveVariantPrices(rid, foodIds, body?.variantPrices);

    const addon = await prisma.foodAddon.create({
        data: {
            restaurantId: rid,
            draft: {
                name,
                description: String(body.description || '').trim(),
                foodType: normalizeAddonFoodType(body?.foodType),
                price,
                image: String(body.image || '').trim(),
                images: cleanImages(body.images),
            },
            published: undefined,
            foodIds,
            groupName: String(body?.group?.name || '').trim(),
            groupMinSelect: Number(body?.group?.minSelect) || 0,
            groupMaxSelect: Number(body?.group?.maxSelect) || 1,
            groupSortOrder: Number(body?.group?.sortOrder) || 0,
            approvalStatus: 'pending',
            requestedAt: new Date(),
            ...(variantPriceRows?.length
                ? { variantPrices: { create: variantPriceRows.map(({ variantId, price }) => ({ variantId, price })) } }
                : {}),
        },
        include: { variantPrices: true },
    });

    notifyAdminsOfAddonReview(addon.id, name, false);

    await invalidatePublicAddonCache();
    return serializeAddon(addon);
}

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const lower = (v) => oneLine(v).toLowerCase();
const lowerSet = (v) => new Set((Array.isArray(v) ? v : []).map(lower).filter(Boolean));

/**
 * Add-ons read off a menu photo and reviewed (menuPhotoImport.service.js).
 *
 * Each says where it goes: allDishes, or sections and dishes by name, matched
 * against this restaurant's menu. One that matches nothing is refused, because
 * an add-on with no dishes is offered on EVERY dish.
 *
 * The same name on the same dishes is never doubled or repriced here: at the
 * same price it is extended to the new dishes, at another price the reviewer is
 * told. The caller sends the admins one message for the whole import.
 */
export async function importRestaurantAddons(restaurant, list, { approvalStatus = 'pending' } = {}) {
    const results = { success: 0, failed: 0, details: [] };
    if (!list.length) return results;
    const rid = assertRestaurantId(restaurant.id);

    const [foods, current] = await Promise.all([
        prisma.foodItem.findMany({ where: { restaurantId: rid }, select: { id: true, name: true, categoryName: true } }),
        prisma.foodAddon.findMany({ where: live({ restaurantId: rid }), select: { id: true, draft: true, foodIds: true } }),
    ]);
    const groupSize = new Map();
    for (const a of list) {
        const g = lower(a?.group);
        if (g) groupSize.set(g, (groupSize.get(g) || 0) + 1);
    }

    for (const [index, raw] of list.entries()) {
        const name = oneLine(raw?.name).slice(0, 200);
        try {
            if (!name) throw new ValidationError('Add-on name is required');
            const price = toMenuPrice(raw?.price, 'Price', { allowZero: true });
            const foodType = normalizeAddonFoodType(raw?.foodType);
            if (restaurant.pureVegRestaurant === true && foodType === 'non-veg') {
                throw new ValidationError('Pure veg restaurants can only add veg add-ons');
            }

            let foodIds = [];
            if (raw?.allDishes !== true) {
                const dishes = lowerSet(raw?.dishes);
                const sections = lowerSet(raw?.sections);
                foodIds = foods
                    .filter((f) => dishes.has(lower(f.name)) || sections.has(lower(f.categoryName)))
                    .map((f) => f.id);
                if (!foodIds.length) throw new ValidationError('Choose the dishes this goes with; none of those named are on the menu');
            }

            const same = current.filter((a) => lower(a.draft?.name) === lower(name)
                && (!a.foodIds.length || !foodIds.length || a.foodIds.some((id) => foodIds.includes(id))));
            const otherPrice = same.find((a) => Number(a.draft?.price) !== price);
            if (otherPrice) {
                throw new ValidationError(`Already an add-on on these dishes at ₹${Number(otherPrice.draft?.price) || 0}. Change its price in Add-ons`);
            }
            if (same.length) {
                const existing = same[0];
                // Already on every dish stays that way; otherwise it gains the new ones.
                const merged = existing.foodIds.length && foodIds.length
                    ? [...new Set([...existing.foodIds, ...foodIds])]
                    : [];
                if (merged.length !== existing.foodIds.length) {
                    await prisma.foodAddon.update({ where: { id: existing.id }, data: { foodIds: merged } });
                    existing.foodIds = merged;
                }
                results.success += 1;
                continue;
            }

            const group = oneLine(raw?.group).slice(0, 120);
            const required = Boolean(group) && raw?.required === true;
            const asked = Math.min(20, Math.max(0, Math.trunc(Number(raw?.maxSelect)) || 0));
            // No limit printed: a required choice is one, extras may all be picked.
            const maxSelect = !group ? 1 : asked || (required ? 1 : Math.min(20, groupSize.get(lower(group)) || 1));
            const draft = { name, description: '', foodType, price, image: '', images: [] };
            const now = new Date();
            const addon = await prisma.foodAddon.create({
                data: {
                    restaurantId: rid,
                    draft,
                    foodIds,
                    groupName: group,
                    groupMinSelect: required ? 1 : 0,
                    groupMaxSelect: maxSelect,
                    requestedAt: now,
                    approvalStatus,
                    ...(approvalStatus === 'approved' ? { published: draft, approvedAt: now } : {}),
                },
                select: { id: true, draft: true, foodIds: true },
            });
            current.push(addon);
            results.success += 1;
        } catch (error) {
            const known = error instanceof ValidationError;
            if (!known) logger.error(`Menu import add-on "${name}" failed: ${error?.message || error}`);
            results.failed += 1;
            results.details.push({ index, item: name || 'Unknown add-on', error: known ? error.message : 'Could not be saved' });
        }
    }

    if (results.success) await invalidatePublicAddonCache();
    return results;
}

export async function updateRestaurantAddon(restaurantId, addonId, updateDto = {}) {
    const rid = assertRestaurantId(restaurantId);
    if (!isId(addonId)) throw new ValidationError('Invalid add-on id');
    const id = String(addonId);

    const existing = await prisma.foodAddon.findFirst({
        where: live({ id, restaurantId: rid }),
        include: { variantPrices: true },
    });
    if (!existing) return null;

    const data = {};

    if (updateDto?.isAvailable !== undefined) data.isAvailable = updateDto.isAvailable !== false;

    // Re-linking to menu items is not a content change, so this deliberately does
    // NOT reset approvalStatus the way a draft edit below does.
    if (updateDto?.foodIds !== undefined) {
        data.foodIds = await sanitizeFoodIds(rid, updateDto.foodIds);
    }

    // Also presentation, not content — no re-approval.
    if (updateDto?.group !== undefined) {
        const g = updateDto.group || {};
        data.groupName = String(g.name || '').trim();
        data.groupMinSelect = Number(g.minSelect) || 0;
        data.groupMaxSelect = Number(g.maxSelect) || 1;
        data.groupSortOrder = Number(g.sortOrder) || 0;
    }

    if (updateDto?.draft) {
        const d = updateDto.draft;
        // Merged onto what is already stored: Json columns are replaced whole,
        // so writing only the edited keys would erase the rest.
        const draft = { ...(existing.draft || {}) };

        if (d.name !== undefined) {
            const name = String(d.name || '').trim();
            if (!name) throw new ValidationError('Add-on name is required');
            if (name.length > 200) throw new ValidationError('Add-on name is too long');
            if (await nameIsTaken(rid, name, id)) throw new ValidationError('Add-on already exists');
            draft.name = name;
        }
        if (d.description !== undefined) draft.description = String(d.description || '').trim();
        if (d.foodType !== undefined) {
            const ft = String(d.foodType || '').trim().toLowerCase();
            if (ft !== 'veg' && ft !== 'non-veg') {
                throw new ValidationError('Food type must be veg or non-veg');
            }
            await assertPureVegAllows(rid, ft);
            draft.foodType = ft;
        }
        if (d.price !== undefined) {
            draft.price = toMenuPrice(d.price, 'Price', { allowZero: true });
        }
        if (d.image !== undefined) draft.image = String(d.image || '').trim();
        if (d.images !== undefined) draft.images = cleanImages(d.images);

        data.draft = draft;

        // Any draft content change must go through admin approval again.
        data.approvalStatus = 'pending';
        data.rejectionReason = '';
        data.requestedAt = new Date();
        data.approvedAt = null;
        data.rejectedAt = null;
    }

    // Prices are checked against the dishes the add-on will be attached to
    // after this save, not the ones it had before.
    const nextFoodIds = data.foodIds ?? existing.foodIds;
    const variantPriceRows = await resolveVariantPrices(rid, nextFoodIds, updateDto?.variantPrices);

    if (Object.keys(data).length === 0 && variantPriceRows === null) return serializeAddon(existing);

    const updated = await prisma.$transaction(async (tx) => {
        if (Object.keys(data).length) await tx.foodAddon.update({ where: { id }, data });
        await writeVariantPrices(tx, id, variantPriceRows);
        return tx.foodAddon.findUnique({ where: { id }, include: { variantPrices: true } });
    });
    // An edit sends it back to the approval queue; the admin has to hear of it.
    if (data.approvalStatus === 'pending') notifyAdminsOfAddonReview(id, updated?.draft?.name || '', true);
    await invalidatePublicAddonCache();
    return serializeAddon(updated);
}

export async function deleteRestaurantAddon(restaurantId, addonId) {
    const rid = assertRestaurantId(restaurantId);
    if (!isId(addonId)) throw new ValidationError('Invalid add-on id');

    // Soft delete, and only if it is still live — deleting twice must not
    // report success the second time.
    const { count } = await prisma.foodAddon.updateMany({
        where: live({ id: String(addonId), restaurantId: rid }),
        data: { isDeleted: true },
    });
    if (!count) return null;

    await invalidatePublicAddonCache();
    return { id: String(addonId) };
}
