import express from 'express';
import { deleteOwnAccountController } from '../../../../core/auth/accountDeletion.service.js';
import { upload } from '../../../../middleware/upload.js';
import {
    listAddressesController,
    addAddressController,
    updateAddressController,
    deleteAddressController,
    setDefaultAddressController
} from '../controllers/userAddress.controller.js';
import {
    getCurrentUserProfileController,
    updateCurrentUserProfileController,
    uploadCurrentUserProfileImageController,
    deleteCurrentUserAccountController
} from '../controllers/userProfile.controller.js';
import {
    getUserWalletController,
    createWalletTopupOrderController,
    verifyWalletTopupPaymentController
} from '../controllers/userWallet.controller.js';
import {
    getUserReferralDetailsController,
    getUserReferralStatsController,
    applyReferralCodeController
} from '../controllers/userReferral.controller.js';
import {
    createSafetyEmergencyReportController,
    listMySafetyEmergencyReportsController
} from '../controllers/userSafetyEmergency.controller.js';
import {
    createSupportTicketController,
    listMySupportTicketsController
} from '../controllers/supportTicket.controller.js';
import {
    syncUserCartController,
    getLatestUserCartController,
    listUserCartsController,
    clearUserCartsController,
    getUserCartController,
    replaceUserCartController,
    deleteUserCartController,
    addUserCartItemController,
    updateUserCartItemController,
    removeUserCartItemController,
} from '../controllers/userCart.controller.js';
import {
    orderAgainController,
    reorderController,
    shareCartController,
    previewSharedCartController,
    importSharedCartController,
} from '../controllers/userDiscovery.controller.js';
import {
    getFavoritesController,
    addFavoriteRestaurantController,
    removeFavoriteRestaurantController,
    addFavoriteFoodController,
    removeFavoriteFoodController
} from '../controllers/userFavorite.controller.js';
import {
    getCashbackHistoryController,
    getOrderRewardsController,
    getRefundHistoryController,
    seenOrderRewardController
} from '../controllers/cashback.controller.js';

const router = express.Router();

router.get('/profile', getCurrentUserProfileController);
router.patch('/profile', updateCurrentUserProfileController);
// Soft delete: see core/auth/accountDeletion.service.js.
router.delete(['/account', '/profile'], deleteOwnAccountController);
router.post('/profile/profile-image', upload.single('file'), uploadCurrentUserProfileImageController);
router.delete('/profile', deleteCurrentUserAccountController);

// Wallet (Bearer USER)
router.get('/wallet', getUserWalletController);
router.post('/wallet/topup/order', createWalletTopupOrderController);
router.post('/wallet/topup/verify', verifyWalletTopupPaymentController);

// Wallet sub-ledgers (both derived from the wallet/order records, no separate store)
router.get('/cashback', getCashbackHistoryController);
router.get('/order-rewards', getOrderRewardsController);
router.post('/order-rewards/:id/seen', seenOrderRewardController);
router.get('/refunds', getRefundHistoryController);

// Referral stats (Bearer USER)
router.get('/referrals/stats', getUserReferralStatsController);
router.get('/referrals/details', getUserReferralDetailsController);
router.post('/referrals/apply', applyReferralCodeController);

// Safety / Emergency reports (Bearer USER)
router.post('/safety-emergency-reports', createSafetyEmergencyReportController);
router.get('/safety-emergency-reports', listMySafetyEmergencyReportsController);

// Support tickets (Bearer USER)
router.post('/support/ticket', createSupportTicketController);
router.get('/support/my-tickets', listMySupportTicketsController);

router.get('/addresses', listAddressesController);
router.post('/addresses', addAddressController);
router.patch('/addresses/:addressId', updateAddressController);
router.delete('/addresses/:addressId', deleteAddressController);
router.patch('/addresses/:addressId/default', setDefaultAddressController);

// Favourites. Auth + USER role are applied where this router is mounted.
router.get('/favorites', getFavoritesController);
router.post('/favorites/restaurants/:restaurantId', addFavoriteRestaurantController);
router.delete('/favorites/restaurants/:restaurantId', removeFavoriteRestaurantController);
router.post('/favorites/foods/:foodId', addFavoriteFoodController);
router.delete('/favorites/foods/:foodId', removeFavoriteFoodController);

// Single-cart endpoints, kept for app builds from before multiple carts: they
// act on the given restaurant's cart, else the most recently changed one.
router.get('/cart', getLatestUserCartController);
router.put('/cart', syncUserCartController);
// Multiple carts: one per restaurant.
router.get('/carts', listUserCartsController);
router.delete('/carts', clearUserCartsController);
router.get('/carts/:restaurantId', getUserCartController);
router.put('/carts/:restaurantId', replaceUserCartController);
router.delete('/carts/:restaurantId', deleteUserCartController);
router.post('/carts/:restaurantId/items', addUserCartItemController);
router.patch('/carts/:restaurantId/items/:itemId', updateUserCartItemController);
router.delete('/carts/:restaurantId/items/:itemId', removeUserCartItemController);
// Share cart: make a link, open one, copy it into your own cart.
router.post('/cart/share', shareCartController);
router.get('/cart/shared/:token', previewSharedCartController);
router.post('/cart/shared/:token/import', importSharedCartController);
// Dishes and restaurants from past delivered orders that can still be ordered.
router.get('/order-again', orderAgainController);
// Reorder screen: past delivered orders grouped by store, today's prices and availability.
router.get('/reorder', reorderController);

export default router;
