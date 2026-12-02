import { z } from '../../../../utils/zod.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { toMenuPrice } from './restaurant.validator.js';

/** A required add-on price, 0 allowed, capped like a dish (blank no longer becomes 0). */
const addonPrice = (label) => z.any().transform((value, ctx) => {
    try {
        return toMenuPrice(value, label, { allowZero: true });
    } catch (err) {
        ctx.addIssue({ code: 'custom', message: err.message });
        return z.NEVER;
    }
});

/** Query-string booleans: 'false' and '0' are false (z.coerce.boolean read them as true). */
const queryBoolean = z.preprocess((v) => {
    const s = String(v ?? '').trim().toLowerCase();
    if (v === true || s === 'true' || s === '1') return true;
    if (v === false || s === 'false' || s === '0' || s === '') return false;
    return v;
}, z.boolean());

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid menu item id');

/** Empty/omitted = the add-on applies to the whole menu, as before this field existed. */
const foodIdsSchema = z.array(objectId).max(200).optional();

/** Presentation/selection rules for the Zomato-style grouped item sheet. */
const groupSchema = z
    .object({
        name: z.string().max(120).optional().default(''),
        minSelect: z.coerce.number().int().min(0).max(20).optional().default(0),
        maxSelect: z.coerce.number().int().min(1).max(20).optional().default(1),
        sortOrder: z.coerce.number().int().min(0).max(999).optional().default(0)
    })
    .refine((g) => g.maxSelect >= g.minSelect, {
        message: 'maxSelect must be greater than or equal to minSelect'
    })
    .optional();

/**
 * What this add-on costs on individual dish variants. Left out means the
 * add-on's own price applies; the service checks the variants belong to this
 * restaurant and to the dishes the add-on is attached to.
 */
const variantPricesSchema = z
    .array(
        z.object({
            variantId: objectId,
            price: addonPrice('Add-on variant price'),
        }),
    )
    .max(50)
    .optional();

/** The moderated content: what admin approves. Excludes foodIds by design. */
const addonContentSchema = z.object({
    name: z.string().min(1, 'Add-on name is required').max(200),
    description: z.string().max(2000).optional().default(''),
    foodType: z.enum(['veg', 'non-veg']).optional().default('veg'),
    price: addonPrice('Price'),
    image: z.string().max(2000).optional().default(''),
    images: z.array(z.string().max(2000)).max(10).optional().default([])
});

/** Create takes a flat body, so foodIds rides along with the content here. */
const addonPayloadSchema = addonContentSchema.extend({
    foodIds: foodIdsSchema,
    group: groupSchema,
    variantPrices: variantPricesSchema
});

const listSchema = z.object({
    foodId: objectId.optional(),
    includeDeleted: queryBoolean.optional(),
    status: z.enum(['pending', 'approved', 'rejected']).optional(),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    search: z.string().max(80).optional()
});

// Only the fields sent. zod 4's .partial() would still fill the defaults in
// (description '', foodType 'veg', ...) and the draft would overwrite them.
const addonDraftSchema = z.object(Object.fromEntries(
    Object.entries(addonContentSchema.shape).map(([k, s]) => [k, (s instanceof z.ZodDefault ? s.unwrap() : s).optional()]),
));

const updateSchema = z.object({
    draft: addonDraftSchema.optional(),
    isAvailable: z.boolean().optional(),
    // Top-level: re-linking an add-on to menu items does not need re-approval.
    foodIds: foodIdsSchema,
    group: groupSchema,
    variantPrices: variantPricesSchema
});

export const validateAddonListQuery = (query) => {
    const result = listSchema.safeParse(query);
    if (!result.success) {
        throw new ValidationError(result.error.issues[0]?.message || 'Invalid query');
    }
    return result.data;
};

export const validateAddonCreateDto = (body) => {
    const result = addonPayloadSchema.safeParse(body);
    if (!result.success) {
        throw new ValidationError(result.error.issues[0]?.message || 'Invalid add-on data');
    }
    const d = result.data;
    const images = Array.isArray(d.images) ? d.images.filter(Boolean) : [];
    const image = d.image || images[0] || '';
    return { ...d, images, image };
};

export const validateAddonUpdateDto = (body) => {
    const result = updateSchema.safeParse(body);
    if (!result.success) {
        throw new ValidationError(result.error.issues[0]?.message || 'Invalid add-on data');
    }
    const d = result.data;
    let draft = d.draft;
    if (draft) {
        const images = Array.isArray(draft.images) ? draft.images.filter(Boolean) : undefined;
        const image = draft.image !== undefined ? draft.image : (images && images[0]) ? images[0] : undefined;
        draft = { ...draft, ...(images !== undefined ? { images } : {}), ...(image !== undefined ? { image } : {}) };
    }
    return { ...d, ...(draft ? { draft } : {}) };
};
