import {
    registerRestaurant,
    listApprovedRestaurants,
    getApprovedRestaurantByIdOrSlug,
    getCurrentRestaurantProfile,
    updateRestaurantProfile,
    updateRestaurantAcceptingOrders,
    updateCurrentRestaurantDiningSettings,
    uploadRestaurantProfileImage,
    uploadRestaurantMenuImage,
    uploadRestaurantCoverImages,
    uploadRestaurantMenuImages,
    uploadRestaurantAttachment,
    listPublicOffers,
    getRestaurantComplaints,
    deleteCurrentRestaurantAccount,
    createRestaurantOnboardingFeeOrder,
    submitUnregisteredRestaurant,
} from '../services/restaurant.service.js';
import { getRestaurantSubscriptionHistory } from '../services/subscriptionHistory.service.js';
import { validateRestaurantRegisterDto } from '../validators/restaurant.validator.js';
import { sendResponse, sendError } from '../../../../utils/response.js';
import { saveLoginFcmToken } from '../../../../core/auth/auth.service.js';


export const uploadRestaurantAttachmentController = async (req, res, next) => {
    try {
        const { folder } = req.body;
        const result = await uploadRestaurantAttachment(req.file, folder);
        return sendResponse(res, 200, 'Image uploaded successfully', result);
    } catch (error) {
        next(error);
    }
};

export const registerRestaurantController = async (req, res, next) => {
    try {
        const validated = validateRestaurantRegisterDto(req.body);
        const restaurant = await registerRestaurant(validated, req.files);
        // The phone that signed up gets the approval push (QA #233): OTP verify
        // returns "needs registration" before any token is saved, so without
        // this a new restaurant had no device to notify.
        await saveLoginFcmToken({
            ownerType: 'RESTAURANT',
            ownerId: restaurant?.id || restaurant?._id,
            fcmToken: String(req.body?.fcmToken || '').trim(),
            platform: String(req.body?.platform || 'android'),
        });
        return sendResponse(res, 201, 'Restaurant registered successfully', restaurant);
    } catch (error) {
        next(error);
    }
};

export const createOnboardingFeeOrderController = async (req, res, next) => {
    try {
        const ownerPhone = String(req.body?.ownerPhone || '').trim();
        const data = await createRestaurantOnboardingFeeOrder({ ownerPhone });
        return sendResponse(res, 200, 'Onboarding fee order created', data);
    } catch (error) {
        next(error);
    }
};

export const listApprovedRestaurantsController = async (req, res, next) => {
    try {
        const data = await listApprovedRestaurants(req.query);
        return sendResponse(res, 200, 'Restaurants fetched successfully', data);
    } catch (error) {
        next(error);
    }
};

export const getApprovedRestaurantController = async (req, res, next) => {
    try {
        const restaurant = await getApprovedRestaurantByIdOrSlug(req.params.id);
        if (!restaurant) {
            return res.status(404).json({ success: false, message: 'Restaurant not found' });
        }
        // Expired FSSAI licence (when the admin block is on): shown as offline with the reason.
        const { getFssaiOrderingBlock } = await import('../services/fssaiExpiry.service.js');
        const fssai = await getFssaiOrderingBlock(restaurant.id || restaurant._id).catch(() => null);
        if (fssai?.blocked) {
            restaurant.isAcceptingOrders = false;
            restaurant.orderingBlocked = true;
            restaurant.orderingBlockedReason = fssai.reason;
        }
        // Note block at the end of the menu: disclaimer, nutrition, taxes, packing, FSSAI.
        const { getMenuFooter } = await import('../services/menuFooter.service.js');
        restaurant.menuFooter = await getMenuFooter(restaurant);
        // ?lat=&lng= (newer apps): whether it delivers there, so the page can
        // show "outside delivery area" and turn off Add to cart.
        if (req.query.lat !== undefined && req.query.lng !== undefined) {
            const { deliverabilityOfRestaurant } = await import('../../shared/deliveryRadius.js');
            const reach = await deliverabilityOfRestaurant(restaurant.id || restaurant._id, req.query.lat, req.query.lng);
            if (reach) Object.assign(restaurant, reach);
        }
        return sendResponse(res, 200, 'Restaurant fetched successfully', { restaurant });
    } catch (error) {
        next(error);
    }
};

export const getCurrentRestaurantController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        const restaurant = await getCurrentRestaurantProfile(restaurantId);
        // Admin "Pause orders" covering this restaurant's zone, for a banner.
        const { getServiceStatusForAccount } = await import('../../admin/services/businessSettings.service.js');
        const serviceStatus = await getServiceStatusForAccount('RESTAURANT', restaurantId).catch(() => null);
        return sendResponse(res, 200, 'Restaurant fetched successfully', { restaurant, serviceStatus });
    } catch (error) {
        next(error);
    }
};

export const updateRestaurantProfileController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        const restaurant = await updateRestaurantProfile(restaurantId, req.body || {});
        // A live restaurant's KYC/contact edits wait for an admin; say so, or
        // the old value coming back reads as "the edit did not save".
        const held = restaurant?.profileChangeRequest?.fields || [];
        const message = held.length
            ? `Sent to admin for approval: ${held.join(', ')}. Your current details stay live until then.`
            : 'Restaurant updated successfully';
        return sendResponse(res, 200, message, { restaurant });
    } catch (error) {
        next(error);
    }
};

export const updateRestaurantAcceptingOrdersController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        const restaurant = await updateRestaurantAcceptingOrders(restaurantId, req.body?.isAcceptingOrders);
        return sendResponse(res, 200, 'Restaurant availability updated successfully', { restaurant });
    } catch (error) {
        next(error);
    }
};

export const updateCurrentRestaurantDiningSettingsController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        const restaurant = await updateCurrentRestaurantDiningSettings(restaurantId, req.body || {});
        return sendResponse(res, 200, 'Dining settings updated successfully', { restaurant });
    } catch (error) {
        next(error);
    }
};

export const uploadRestaurantProfileImageController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        const result = await uploadRestaurantProfileImage(restaurantId, req.file);
        return sendResponse(res, 200, 'Profile image uploaded successfully', result);
    } catch (error) {
        next(error);
    }
};

export const uploadRestaurantMenuImageController = async (req, res, next) => {
    try {
        const result = await uploadRestaurantMenuImage(req.file);
        return sendResponse(res, 200, 'Menu image uploaded successfully', result);
    } catch (error) {
        next(error);
    }
};

export const uploadRestaurantCoverImagesController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        const result = await uploadRestaurantCoverImages(restaurantId, req.files || []);
        return sendResponse(res, 200, 'Restaurant photos uploaded successfully', result);
    } catch (error) {
        next(error);
    }
};

export const uploadRestaurantMenuImagesController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        const result = await uploadRestaurantMenuImages(restaurantId, req.files || []);
        return sendResponse(res, 200, 'Menu photos uploaded successfully', result);
    } catch (error) {
        next(error);
    }
};

export const listPublicOffersController = async (req, res, next) => {
    try {
        const data = await listPublicOffers({ ...req.query, userId: req.user?.userId });
        return sendResponse(res, 200, 'Offers fetched successfully', data);
    } catch (error) {
        next(error);
    }
};

export const getRestaurantComplaintsController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        const data = await getRestaurantComplaints(restaurantId, req.query || {});
        return sendResponse(res, 200, 'Complaints fetched successfully', data);
    } catch (error) {
        next(error);
    }
};

export const deleteCurrentRestaurantAccountController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        const result = await deleteCurrentRestaurantAccount(restaurantId);
        return sendResponse(res, 200, 'Restaurant account deleted successfully', result);
    } catch (error) {
        next(error);
    }
};

export const getRestaurantSubscriptionHistoryController = async (req, res, next) => {
    try {
        const restaurantId = req.user?.userId;
        const data = await getRestaurantSubscriptionHistory(restaurantId, req.query || {});
        return sendResponse(res, 200, 'Subscription history fetched successfully', data);
    } catch (error) {
        next(error);
    }
};

export const registerUnregisteredRestaurantController = async (req, res, next) => {
    try {
        const lead = await submitUnregisteredRestaurant(req.body || {});
        return sendResponse(res, 201, 'Restaurant details submitted successfully', lead);
    } catch (error) {
        next(error);
    }
};
