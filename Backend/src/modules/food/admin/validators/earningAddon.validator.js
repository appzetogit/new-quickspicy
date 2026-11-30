import { parseDayBound } from '../../../../utils/timezone.js';
import { z } from 'zod';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';

const addonUpsertSchema = z.object({
    title: z.string().min(1, 'Title is required'),
    criteria: z.enum(['orders', 'online_hours']).default('orders'),
    // Both accept 0 here; which one must be positive depends on the criteria,
    // and that is checked below once the shape is known.
    requiredOrders: z.number().int().min(0),
    requiredOnlineMinutes: z.number().int().min(0),
    earningAmount: z.number().positive('Earning amount must be greater than 0'),
    startDate: z.string().min(1, 'Start date is required'),
    endDate: z.string().min(1, 'End date is required'),
    maxRedemptions: z.number().int().min(1).nullable().optional()
});

export const validateEarningAddonUpsertDto = (body) => {
    const normalized = {
        title: typeof body?.title === 'string' ? body.title.trim() : '',
        criteria: body?.criteria === 'online_hours' ? 'online_hours' : 'orders',
        requiredOrders: Number(body?.requiredOrders) || 0,
        // Accepts hours from the form and stores minutes, so an admin types
        // "8" rather than "480" and the database never holds a fraction.
        requiredOnlineMinutes:
            body?.requiredOnlineMinutes !== undefined
                ? Number(body.requiredOnlineMinutes) || 0
                : Math.round((Number(body?.requiredOnlineHours) || 0) * 60),
        earningAmount: Number(body?.earningAmount),
        startDate: body?.startDate ? String(body.startDate) : '',
        endDate: body?.endDate ? String(body.endDate) : '',
        maxRedemptions:
            body?.maxRedemptions === null || body?.maxRedemptions === undefined || body?.maxRedemptions === ''
                ? null
                : Number(body.maxRedemptions)
    };

    const result = addonUpsertSchema.safeParse(normalized);
    if (!result.success) {
        throw new ValidationError(result.error.errors[0].message);
    }

    // Whole days in India time, not midnight UTC (5:30 AM IST), which cut the
    // last day short and started the first one early.
    const startDate = parseDayBound(result.data.startDate, 'start');
    const endDate = parseDayBound(result.data.endDate, 'end');
    if (!startDate || !endDate) {
        throw new ValidationError('Invalid startDate or endDate');
    }
    if (endDate <= startDate) {
        throw new ValidationError('End date must be after start date');
    }

    if (result.data.criteria === 'online_hours' && result.data.requiredOnlineMinutes < 1) {
        throw new ValidationError('Required online time must be at least 1 minute');
    }
    const hasTiers = Array.isArray(body?.tiers) && body.tiers.length > 0;
    if (result.data.criteria === 'orders' && result.data.requiredOrders < 1 && !hasTiers) {
        throw new ValidationError('Required orders must be at least 1');
    }

    return {
        title: result.data.title,
        criteria: result.data.criteria,
        requiredOrders: result.data.requiredOrders,
        requiredOnlineMinutes: result.data.requiredOnlineMinutes,
        earningAmount: result.data.earningAmount,
        startDate,
        endDate,
        maxRedemptions: result.data.maxRedemptions ?? null,
        // Passed through only when sent; the service checks them (ids exist,
        // slabs well formed) and leaves unsent ones as they are on update.
        ...pick(body, ['description', 'zoneIds', 'cohortIds', 'recurrence', 'autoCredit', 'tiers'])
    };
};

const pick = (body, keys) =>
    Object.fromEntries(keys.filter((k) => body && body[k] !== undefined).map((k) => [k, body[k]]));

export const validateToggleEarningAddonStatusDto = (body) => {
    const status = body?.status ? String(body.status) : '';
    if (!['active', 'inactive'].includes(status)) {
        throw new ValidationError('Invalid status');
    }
    return { status };
};

export const validateEarningAddonHistoryActionDto = (body) => {
    const notes = body?.notes != null ? String(body.notes) : '';
    const reason = body?.reason != null ? String(body.reason) : '';
    return { notes: notes.trim(), reason: reason.trim() };
};

export const validateCheckCompletionsDto = (body) => {
    const deliveryPartnerId = body?.deliveryPartnerId ? String(body.deliveryPartnerId) : '';
    const force = Boolean(body?.force);
    
    const isValidId = isId(deliveryPartnerId);
    if (!deliveryPartnerId || (!isValidId && deliveryPartnerId !== 'all')) {
        throw new ValidationError('Invalid deliveryPartnerId');
    }
    return { deliveryPartnerId, force };
};

