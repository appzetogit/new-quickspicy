import express from 'express';
import { handleRazorpayWebhook } from '../controllers/razorpayWebhook.controller.js';
import { handleCashfreeWebhook } from '../controllers/cashfreeWebhook.controller.js';

/** ✅ NEW: Webhook Routes Module */
const router = express.Router();

/**
 * Endpoint for Razorpay payment/refund events (Public)
 * Path: /api/v1/payments/webhook/razorpay
 */
router.post('/razorpay', handleRazorpayWebhook);

/** Cashfree payment and refund events (Public). Path: /api/v1/payments/webhook/cashfree */
router.post('/cashfree', handleCashfreeWebhook);

export default router;
