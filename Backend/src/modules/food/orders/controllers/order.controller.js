import { sendError, sendResponse } from '../../../../utils/response.js';
import { getOrderInvoice, renderInvoiceHtml } from '../services/invoice.service.js';
import { renderInvoicePdf } from '../services/invoicePdf.js';
import { tipAfterDelivery } from '../services/orderTip.service.js';
import * as orderService from '../services/order.service.js';
import * as foodOrderPaymentService from '../services/foodOrderPayment.service.js';
import {
    validateCalculateOrderDto,
    validateCreateOrderDto,
    validateVerifyPaymentDto,
    validateCancelOrderDto,
    validateOrderStatusDto,
    validateAssignDeliveryDto,
    validateDispatchSettingsDto,
    validateOrderRatingsDto,
    validateCustomerRatingDto
} from '../validators/order.validator.js';

export async function calculateOrderController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const dto = validateCalculateOrderDto(req.body);
        const result = await orderService.calculateOrder(userId, dto);
        return sendResponse(res, 200, 'Pricing calculated', result);
    } catch (err) {
        next(err);
    }
}

export async function createOrderController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const dto = validateCreateOrderDto(req.body);
        const result = await orderService.createOrder(userId, dto);
        return sendResponse(res, 201, 'Order placed successfully', result);
    } catch (err) {
        next(err);
    }
}

export async function verifyPaymentController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const dto = validateVerifyPaymentDto(req.body);
        const result = await orderService.verifyPayment(userId, dto);
        return sendResponse(res, 200, 'Payment verified', result);
    } catch (err) {
        next(err);
    }
}

export async function abandonOnlinePaymentController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.abandonOnlinePaymentOrder(userId, orderId);
        return sendResponse(res, 200, 'Payment abandoned', result);
    } catch (err) {
        next(err);
    }
}

export async function listOrdersUserController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const result = await orderService.listOrdersUser(userId, req.query);
        return sendResponse(res, 200, 'Orders retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function getOrderByIdUserController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.getOrderById(orderId, { userId });
        return sendResponse(res, 200, 'Order retrieved', { order });
    } catch (err) {
        next(err);
    }
}

export async function getOrderDropOtpUserController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.getDropOtpUser(orderId, userId);
        return sendResponse(res, 200, 'Drop OTP retrieved', result);
    } catch (err) {
        next(err);
    }
}

/** Ledger rows from `food_order_payments` (append-only audit trail) */
export async function getOrderPaymentsUserController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await foodOrderPaymentService.listFoodOrderPaymentsForUser(orderId, userId);
        return sendResponse(res, 200, 'Payment history', result);
    } catch (err) {
        next(err);
    }
}

export async function cancelOrderController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const dto = validateCancelOrderDto(req.body);
        const order = await orderService.cancelOrder(orderId, userId, dto.reason);
        return sendResponse(res, 200, 'Order cancelled', { order });
    } catch (err) {
        next(err);
    }
}

export async function submitOrderRatingsController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const dto = validateOrderRatingsDto(req.body);
        const order = await orderService.submitOrderRatings(orderId, userId, dto);
        return sendResponse(res, 200, 'Ratings submitted successfully', { order });
    } catch (err) {
        next(err);
    }
}

export async function rateCustomerDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const dto = validateCustomerRatingDto(req.body);
        const result = await orderService.submitCustomerRating(
            req.params.orderId,
            deliveryPartnerId,
            dto
        );
        return sendResponse(res, 200, 'Customer rated successfully', result);
    } catch (err) {
        next(err);
    }
}

export async function updateOrderInstructionsController(req, res, next) {
    try {
        const userId = req.user?.userId;
        const orderId = req.params.orderId;
        const instructions = req.body.instructions;
        const order = await orderService.updateOrderInstructions(orderId, userId, instructions);
        return sendResponse(res, 200, 'Instructions updated successfully', { order });
    } catch (err) {
        next(err);
    }
}

export async function getDispatchSettingsController(req, res, next) {
    try {
        const result = await orderService.getDispatchSettings();
        return sendResponse(res, 200, 'Dispatch settings retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function updateDispatchSettingsController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const dto = validateDispatchSettingsDto(req.body);
        const result = await orderService.updateDispatchSettings(dto.dispatchMode, adminId, dto);
        return sendResponse(res, 200, 'Dispatch settings updated', result);
    } catch (err) {
        next(err);
    }
}

export async function listOrdersRestaurantController(req, res, next) {
    try {
        const restaurantId = req.user?.userId;
        const result = await orderService.listOrdersRestaurant(restaurantId, req.query);
        return sendResponse(res, 200, 'Orders retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function getOrderByIdRestaurantController(req, res, next) {
    try {
        const restaurantId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.getOrderById(orderId, { restaurantId });
        return sendResponse(res, 200, 'Order retrieved', { order });
    } catch (err) {
        next(err);
    }
}

export async function updateOrderStatusRestaurantController(req, res, next) {
    try {
        const restaurantId = req.user?.userId;
        const orderId = req.params.orderId;
        const dto = validateOrderStatusDto(req.body);
        const order = await orderService.updateOrderStatusRestaurant(orderId, restaurantId, dto.orderStatus, dto.note);
        return sendResponse(res, 200, 'Order status updated', { order });
    } catch (err) {
        next(err);
    }
}

export async function listOrdersAvailableDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const result = await orderService.listOrdersAvailableDelivery(deliveryPartnerId, req.query);
        return sendResponse(res, 200, 'Orders retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function acceptOrderDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.acceptOrderDelivery(orderId, deliveryPartnerId);
        return sendResponse(res, 200, 'Order accepted', { order });
    } catch (err) {
        next(err);
    }
}

export async function rejectOrderDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.rejectOrderDelivery(orderId, deliveryPartnerId);
        return sendResponse(res, 200, 'Order rejected', { order });
    } catch (err) {
        next(err);
    }
}

export async function confirmReachedPickupDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.confirmReachedPickupDelivery(orderId, deliveryPartnerId, { lat: req.body?.lat ?? req.body?.latitude, lng: req.body?.lng ?? req.body?.longitude });
        return sendResponse(res, 200, 'Reached pickup confirmed', { order });
    } catch (err) {
        next(err);
    }
}

export async function confirmPickupDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const { billImageUrl } = req.body;
        const order = await orderService.confirmPickupDelivery(orderId, deliveryPartnerId, billImageUrl);
        return sendResponse(res, 200, 'Pickup confirmed', { order });
    } catch (err) {
        next(err);
    }
}

export async function confirmReachedDropDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.confirmReachedDropDelivery(orderId, deliveryPartnerId, { lat: req.body?.lat ?? req.body?.latitude, lng: req.body?.lng ?? req.body?.longitude });
        return sendResponse(res, 200, 'Reached drop confirmed', { order });
    } catch (err) {
        next(err);
    }
}

export async function verifyDropOtpDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const { otp } = req.body;
        const result = await orderService.verifyDropOtpDelivery(orderId, deliveryPartnerId, otp);
        return sendResponse(res, 200, 'OTP verified', { order: result.order });
    } catch (err) {
        next(err);
    }
}

export async function completeDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.completeDelivery(orderId, deliveryPartnerId, req.body || {});
        return sendResponse(res, 200, 'Delivery completed', { order });
    } catch (err) {
        next(err);
    }
}

export async function updateOrderStatusDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const dto = validateOrderStatusDto(req.body);
        const order = await orderService.updateOrderStatusDelivery(orderId, deliveryPartnerId, dto.orderStatus);
        return sendResponse(res, 200, 'Order status updated', { order });
    } catch (err) {
        next(err);
    }
}

export async function getActiveTripsDeliveryController(req, res, next) {
    try {
        const orders = await orderService.getActiveTripsDelivery(req.user?.userId);
        return sendResponse(res, 200, 'Active trips retrieved', { orders });
    } catch (err) {
        next(err);
    }
}

export async function getCurrentTripDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const order = await orderService.getCurrentTripDelivery(deliveryPartnerId);
        return sendResponse(res, 200, 'Current trip retrieved', { activeOrder: order });
    } catch (err) {
        next(err);
    }
}

export async function createCollectQrController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const customerInfo = req.body || {};
        const result = await orderService.createCollectQr(orderId, deliveryPartnerId, customerInfo);
        return sendResponse(res, 200, 'QR created', result);
    } catch (err) {
        next(err);
    }
}

export async function getOrderByIdDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.getOrderById(orderId, { deliveryPartnerId });
        return sendResponse(res, 200, 'Order retrieved', { order });
    } catch (err) {
        next(err);
    }
}


export async function getPaymentStatusController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.getPaymentStatus(orderId, deliveryPartnerId);
        return sendResponse(res, 200, 'Payment status retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function switchToCashController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.switchToCash(orderId, deliveryPartnerId);
        return sendResponse(res, 200, 'Switched to cash collection', result);
    } catch (err) {
        next(err);
    }
}


export async function listOrdersAdminController(req, res, next) {
    try {
        const result = await orderService.listOrdersAdmin(req.query);
        return sendResponse(res, 200, 'Orders retrieved', result);
    } catch (err) {
        next(err);
    }
}

export async function getOrderByIdAdminController(req, res, next) {
    try {
        const orderId = req.params.orderId;
        const order = await orderService.getOrderById(orderId, { admin: true });
        return sendResponse(res, 200, 'Order retrieved', { order });
    } catch (err) {
        next(err);
    }
}

export async function assignDeliveryPartnerController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const orderId = req.params.orderId;
        const dto = validateAssignDeliveryDto(req.body);
        const order = await orderService.assignDeliveryPartnerAdmin(orderId, dto.deliveryPartnerId, adminId);
        return sendResponse(res, 200, 'Delivery partner assigned', { order });
    } catch (err) {
        next(err);
    }
}

export async function deleteOrderAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.deleteOrderAdmin(orderId, adminId);
        return sendResponse(res, 200, 'Order deleted successfully', result);
    } catch (err) {
        next(err);
    }
}

export async function resendDeliveryNotificationRestaurantController(req, res, next) {
    try {
        const restaurantId = req.user?.userId;
        const orderId = req.params.orderId;
        const result = await orderService.resendDeliveryNotificationRestaurant(orderId, restaurantId);
        return sendResponse(res, 200, 'Notification resent successfully', result);
    } catch (err) {
        next(err);
    }
}

export async function resendDeliveryNotificationAdminController(req, res, next) {
    try {
        const orderId = req.params.orderId;
        const result = await orderService.resendDeliveryNotificationAdmin(orderId);
        return sendResponse(res, 200, 'Notification resent successfully', result);
    } catch (err) {
        next(err);
    }
}

export async function acceptOrderAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const orderId = req.params.orderId;
        const order = await orderService.updateOrderStatusAdmin(orderId, 'confirmed', 'Order accepted by admin', adminId);
        return sendResponse(res, 200, 'Order accepted by admin', { order });
    } catch (err) {
        next(err);
    }
}

export async function rejectOrderAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const orderId = req.params.orderId;
        // Required: it is shown to the restaurant, whose phone rings until the
        // owner reads it.
        const reason = String(req.body?.reason ?? '').trim();
        if (!reason) return sendError(res, 400, 'Enter a reason for cancelling the order');
        if (reason.length > 300) return sendError(res, 400, 'Keep the reason under 300 characters');
        const order = await orderService.updateOrderStatusAdmin(orderId, 'cancelled_by_admin', reason, adminId);
        return sendResponse(res, 200, 'Order rejected by admin', { order });
    } catch (err) {
        next(err);
    }
}

export async function markOrderDeliveredAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const orderId = req.params.orderId;
        const { note } = req.body || {};
        const order = await orderService.markOrderDeliveredAdmin(orderId, adminId, note);
        return sendResponse(res, 200, 'Order marked as delivered', { order });
    } catch (err) {
        next(err);
    }
}

/**
 * Reasons a restaurant can pick when rejecting an order.
 *
 * Served rather than built into the app so the list can change without a
 * release. The app keeps the same list as a fallback, so rejecting is never
 * blocked on this call.
 */
const RESTAURANT_REJECTION_REASONS = [
    'Item out of stock',
    'Kitchen is too busy',
    'Restaurant is closing soon',
    'Unable to deliver to this address',
];

export async function listRejectionReasonsRestaurantController(req, res, next) {
    try {
        return sendResponse(res, 200, 'Rejection reasons', {
            reasons: RESTAURANT_REJECTION_REASONS,
        });
    } catch (err) {
        next(err);
    }
}

export async function processRefundAdminController(req, res, next) {
    try {
        const adminId = req.user?.userId;
        const orderId = req.params.orderId;
        const amount = req.body?.amount ?? req.body?.refundAmount;
        // 'original' (default): online money back through Razorpay, wallet
        // money to the wallet. 'wallet': all of it to the wallet, instantly.
        const destination = req.body?.destination === 'wallet' ? 'wallet' : 'original';
        // chargedTo: 'restaurant' (comes off its payout) or 'platform'.
        const chargedTo = req.body?.chargedTo === 'restaurant' ? 'restaurant' : 'platform';
        const result = await orderService.processRefundAdmin(orderId, amount, adminId, destination, {
            chargedTo,
            reason: req.body?.reason,
        });
        return sendResponse(res, 200, 'Refund processed successfully', result);
    } catch (err) {
        next(err);
    }
}

export async function getOrderRouteDeliveryController(req, res, next) {
    try {
        const deliveryPartnerId = req.user?.userId;
        const result = await orderService.getOrderRouteForDelivery(
            req.params.orderId,
            deliveryPartnerId,
            req.query || {}
        );
        return sendResponse(res, 200, 'Route fetched', result);
    } catch (err) {
        next(err);
    }
}

export async function getOrderRouteUserController(req, res, next) {
    try {
        const result = await orderService.getOrderRouteForUser(
            req.params.orderId,
            req.user?.userId,
            req.query || {}
        );
        return sendResponse(res, 200, 'Route fetched', result);
    } catch (err) {
        next(err);
    }
}

/**
 * Tip a rider after the order arrived.
 *
 * Paid from the customer's wallet, because the order itself is already settled.
 */
export async function tipOrderAfterDeliveryController(req, res, next) {
    try {
        const data = await tipAfterDelivery({
            userId: req.user?.userId,
            orderId: req.params.orderId,
            amount: req.body?.tipAmount ?? req.body?.amount,
        });
        return res.status(200).json({ success: true, message: 'Thanks — your tip has been added', data });
    } catch (error) {
        next(error);
    }
}

/**
 * The bill as a PDF file, for "download invoice" and "share bill": the html
 * page reached the customer as an .html file (QA #221, #222).
 */
export async function getOrderInvoicePdfController(req, res, next) {
    try {
        const invoice = await getOrderInvoice({
            orderId: req.params.orderId,
            userId: req.user?.userId,
        });
        const pdf = await renderInvoicePdf(invoice);
        const name = `invoice-${String(invoice.orderId).replace(/[^\w-]/g, '')}.pdf`;
        res.set('Content-Type', 'application/pdf');
        res.set('Content-Disposition', `attachment; filename="${name}"`);
        res.set('Cache-Control', 'private, no-store');
        return res.status(200).send(pdf);
    } catch (error) {
        next(error);
    }
}

/** The bill for an order, as data. */
export async function getOrderInvoiceController(req, res, next) {
    try {
        const invoice = await getOrderInvoice({
            orderId: req.params.orderId,
            userId: req.user?.userId,
        });
        return res.status(200).json({ success: true, message: 'Invoice fetched', data: invoice });
    } catch (error) {
        next(error);
    }
}

/**
 * The same bill as a printable page, for "download bill".
 *
 * Sent as html so the phone's own share sheet can turn it into a PDF; running
 * Chrome on the server to do that would cost more than the feature is worth.
 */
export async function getOrderInvoiceHtmlController(req, res, next) {
    try {
        const invoice = await getOrderInvoice({
            orderId: req.params.orderId,
            userId: req.user?.userId,
        });
        res.set('Content-Type', 'text/html; charset=utf-8');
        // A bill is the customer's own record; no shared cache should hold it.
        res.set('Cache-Control', 'private, no-store');
        return res.status(200).send(renderInvoiceHtml(invoice));
    } catch (error) {
        next(error);
    }
}
