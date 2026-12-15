import { sendResponse } from '../../../../utils/response.js';
import { scanMenuPhotos, saveMenuPhotoItems } from '../services/menuPhotoImport.service.js';
import { findDishPhotos, photoSources } from '../services/dishPhoto.service.js';

/**
 * Menu upload by photo. Scan reads the photos into a draft; save writes the
 * reviewed draft. A restaurant's dishes wait for approval; an admin's go live.
 */

export const scanRestaurantMenuPhotosController = async (req, res, next) => {
    try {
        const data = await scanMenuPhotos(req.user?.userId, req.files);
        return sendResponse(res, 200, `Read ${data.items.length} dish${data.items.length === 1 ? '' : 'es'} from the menu`, data);
    } catch (error) {
        next(error);
    }
};

export const saveRestaurantMenuPhotosController = async (req, res, next) => {
    try {
        const results = await saveMenuPhotoItems(req.user?.userId, req.body?.items, { approvalStatus: 'pending', addons: req.body?.addons });
        return sendResponse(res, 200, 'Menu saved; the dishes are waiting for approval', results);
    } catch (error) {
        next(error);
    }
};

export const scanAdminMenuPhotosController = async (req, res, next) => {
    try {
        const data = await scanMenuPhotos(req.body?.restaurantId, req.files);
        const sources = await photoSources();
        data.photoSearch = Boolean(sources.pexels || sources.serper);
        return sendResponse(res, 200, `Read ${data.items.length} dish${data.items.length === 1 ? '' : 'es'} from the menu`, data);
    } catch (error) {
        next(error);
    }
};

/** { restaurantId, dishes: [{ key, name, category, foodType, description }], exclude: [pageUrl] } */
export const findAdminDishPhotosController = async (req, res, next) => {
    try {
        const data = await findDishPhotos(req.body?.restaurantId, req.body?.dishes, { exclude: req.body?.exclude });
        return sendResponse(res, 200, 'Photos searched', data);
    } catch (error) {
        next(error);
    }
};

export const saveAdminMenuPhotosController = async (req, res, next) => {
    try {
        const results = await saveMenuPhotoItems(req.body?.restaurantId, req.body?.items, { approvalStatus: 'approved', addons: req.body?.addons });
        return sendResponse(res, 200, 'Menu saved', results);
    } catch (error) {
        next(error);
    }
};
