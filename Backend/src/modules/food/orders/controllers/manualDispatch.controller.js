import { ForbiddenError, ValidationError } from '../../../../core/auth/errors.js';
import { isId } from '../../../../utils/helpers.js';
import { updateDispatchSettings } from '../services/order-dispatch.service.js';
import {
    assignRiderToOrders,
    assignExternalRider,
    listEligibleRiders,
    listManualQueue,
    listZoneDispatchModes,
    setZoneAutoOffline,
    setZoneDispatchMode,
    setZoneRidersFromZoneOnly,
    withdrawManualAssignment,
} from '../services/manualDispatch.service.js';

const ok = (res, data, message = 'OK') => res.status(200).json({ success: true, message, data });
const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);
const requireId = (v, label) => {
    if (!isId(v)) throw new ValidationError(`Invalid ${label}`);
    return String(v);
};

/** Global mode + every zone's own mode. */
export const getDispatchSettings = wrap(async (req, res) => ok(res, await listZoneDispatchModes()));

/** The platform-wide default: super admin only. */
export const updateGlobalDispatch = wrap(async (req, res) => {
    if (req.adminScope) throw new ForbiddenError('Only the super admin can change the platform-wide dispatch mode');
    const body = req.body || {};
    if (!['auto', 'manual'].includes(body.dispatchMode)) throw new ValidationError('Choose automatic or manual');
    await updateDispatchSettings(body.dispatchMode, req.user?.userId, body);
    ok(res, await listZoneDispatchModes(), 'Dispatch settings updated');
});

/** One zone: 'auto', 'manual' or null (follow the platform default). City admins: their zones only. */
export const updateZoneDispatch = wrap(async (req, res) => {
    const body = req.body || {};
    const zoneId = requireId(req.params.zoneId, 'zone');
    const hasFlag = Object.prototype.hasOwnProperty.call(body, 'ridersFromZoneOnly');
    if (hasFlag && typeof body.ridersFromZoneOnly !== 'boolean') {
        throw new ValidationError('ridersFromZoneOnly must be true or false');
    }
    const hasOffline = Object.prototype.hasOwnProperty.call(body, 'riderAutoOfflineTime');
    // dispatchMode keeps its old meaning (absent or null = platform default),
    // except that a body carrying only the other settings leaves the mode alone.
    const setMode = !(hasFlag || hasOffline) || Object.prototype.hasOwnProperty.call(body, 'dispatchMode');
    const mode = body.dispatchMode ?? null;
    if (setMode && ![null, 'auto', 'manual'].includes(mode)) throw new ValidationError('Choose default, automatic or manual');

    const result = setMode ? await setZoneDispatchMode(zoneId, mode) : { zoneId };
    if (hasOffline) Object.assign(result, await setZoneAutoOffline(zoneId, body.riderAutoOfflineTime));
    if (hasFlag) Object.assign(result, await setZoneRidersFromZoneOnly(zoneId, body.ridersFromZoneOnly));
    ok(res, result, 'Zone dispatch settings updated');
});

export const getQueue = wrap(async (req, res) => ok(res, await listManualQueue()));

export const getEligibleRiders = wrap(async (req, res) =>
    ok(
        res,
        await listEligibleRiders(requireId(req.params.id, 'order'), {
            includeOffline: ['1', 'true'].includes(String(req.query.includeOffline || '')),
            search: String(req.query.search || ''),
            offlinePage: Number(req.query.offlinePage) || 1,
        }),
    ),
);

export const assignRider = wrap(async (req, res) => {
    const body = req.body || {};
    // alsoOrderIds: more waiting orders of the same restaurant for this rider.
    const also = Array.isArray(body.alsoOrderIds) ? body.alsoOrderIds.slice(0, 10) : [];
    const result = await assignRiderToOrders(
        [req.params.id, ...also].map((id) => requireId(id, 'order')),
        requireId(body.deliveryPartnerId, 'rider'),
        req.user?.userId,
        { force: body.force === true, reason: body.reason || '' },
    );
    const count = result.assigned.length > 1 ? `${result.assigned.length} orders assigned` : 'Assigned';
    const missed = result.failed.map((f) => ` #${f.displayId} was not: ${f.message}.`).join('');
    ok(res, result, `${count} to ${result.assignedTo.name}. Waiting for them to accept.${missed}`);
});

export const assignOutsideRider = wrap(async (req, res) => {
    const body = req.body || {};
    const result = await assignExternalRider(requireId(req.params.id, 'order'), req.user?.userId, {
        provider: body.provider,
        name: body.name,
        phone: body.phone,
    });
    ok(res, result, `Assigned to ${result.assignedTo.name}`);
});

export const unassignRider = wrap(async (req, res) =>
    ok(res, await withdrawManualAssignment(requireId(req.params.id, 'order'), req.user?.userId), 'Assignment cancelled'),
);
