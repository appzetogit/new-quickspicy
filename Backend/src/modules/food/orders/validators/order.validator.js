import { z } from '../../../../utils/zod.js';
import { ValidationError } from '../../../../core/auth/errors.js';

const orderItemSchema = z.object({
    itemId: z.string().min(1, 'Item id required'),
    name: z.string().min(1, 'Item name required'),
    variantId: z.string().optional(),
    variantName: z.string().optional(),
    variantPrice: z.number().finite().min(0).optional(),
    price: z.number().finite().min(0),
    otherPrice: z.number().finite().min(0).optional(),
    quantity: z.number().finite().int().min(1),
    isVeg: z.boolean().optional().default(true),
    image: z.string().optional(),
    notes: z.string().optional(),
    /**
     * Add-ons chosen for this line.
     *
     * Zod strips keys it does not declare, so omitting this discarded the
     * customer's add-ons before any pricing code could see them — the reason
     * they were never billed and never appeared on the order.
     *
     * Ids or names, as strings or objects, because the shipped apps send names
     * while a corrected client sends ids. Nothing here is trusted for price:
     * resolveOrderCartItems looks each one up against the restaurant's
     * published add-ons and ignores anything it cannot identify.
     */
    addons: z
        .array(
            z.union([
                z.string(),
                z.object({
                    addonId: z.string().optional(),
                    id: z.string().optional(),
                    name: z.string().optional()
                })
            ])
        )
        .optional()
});

const addressSchema = z.object({
    label: z.enum(['Home', 'Office', 'Other']).optional(),
    name: z.string().optional(),
    fullName: z.string().optional(),
    // Trimmed: "   " passed as a street and was saved as an empty one (QA #108).
    street: z.string().trim().min(1, 'Street required'),
    additionalDetails: z.string().optional(),
    city: z.string().trim().min(1, 'City required'),
    state: z.string().trim().min(1, 'State required'),
    zipCode: z.string().optional(),
    phone: z.string().optional(),
    // A pin sent flat, as saved addresses carry it. Undeclared, zod dropped it.
    latitude: z.unknown().optional(),
    longitude: z.unknown().optional(),
    location: z
        .object({
            type: z.literal('Point').optional(),
            coordinates: z.tuple([z.number().finite(), z.number().finite()]).optional()
        })
        .optional()
});

/** Up to two offers; older apps send one couponCode instead. */
const couponCodesSchema = z.array(z.string()).max(2, 'At most two offers can be used on one order').nullish();

const pricingSchema = z.object({
    subtotal: z.number().finite().min(0),
    tax: z.number().finite().min(0).optional(),
    packagingFee: z.number().finite().min(0).optional(),
    deliveryFee: z.number().finite().min(0).optional(),
    platformFee: z.number().finite().min(0).optional(),
    discount: z.number().finite().min(0).optional(),
    total: z.number().finite().min(0),
    currency: z.string().optional(),
    couponCode: z.string().nullable().optional(),
    couponCodes: couponCodesSchema
});

export function validateCalculateOrderDto(body) {
    const schema = z.object({
        items: z.array(orderItemSchema).min(1, 'At least one item required'),
        restaurantId: z.string().min(1, 'Restaurant id required'),
        deliveryAddressId: z.string().optional(),
        zoneId: z.string().optional(),
        couponCode: z.string().optional(),
        couponCodes: couponCodesSchema,
        // Zod drops keys a schema does not name. Without this line the tip
        // was silently removed before pricing ever saw it.
        tipAmount: z.number().finite().min(0, 'Tip cannot be negative').optional(),
        deliveryFleet: z.string().optional(),
        deliveryMode: z.enum(['basic', 'quick']).optional(),
        deliveryAddress: z
            .object({
                location: z
                    .object({
                        coordinates: z.tuple([z.number().finite(), z.number().finite()]).optional()
                    })
                    .optional()
            })
            .passthrough()
            .optional(),
        scheduledAt: z.string().datetime().optional()
    });
    const result = schema.safeParse(body);
    if (!result.success) {
        const first = result.error.issues?.[0];
        const path = first?.path?.length ? first.path.join('.') : '';
        const msg = path ? `${path}: ${first?.message || 'Validation failed'}` : first?.message || 'Validation failed';
        throw new ValidationError(msg);
    }
    return result.data;
}

/** The person a gift / "order for someone else" is delivered to. */
export const RECIPIENT_PHONE_RE = /^[6-9]\d{9}$/;
const recipientSchema = z.object({
    name: z
        .string({ error: (iss) => (iss.input === undefined ? 'Receiver name required' : undefined) })
        .trim()
        .min(1, "Enter the receiver's name")
        .max(60, "Receiver's name can be at most 60 characters"),
    phone: z
        .string({ error: (iss) => (iss.input === undefined ? 'Receiver phone required' : undefined) })
        .trim()
        .regex(RECIPIENT_PHONE_RE, "Enter the receiver's 10-digit mobile number"),
});

export function validateCreateOrderDto(body) {
    const schema = z.object({
        // Delivered to someone else: the order is still the logged-in user's
        // (they pay, they get the pushes and the OTP), but the rider calls the
        // receiver. Declared so zod does not strip them.
        orderForSomeoneElse: z.boolean().optional(),
        recipient: z.unknown().optional(),
        items: z.array(orderItemSchema).min(1, 'At least one item required'),
        address: addressSchema,
        restaurantId: z.string().min(1, 'Restaurant id required'),
        restaurantName: z.string().optional(),
        customerName: z.string().optional(),
        customerPhone: z.string().optional(),
        pricing: pricingSchema,
        tipAmount: z.number().finite().min(0, 'Tip cannot be negative').optional(),
        deliveryFleet: z.string().optional(),
        note: z.string().optional(),
        deliveryInstructions: z.string().optional(),
        deliveryMode: z.enum(['basic', 'quick']).optional(),
        sendCutlery: z.boolean().optional(),
        // 'cash' is true COD, collected as notes at the door.
        // 'razorpay_qr' is the same pay-at-delivery flow, collected by QR instead.
        // 'cash' is accepted here regardless so the service can return the friendly
        // "not available" message when COD_ENABLED is off, rather than a generic
        // enum error that names every method.
        paymentMethod: z.enum(['razorpay', 'razorpay_qr', 'card', 'wallet', 'cash'], {
            error: 'Unsupported payment method',
        }),
        // Pay what the wallet can now and the rest online ('razorpay') or in
        // cash to the rider ('cash').
        useWallet: z.boolean().optional(),
        zoneId: z.string().nullable().optional(),
        scheduledAt: z.string().datetime().optional()
    });
    const result = schema.safeParse(body);
    if (!result.success) {
        const msg = result.error.issues?.[0]?.message || 'Validation failed';
        throw new ValidationError(msg);
    }
    return normalizeRecipientFields(result.data);
}

/**
 * Checks and tidies the "order for someone else" fields on a create DTO.
 * Shared by the HTTP validator and createOrder itself, so the rules hold
 * whichever way an order is created.
 */
export function normalizeRecipientFields(dto) {
    const data = { ...(dto || {}) };
    if (data.orderForSomeoneElse === true) {
        if (!data.recipient || typeof data.recipient !== 'object') {
            throw new ValidationError("Add the receiver's name and phone number");
        }
        const r = recipientSchema.safeParse(data.recipient);
        if (!r.success) {
            throw new ValidationError(r.error.issues?.[0]?.message || 'Invalid receiver details');
        }
        data.recipient = r.data;
        // The receiver must be priced and routed from their own pin, never a
        // fallback to the account's default address.
        const coords = data.address?.location?.coordinates;
        if (!Array.isArray(coords) || coords.length !== 2 || !coords.every(Number.isFinite)) {
            throw new ValidationError("The receiver's address needs a location on the map");
        }
    } else {
        // Without the flag these are ignored, so an order behaves as before.
        delete data.recipient;
        data.orderForSomeoneElse = false;
    }
    return data;
}

export function validateVerifyPaymentDto(body) {
    const schema = z.object({
        orderId: z.string().min(1, 'Order id required'),
        // Razorpay's three; a Cashfree order needs only orderId (the server asks Cashfree).
        razorpayOrderId: z.string().optional(),
        razorpayPaymentId: z.string().optional(),
        razorpaySignature: z.string().optional(),
        cashfreeOrderId: z.string().optional(),
    });
    const result = schema.safeParse(body);
    if (!result.success) {
        const msg = result.error.issues?.[0]?.message || 'Validation failed';
        throw new ValidationError(msg);
    }
    return result.data;
}

export function validateCancelOrderDto(body) {
    const schema = z.object({
        reason: z.string().optional()
    });
    const result = schema.safeParse(body || {});
    if (!result.success) {
        throw new ValidationError(result.error.issues?.[0]?.message || 'Validation failed');
    }
    return result.data;
}

export function validateOrderStatusDto(body) {
    const schema = z.object({
        orderStatus: z.enum([
            'confirmed',
            'preparing',
            'ready_for_pickup',
            'picked_up',
            'delivered',
            'cancelled_by_restaurant'
        ]),
        note: z.string().optional()
    });
    const result = schema.safeParse(body);
    if (!result.success) {
        throw new ValidationError(result.error.issues?.[0]?.message || 'Validation failed');
    }
    return result.data;
}

export function validateAssignDeliveryDto(body) {
    const schema = z.object({
        deliveryPartnerId: z.string().min(1, 'Delivery partner id required')
    });
    const result = schema.safeParse(body);
    if (!result.success) {
        throw new ValidationError(result.error.issues?.[0]?.message || 'Validation failed');
    }
    return result.data;
}

export function validateDispatchSettingsDto(body) {
    const schema = z.object({
        dispatchMode: z.enum(['auto', 'manual']),
        manualAcceptWindowSeconds: z.number().finite().int().min(30).max(900).optional(),
        manualQueueAlertMinutes: z.number().finite().int().min(1).max(120).optional(),
        riderAcceptWindowSeconds: z.number().finite().int().min(15).max(300).optional(),
        maxActiveOrdersPerRider: z.number().finite().int().min(1).max(5).optional(),
        // Limits are checked in updateDispatchSettings.
        maxRequestsPerRider: z.number().finite().int().optional(),
        retryIntervalSeconds: z.number().finite().int().nullable().optional(),
        restaurantArrivalMeters: z.number().finite().int().optional(),
        customerArrivalMeters: z.number().finite().int().optional()
    });
    const result = schema.safeParse(body);
    if (!result.success) {
        throw new ValidationError(result.error.issues?.[0]?.message || 'Validation failed');
    }
    return result.data;
}

export function validateOrderRatingsDto(body) {
    const schema = z.object({
        // Each can be sent on its own: the delivered screen rates only the
        // rider, the order sheet rates the food. At least one is required.
        restaurantRating: z.number().finite().int().min(1).max(5).optional(),
        deliveryPartnerRating: z.number().finite().int().min(1).max(5).optional(),
        restaurantComment: z.string().max(500).optional(),
        deliveryPartnerComment: z.string().max(500).optional(),
        // Per-dish ratings. Optional, so a customer can rate the restaurant
        // without being forced to score every item.
        itemRatings: z
            .array(
                z.object({
                    itemId: z.string().min(1),
                    rating: z.number().finite().min(1).max(5),
                    comment: z.string().max(500).optional()
                })
            )
            .max(50)
            .optional()
    }).refine((b) => b.restaurantRating != null || b.deliveryPartnerRating != null, {
        message: 'Choose a rating for the food or the delivery partner',
    });
    const result = schema.safeParse(body || {});
    if (!result.success) {
        throw new ValidationError(result.error.issues?.[0]?.message || 'Validation failed');
    }
    return result.data;
}

/** Delivery partner rating the customer after handover. */
export function validateCustomerRatingDto(body) {
    const schema = z.object({
        rating: z.number().finite().min(1).max(5),
        comment: z.string().max(500).optional()
    });
    const result = schema.safeParse(body || {});
    if (!result.success) {
        throw new ValidationError(result.error.issues?.[0]?.message || 'Validation failed');
    }
    return result.data;
}
