import { z } from '../../../../utils/zod.js';
import { ValidationError } from '../../../../core/auth/errors.js';

// Any label is accepted here; the service's normalizeLabel folds it onto the
// three the schema stores. Rejecting outright meant the apps had to know the
// exact wording — the user app's "House" chip 400'd, so those customers could
// not save an address at all.
// No default: it only ever sat under .optional(), where zod 3 never applied
// it, and an update must not reset the label to Home.
const labelSchema = z.string().trim().max(50);

const coordSchema = z
    .number()
    .finite()
    .refine((n) => Math.abs(n) <= 180, 'Invalid coordinate');

const createAddressSchema = z.object({
    label: labelSchema.optional(),
    // "Save as": the customer's own name for it ("Mom's house"), with label Other.
    customLabel: z.string().trim().max(40, 'Address name can be at most 40 characters').nullable().optional(),
    // Trimmed before the check: "   " is not a street.
    street: z.string().trim().min(1, 'Street is required').max(200),
    additionalDetails: z.string().max(500).optional().or(z.literal('')).transform((s) => String(s || '').trim()),
    // Trimmed before the check: "   " is not a city.
    city: z.string().trim().min(1, 'City is required').max(100),
    // Trimmed before the check: "   " is not a state.
    state: z.string().trim().min(1, 'State is required').max(100),
    zipCode: z.string().max(20).optional().or(z.literal('')).transform((s) => String(s || '').trim()),
    phone: z.string().max(20).optional().or(z.literal('')).transform((s) => String(s || '').trim()),
    // Who receives orders here, when not the account holder; phone is theirs.
    contactName: z.string().trim().max(60, "Receiver's name can be at most 60 characters").nullable().optional(),
    latitude: z.number().finite().min(-90).max(90),
    longitude: coordSchema
});

const updateAddressSchema = createAddressSchema.partial();

export const validateCreateAddressDto = (body) => {
    const result = createAddressSchema.safeParse(body);
    if (!result.success) {
        throw new ValidationError(result.error.issues[0].message);
    }
    return result.data;
};

export const validateUpdateAddressDto = (body) => {
    const result = updateAddressSchema.safeParse(body);
    if (!result.success) {
        throw new ValidationError(result.error.issues[0].message);
    }
    if (!Object.keys(result.data || {}).length) {
        throw new ValidationError('No fields to update');
    }
    return result.data;
};

