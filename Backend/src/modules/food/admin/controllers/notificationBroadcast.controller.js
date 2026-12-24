import { sendResponse, sendError } from '../../../../utils/response.js';
import {
    createBroadcastNotification,
    getBroadcastNotifications,
    deleteBroadcastNotification,
    getBroadcastAudience,
    getLapsedCustomers
} from '../services/notificationBroadcast.service.js';
import { broadcastBranch } from '../../../../core/roles/adminScope.service.js';
import { runWithAdminScope } from '../../../../core/roles/adminScope.context.js';

export const createBroadcastNotificationController = async (req, res) => {
    try {
        // Saves ignore the header's branch (see zoneViewHeader), so it is applied
        // here: a broadcast sent with a branch picked used to reach everyone.
        // `branch` is what the page showed when Send was pressed; the header is
        // for pages loaded before it existed.
        const send = (branchLabel) => createBroadcastNotification({
            body: req.body, adminId: req.user?.userId, branchLabel,
        });
        const custom = String(req.body?.targetType || '').trim().toUpperCase() === 'CUSTOM';
        const pick = String(req.body?.branch ?? req.headers['x-admin-zone'] ?? '').trim();
        const { scope, label } = custom ? {} : await broadcastBranch(req.adminAccess, pick);
        const { broadcast, targetPreview, coupon } = scope
            ? await runWithAdminScope(scope, () => send(label))
            : await send('');
        // The full audience stays in the database; targetPreview shows who it is.
        const { targets, ...summary } = broadcast;
        return sendResponse(res, 201, 'Broadcast notification created successfully', {
            broadcast: summary, targetPreview, coupon,
        });
    } catch (error) {
        return sendError(res, error.statusCode || 500, error.message || 'Failed to create broadcast notification');
    }
};

/** Who it would reach: the branch in the header, as on every page read. */
export const getBroadcastAudienceController = async (req, res) => {
    try {
        return sendResponse(res, 200, 'Broadcast audience fetched', await getBroadcastAudience());
    } catch (error) {
        return sendError(res, error.statusCode || 500, error.message || 'Failed to fetch the audience');
    }
};

export const getBroadcastNotificationsController = async (req, res) => {
    try {
        const data = await getBroadcastNotifications({
            page: req.query?.page,
            limit: req.query?.limit
        });
        return sendResponse(res, 200, 'Broadcast notifications fetched successfully', data);
    } catch (error) {
        return sendError(res, error.statusCode || 500, error.message || 'Failed to fetch broadcast notifications');
    }
};

export const deleteBroadcastNotificationController = async (req, res) => {
    try {
        const data = await deleteBroadcastNotification(req.params?.id);
        return sendResponse(res, 200, 'Broadcast notification deleted successfully', data);
    } catch (error) {
        return sendError(res, error.statusCode || 500, error.message || 'Failed to delete broadcast notification');
    }
};

/**
 * Who a win-back campaign would reach, before one is sent.
 *
 * The same query the LAPSED broadcast resolves at send time, exposed on its
 * own so an admin can see the list -- and how much of it can actually receive
 * a push -- rather than finding out by messaging real customers.
 */
export const getLapsedCustomersController = async (req, res) => {
    try {
        const data = await getLapsedCustomers({
            days: req.query?.days,
            includeNeverOrdered: String(req.query?.includeNeverOrdered || '') === 'true',
            limit: req.query?.limit,
        });
        return sendResponse(res, 200, 'Lapsed customers fetched', data);
    } catch (error) {
        return sendError(res, error.statusCode || 500, error.message || 'Failed to fetch lapsed customers');
    }
};
