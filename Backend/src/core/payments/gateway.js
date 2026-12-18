import { thirdPartySetting } from '../config/adminCredentials.js';
import { isRazorpayConfigured } from '../../modules/food/orders/helpers/razorpay.helper.js';
import { isCashfreeConfigured } from './cashfree.service.js';

/**
 * Which gateway takes NEW online payments: the one picked in admin → 3rd
 * Party ("activePaymentGateway": razorpay | cashfree), if it is set up;
 * otherwise whichever one is. null when neither is.
 *
 * A payment already made is verified, reconciled and refunded by the gateway
 * that took it (food_orders.paymentGateway), whatever is picked now.
 */
export const GATEWAYS = ['razorpay', 'cashfree'];

export const isGatewayConfigured = (gateway) =>
    (gateway === 'cashfree' ? isCashfreeConfigured() : gateway === 'razorpay' ? isRazorpayConfigured() : false);

export function activeOnlineGateway() {
    const chosen = String(thirdPartySetting('activePaymentGateway') || 'razorpay').toLowerCase();
    if (GATEWAYS.includes(chosen) && isGatewayConfigured(chosen)) return chosen;
    return GATEWAYS.find(isGatewayConfigured) || null;
}

/** Whether online payment can be taken at all right now. */
export const isOnlinePaymentConfigured = () => Boolean(activeOnlineGateway());
