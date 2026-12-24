import { prisma } from '../../../../config/prisma.js';
import { getOutletTimingsForRestaurant, upsertOutletTimingsForRestaurant } from '../../restaurant/services/outletTimings.service.js';
import { listRestaurantVideos, uploadRestaurantVideos, deleteRestaurantVideo } from '../../restaurant/services/restaurantBanner.service.js';
import { isId } from '../../../../utils/helpers.js';
import * as adminService from '../services/admin.service.js';
import * as featureSettingsService from '../services/featureSettings.service.js';
import { validateCategoryListQuery, validateCategoryRejectDto, validateCategoryUpsertDto } from '../validators/category.validator.js';
import { normalizeOfferCategory, validateCreateOfferDto, validateUpdateOfferCartVisibilityDto } from '../validators/offer.validator.js';
import { validateAddDeliveryBonusDto } from '../validators/deliveryBonus.validator.js';
import { validateCheckCompletionsDto, validateEarningAddonHistoryActionDto, validateEarningAddonUpsertDto, validateToggleEarningAddonStatusDto } from '../validators/earningAddon.validator.js';
import { validateDeliveryCommissionRuleDto, validateOptionalStatusDto, validateRestaurantCommissionUpsertDto } from '../validators/commission.validator.js';
import { validateFeeSettingsUpsertDto } from '../validators/feeSettings.validator.js';
import { validateDeliveryEmergencyHelpUpsertDto } from '../validators/deliveryEmergencyHelp.validator.js';
import { validateReferralSettingsUpsertDto } from '../validators/referralSettings.validator.js';
import { SUB_ADMIN_ACTIONS, ADMIN_PERMISSION_SECTIONS, sanitizeAdminPermissions } from '../../../../constants/permissions.js';
import {
    effectiveCod,
    parseZoneCodSettings,
    resolvePlatformCodEnabled,
    setPlatformCodEnabled,
} from '../../orders/services/codAvailability.service.js';
import { effectiveOnlinePayment } from '../../orders/services/onlinePaymentAvailability.service.js';
import {
    deassignAndResendEmergencyOrder,
    deassignAndResendOrderAdmin,
    getOrderEmergencyRequestAdmin,
    listOrderEmergencyRequestsAdmin,
    updateOrderEmergencyRequestAdmin
} from '../../delivery/services/orderEmergencyRequest.service.js';

// ----- Customers / Users -----
export async function getCustomers(req, res, next) {
    try {
        const data = await adminService.getCustomers(req.query || {});
        res.status(200).json({ success: true, message: 'Customers fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getCustomerById(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid customer id' });
        }
        const customer = await adminService.getCustomerById(id);
        if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });
        res.status(200).json({ success: true, message: 'Customer fetched successfully', data: { user: customer, customer } });
    } catch (error) {
        next(error);
    }
}

export async function updateCustomerStatus(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid customer id' });
        }
        const isActive = req.body?.isActive;
        // Banning needs a reason: the customer is shown it when they try to log in.
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
        if (!isActive && !reason) {
            return res.status(400).json({ success: false, message: 'A reason is required to deactivate a customer' });
        }
        const updated = await adminService.updateCustomerStatus(id, isActive, reason);
        if (!updated) return res.status(404).json({ success: false, message: 'Customer not found' });
        res.status(200).json({ success: true, message: 'Customer status updated successfully', data: { user: updated, customer: updated } });
    } catch (error) {
        next(error);
    }
}

// ----- Safety / Emergency Reports -----
export async function getSafetyEmergencyReports(req, res, next) {
    try {
        const data = await adminService.getSafetyEmergencyReports(req.query || {});
        res.status(200).json({ success: true, message: 'Safety emergency reports fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function updateSafetyEmergencyStatus(req, res, next) {
    try {
        const { id } = req.params;
        const updated = await adminService.updateSafetyEmergencyStatus(id, req.body?.status);
        if (!updated) return res.status(404).json({ success: false, message: 'Report not found' });
        res.status(200).json({ success: true, message: 'Status updated successfully', data: { report: updated } });
    } catch (error) {
        next(error);
    }
}

export async function updateSafetyEmergencyPriority(req, res, next) {
    try {
        const { id } = req.params;
        const updated = await adminService.updateSafetyEmergencyPriority(id, req.body?.priority);
        if (!updated) return res.status(404).json({ success: false, message: 'Report not found' });
        res.status(200).json({ success: true, message: 'Priority updated successfully', data: { report: updated } });
    } catch (error) {
        next(error);
    }
}

export async function deleteSafetyEmergencyReport(req, res, next) {
    try {
        const { id } = req.params;
        const deleted = await adminService.deleteSafetyEmergencyReport(id);
        if (!deleted) return res.status(404).json({ success: false, message: 'Report not found' });
        res.status(200).json({ success: true, message: 'Safety emergency report deleted successfully', data: { report: deleted } });
    } catch (error) {
        next(error);
    }
}

export async function getOrderEmergencyRequests(req, res, next) {
    try {
        const data = await listOrderEmergencyRequestsAdmin(req.query || {});
        res.status(200).json({
            success: true,
            message: 'Order reassignment requests fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function updateOrderEmergencyRequest(req, res, next) {
    try {
        const request = await updateOrderEmergencyRequestAdmin(
            req.params.id,
            req.body || {}
        );
        res.status(200).json({
            success: true,
            message: 'Order reassignment request updated successfully',
            data: { request }
        });
    } catch (error) {
        next(error);
    }
}

export async function getOrderEmergencyRequest(req, res, next) {
    try {
        const request = await getOrderEmergencyRequestAdmin(req.params.id);
        if (!request) {
            return res.status(404).json({
                success: false,
                message: 'Order reassignment request not found'
            });
        }
        res.status(200).json({
            success: true,
            message: 'Order reassignment request fetched successfully',
            data: { request }
        });
    } catch (error) {
        next(error);
    }
}

export async function deassignAndResendOrderEmergencyRequest(req, res, next) {
    try {
        const result = await deassignAndResendEmergencyOrder(
            req.params.id,
            req.user?.userId
        );
        res.status(200).json({
            success: true,
            message: result.alreadyResolved
                ? 'Order reassignment was already completed'
                : 'Delivery partner deassigned and order dispatch restarted',
            data: result
        });
    } catch (error) {
        next(error);
    }
}

export async function deassignAndResendOrder(req, res, next) {
    try {
        const result = await deassignAndResendOrderAdmin(
            req.params.orderId,
            req.user?.userId
        );
        res.status(200).json({
            success: true,
            message: 'Delivery partner deassigned and order dispatch restarted',
            data: result
        });
    } catch (error) {
        next(error);
    }
}

export async function updateRestaurantComplaint(req, res, next) {
    try {
        const { id } = req.params;
        const { status, adminResponse } = req.body;
        const updated = await adminService.updateRestaurantComplaint(id, { status, adminResponse });
        res.status(200).json({ success: true, message: 'Complaint updated successfully', data: { complaint: updated } });
    } catch (error) {
        next(error);
    }
}

// ----- Restaurants -----
export async function getRestaurantComplaints(req, res, next) {
    try {
        const data = await adminService.getRestaurantComplaints(req.query || {});
        res.status(200).json({ success: true, message: 'Restaurant complaints fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getRestaurantComplaintStatsController(req, res, next) {
    try {
        const data = await adminService.getRestaurantComplaintStats(req.query || {});
        res.status(200).json({ success: true, message: 'Restaurant complaint stats fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function globalSearch(req, res, next) {
    try {
        const { query } = req.query;
        // Customers are the super admin's: a sub-admin's search leaves them out.
        const data = await adminService.globalSearch(query, { includeCustomers: req.adminAccess?.adminType !== 'sub_admin' });
        res.status(200).json({
            success: true,
            message: 'Global search results fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getRestaurants(req, res, next) {
    try {
        const data = await adminService.getRestaurants(req.query);
        res.status(200).json({
            success: true,
            message: 'Restaurants fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getRestaurantReport(req, res, next) {
    try {
        const data = await adminService.getRestaurantReport(req.query || {});
        res.status(200).json({
            success: true,
            message: 'Restaurant report fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getDashboardStats(req, res, next) {
    try {
        const data = await adminService.getDashboardStats(req.query || {});
        res.status(200).json({
            success: true,
            message: 'Dashboard stats fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getTransactionReport(req, res, next) {
    try {
        const data = await adminService.getTransactionReport(req.query || {});
        res.status(200).json({
            success: true,
            message: 'Transaction report fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

const ensureSuperAdmin = (req, res) => {
    const adminType = req.adminAccess?.adminType || req.user?.adminType;
    if (adminType && adminType !== 'super_admin') {
        res.status(403).json({ success: false, message: 'Only super admin can perform this action' });
        return false;
    }
    return true;
};

const normalizePermissionPayload = (permissions) => sanitizeAdminPermissions(permissions || {});

export async function createSubAdmin(req, res, next) {
    try {
        if (!ensureSuperAdmin(req, res)) return;
        const created = await adminService.createSubAdmin(req.body || {}, req.user?.userId);
        res.status(201).json({ success: true, message: 'Sub-admin created successfully', data: { subAdmin: created } });
    } catch (error) {
        next(error);
    }
}

export async function listSubAdmins(req, res, next) {
    try {
        if (!ensureSuperAdmin(req, res)) return;
        const data = await adminService.getSubAdmins(req.query || {});
        res.status(200).json({ success: true, message: 'Sub-admins fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getSubAdminDetails(req, res, next) {
    try {
        if (!ensureSuperAdmin(req, res)) return;
        const data = await adminService.getSubAdminById(req.params.id);
        res.status(200).json({ success: true, message: 'Sub-admin fetched successfully', data: { subAdmin: data } });
    } catch (error) {
        next(error);
    }
}

export async function updateSubAdminProfile(req, res, next) {
    try {
        if (!ensureSuperAdmin(req, res)) return;
        const data = await adminService.updateSubAdminProfile(req.params.id, req.body || {}, req.user?.userId);
        res.status(200).json({ success: true, message: 'Sub-admin profile updated', data: { subAdmin: data } });
    } catch (error) {
        next(error);
    }
}

export async function updateSubAdminPermissions(req, res, next) {
    try {
        if (!ensureSuperAdmin(req, res)) return;
        const normalized = normalizePermissionPayload(req.body?.permissions || {});
        const data = await adminService.updateSubAdminPermissions(req.params.id, normalized, req.user?.userId);
        res.status(200).json({ success: true, message: 'Sub-admin permissions updated', data: { subAdmin: data } });
    } catch (error) {
        next(error);
    }
}

export async function updateSubAdminStatus(req, res, next) {
    try {
        if (!ensureSuperAdmin(req, res)) return;
        const data = await adminService.updateSubAdminStatus(req.params.id, req.body?.isActive, req.user?.userId);
        res.status(200).json({ success: true, message: 'Sub-admin status updated', data: { subAdmin: data } });
    } catch (error) {
        next(error);
    }
}

export async function deleteSubAdmin(req, res, next) {
    try {
        if (!ensureSuperAdmin(req, res)) return;
        const data = await adminService.deleteSubAdmin(req.params.id, req.user?.userId);
        res.status(200).json({ success: true, message: 'Sub-admin deleted successfully', data: { subAdmin: data } });
    } catch (error) {
        next(error);
    }
}

export async function getAdminPermissionCatalog(req, res, next) {
    try {
        if (!ensureSuperAdmin(req, res)) return;
        const data = adminService.getAdminPermissionCatalog();
        const visibleActions = SUB_ADMIN_ACTIONS.filter((action) => action !== 'export');
        const sections = Array.isArray(data?.sections)
            ? data.sections.map((section) => ({
                  ...section,
                  actions: Array.isArray(section?.actions)
                      ? section.actions.filter((action) => action !== 'export')
                      : visibleActions,
              }))
            : [];
        res.status(200).json({
            success: true,
            message: 'Permission catalog fetched successfully',
            data: {
                actions: visibleActions,
                sections,
                supportedSections: ADMIN_PERMISSION_SECTIONS,
            },
        });
    } catch (error) {
        next(error);
    }
}

export async function getTaxReport(req, res, next) {
    try {
        const data = await adminService.getTaxReport(req.query || {});
        res.status(200).json({
            success: true,
            message: 'Tax report fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

/** Order-wise GST list: restaurant, GSTIN, order id, taxable value, tax. */
export async function getTaxReportOrders(req, res, next) {
    try {
        const data = await adminService.getTaxReportOrders(req.query || {});
        res.status(200).json({ success: true, message: 'Tax report orders fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getTaxReportDetail(req, res, next) {
    try {
        const { id } = req.params;
        const data = await adminService.getTaxReportDetail(id, req.query || {});
        res.status(200).json({
            success: true,
            message: 'Tax report detail fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getRestaurantReviews(req, res, next) {
    try {
        const data = await adminService.getRestaurantReviews(req.query);
        res.status(200).json({
            success: true,
            message: 'Restaurant reviews fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getRestaurantById(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid restaurant id' });
        }
        const restaurant = await adminService.getRestaurantById(id);
        if (!restaurant) {
            return res.status(404).json({ success: false, message: 'Restaurant not found' });
        }
        res.status(200).json({
            success: true,
            message: 'Restaurant fetched successfully',
            data: restaurant
        });
    } catch (error) {
        next(error);
    }
}

export async function getRestaurantAnalytics(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid restaurant id' });
        }
        const data = await adminService.getRestaurantAnalytics(id);
        if (!data) {
            return res.status(404).json({ success: false, message: 'Restaurant not found' });
        }
        res.status(200).json({
            success: true,
            message: 'Restaurant analytics fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getRestaurantMenuById(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid restaurant id' });
        }
        const menu = await adminService.getRestaurantMenuById(id);
        if (!menu) {
            return res.status(404).json({ success: false, message: 'Restaurant not found' });
        }
        res.status(200).json({ success: true, message: 'Menu fetched successfully', data: { menu } });
    } catch (error) {
        next(error);
    }
}

export async function updateRestaurantMenuById(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid restaurant id' });
        }
        const menu = await adminService.updateRestaurantMenuById(id, req.body || {});
        if (!menu) {
            return res.status(404).json({ success: false, message: 'Restaurant not found' });
        }
        res.status(200).json({ success: true, message: 'Menu updated successfully', data: { menu } });
    } catch (error) {
        next(error);
    }
}

export async function updateRestaurantById(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid restaurant id' });
        }
        const updated = await adminService.updateRestaurantById(id, req.body || {});
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Restaurant not found' });
        }
        res.status(200).json({ success: true, message: 'Restaurant updated successfully', data: { restaurant: updated } });
    } catch (error) {
        next(error);
    }
}

export async function updateRestaurantStatus(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid restaurant id' });
        }
        const updated = await adminService.updateRestaurantStatus(id, req.body || {});
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Restaurant not found' });
        }
        res.status(200).json({ success: true, message: 'Restaurant status updated successfully', data: { restaurant: updated } });
    } catch (error) {
        next(error);
    }
}

export async function updateRestaurantLocation(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid restaurant id' });
        }
        const updated = await adminService.updateRestaurantLocation(id, req.body || {});
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Restaurant not found' });
        }
        res.status(200).json({ success: true, message: 'Restaurant location updated successfully', data: { restaurant: updated } });
    } catch (error) {
        next(error);
    }
}

export async function deleteRestaurant(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid restaurant id' });
        }
        const result = await adminService.deleteRestaurant(id);
        if (!result) {
            return res.status(404).json({ success: false, message: 'Restaurant not found' });
        }
        res.status(200).json({ success: true, message: 'Restaurant deleted successfully', data: result });
    } catch (error) {
        next(error);
    }
}

// ----- Foods -----
export async function getFoods(req, res, next) {
    try {
        const data = await adminService.getFoods(req.query || {});
        res.status(200).json({ success: true, message: 'Foods fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getFoodCategoryNames(req, res, next) {
    try {
        const data = await adminService.getFoodCategoryNames(req.query || {});
        res.status(200).json({ success: true, message: 'Food categories fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function createFood(req, res, next) {
    try {
        const created = await adminService.createFood(req.body || {});
        res.status(201).json({ success: true, message: 'Food created successfully', data: { food: created } });
    } catch (error) {
        next(error);
    }
}

export async function updateFood(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid food id' });
        }
        const updated = await adminService.updateFood(id, req.body || {});
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Food not found' });
        }
        res.status(200).json({ success: true, message: 'Food updated successfully', data: { food: updated } });
    } catch (error) {
        next(error);
    }
}

export async function deleteFood(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid food id' });
        }
        const result = await adminService.deleteFood(id);
        if (!result) {
            return res.status(404).json({ success: false, message: 'Food not found' });
        }
        res.status(200).json({ success: true, message: 'Food deleted successfully', data: result });
    } catch (error) {
        next(error);
    }
}

// ----- Categories -----
export async function getCategories(req, res, next) {
    try {
        const query = validateCategoryListQuery(req.query || {});
        const data = await adminService.getCategories(query);
        res.status(200).json({ success: true, message: 'Categories fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function createCategory(req, res, next) {
    try {
        const body = validateCategoryUpsertDto(req.body || {});
        const created = await adminService.createCategory(body);
        res.status(201).json({ success: true, message: 'Category created successfully', data: { category: created } });
    } catch (error) {
        next(error);
    }
}

export async function updateCategory(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid category id' });
        }
        const body = validateCategoryUpsertDto(req.body || {});
        const updated = await adminService.updateCategory(id, body);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Category not found' });
        }
        res.status(200).json({ success: true, message: 'Category updated successfully', data: { category: updated } });
    } catch (error) {
        next(error);
    }
}

export async function deleteCategory(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid category id' });
        }
        const result = await adminService.deleteCategory(id);
        if (!result) {
            return res.status(404).json({ success: false, message: 'Category not found' });
        }
        res.status(200).json({ success: true, message: 'Category deleted successfully', data: result });
    } catch (error) {
        next(error);
    }
}

export async function toggleCategoryStatus(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid category id' });
        }
        const updated = await adminService.toggleCategoryStatus(id);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Category not found' });
        }
        res.status(200).json({ success: true, message: 'Category status updated successfully', data: { category: updated } });
    } catch (error) {
        next(error);
    }
}

export async function approveCategory(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid category id' });
        }
        const updated = await adminService.approveCategory(id);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Category not found or already approved' });
        }
        res.status(200).json({ success: true, message: 'Category approved successfully', data: { category: updated } });
    } catch (error) {
        next(error);
    }
}

export async function rejectCategory(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid category id' });
        }
        const body = validateCategoryRejectDto(req.body || {});
        const updated = await adminService.rejectCategory(id, body.reason);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Category not found' });
        }
        res.status(200).json({ success: true, message: 'Category rejected successfully', data: { category: updated } });
    } catch (error) {
        next(error);
    }
}

export async function makeCategoryGlobal(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid category id' });
        }
        const updated = await adminService.makeCategoryGlobal(id);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Category not found' });
        }
        res.status(200).json({ success: true, message: 'Category is now global', data: { category: updated } });
    } catch (error) {
        next(error);
    }
}

// ----- Offers & Coupons -----
export async function getAllOffers(req, res, next) {
    try {
        const data = await adminService.getAllOffers(req.query || {});
        res.status(200).json({ success: true, message: 'Offers fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function createAdminOffer(req, res, next) {
    try {
        const body = validateCreateOfferDto(req.body || {});
        const created = await adminService.createAdminOffer(body);
        res.status(201).json({ success: true, message: 'Offer created successfully', data: { offer: created } });
    } catch (error) {
        next(error);
    }
}

export async function updateAdminOfferCategory(req, res, next) {
    try {
        const offer = await adminService.updateAdminOfferCategory(req.params.id, normalizeOfferCategory(req.body?.category));
        res.status(200).json({ success: true, message: 'Coupon category saved', data: { offer } });
    } catch (error) {
        next(error);
    }
}

export async function updateAdminOfferCartVisibility(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid offer id' });
        }
        const body = validateUpdateOfferCartVisibilityDto(req.body || {});
        const updated = await adminService.updateAdminOfferCartVisibility(id, body.itemId, body.showInCart);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Offer not found' });
        }
        res.status(200).json({ success: true, message: 'Offer updated successfully', data: { offer: updated } });
    } catch (error) {
        next(error);
    }
}

export async function updateAdminOffer(req, res, next) {
    try {
        const body = validateCreateOfferDto(req.body || {});
        const offer = await adminService.updateAdminOffer(req.params.id, body);
        res.status(200).json({ success: true, message: 'Offer updated successfully', data: { offer } });
    } catch (error) {
        next(error);
    }
}

export async function setAdminOfferStatus(req, res, next) {
    try {
        const offer = await adminService.setAdminOfferStatus(req.params.id, String(req.body?.status || ''));
        res.status(200).json({ success: true, message: offer.status === 'active' ? 'Coupon resumed' : 'Coupon paused', data: { offer } });
    } catch (error) {
        next(error);
    }
}

export async function deleteAdminOffer(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid offer id' });
        }
        const result = await adminService.deleteAdminOffer(id);
        if (!result) {
            return res.status(404).json({ success: false, message: 'Offer not found' });
        }
        res.status(200).json({ success: true, message: 'Offer deleted successfully', data: result });
    } catch (error) {
        next(error);
    }
}

export async function getSupportTicketsController(req, res, next) {
    try {
        const data = await adminService.getSupportTickets(req.query || {});
        res.status(200).json({ success: true, message: 'Support tickets fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getFoodSupportTicketStatsController(req, res, next) {
    try {
        const data = await adminService.getFoodSupportTicketStats(req.query || {});
        res.status(200).json({ success: true, message: 'Support ticket stats fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function updateSupportTicketController(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid ticket id' });
        }
        const updated = await adminService.updateSupportTicket(id, req.body || {}, req.user?.userId || null);
        if (!updated) return res.status(404).json({ success: false, message: 'Ticket not found' });
        res.status(200).json({ success: true, message: 'Support ticket updated successfully', data: { ticket: updated } });
    } catch (error) {
        next(error);
    }
}

export async function getSupportTicketByIdController(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid ticket id' });
        }
        const ticket = await adminService.getSupportTicketById(id, req.query?.source);
        if (!ticket) return res.status(404).json({ success: false, message: 'Ticket not found' });
        res.status(200).json({ success: true, message: 'Support ticket fetched successfully', data: { ticket } });
    } catch (error) {
        next(error);
    }
}

export async function getPendingRestaurants(req, res, next) {
    try {
        const pending = await adminService.getPendingRestaurants();
        res.status(200).json({
            success: true,
            message: 'Pending restaurants fetched successfully',
            data: pending
        });
    } catch (error) {
        next(error);
    }
}

export async function getUnregisteredRestaurants(req, res, next) {
    try {
        const list = await adminService.getUnregisteredRestaurants();
        res.status(200).json({
            success: true,
            message: 'Unregistered restaurants fetched successfully',
            data: list
        });
    } catch (error) {
        next(error);
    }
}

export async function deleteUnregisteredRestaurant(req, res, next) {
    try {
        const { id } = req.params;
        const result = await adminService.deleteUnregisteredRestaurant(id);
        if (!result) {
            return res.status(404).json({ success: false, message: 'Unregistered restaurant not found' });
        }
        res.status(200).json({
            success: true,
            message: 'Unregistered restaurant deleted successfully',
            data: result
        });
    } catch (error) {
        next(error);
    }
}

// ----- Delivery partner bonus (admin) -----
export async function getDeliveryPartnerBonusTransactions(req, res, next) {
    try {
        const data = await adminService.getDeliveryPartnerBonusTransactions(req.query || {});
        res.status(200).json({ success: true, message: 'Bonus transactions fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function addDeliveryPartnerBonus(req, res, next) {
    try {
        const body = validateAddDeliveryBonusDto(req.body || {});
        const created = await adminService.addDeliveryPartnerBonus(body, req.user);
        res.status(201).json({ success: true, message: 'Bonus added successfully', data: { transaction: created } });
    } catch (error) {
        next(error);
    }
}

export async function getDeliveryEarnings(req, res, next) {
    try {
        const data = await adminService.getDeliveryEarnings(req.query || {});
        res.status(200).json({ success: true, message: 'Delivery earnings fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

// ----- Earning Addon (admin) -----
export async function getEarningAddons(req, res, next) {
    try {
        const data = await adminService.getEarningAddons();
        res.status(200).json({ success: true, message: 'Earning addons fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function createEarningAddon(req, res, next) {
    try {
        const body = validateEarningAddonUpsertDto(req.body || {});
        const created = await adminService.createEarningAddon(body);
        res.status(201).json({ success: true, message: 'Earning addon created successfully', data: { earningAddon: created } });
    } catch (error) {
        next(error);
    }
}

export async function updateEarningAddon(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid earning addon id' });
        }
        const body = validateEarningAddonUpsertDto(req.body || {});
        const updated = await adminService.updateEarningAddon(id, body);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Earning addon not found' });
        }
        res.status(200).json({ success: true, message: 'Earning addon updated successfully', data: { earningAddon: updated } });
    } catch (error) {
        next(error);
    }
}

export async function deleteEarningAddon(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid earning addon id' });
        }
        const result = await adminService.deleteEarningAddon(id);
        if (!result) {
            return res.status(404).json({ success: false, message: 'Earning addon not found' });
        }
        res.status(200).json({ success: true, message: 'Earning addon deleted successfully', data: result });
    } catch (error) {
        next(error);
    }
}

export async function toggleEarningAddonStatus(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid earning addon id' });
        }
        const { status } = validateToggleEarningAddonStatusDto(req.body || {});
        const updated = await adminService.toggleEarningAddonStatus(id, status);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Earning addon not found' });
        }
        res.status(200).json({ success: true, message: 'Status updated successfully', data: { earningAddon: updated } });
    } catch (error) {
        next(error);
    }
}

export async function getEarningAddonHistory(req, res, next) {
    try {
        const data = await adminService.getEarningAddonHistory(req.query || {});
        res.status(200).json({ success: true, message: 'Earning addon history fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function creditEarningToWallet(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid history id' });
        }
        const { notes } = validateEarningAddonHistoryActionDto(req.body || {});
        const updated = await adminService.creditEarningAddonHistory(id, notes);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'History record not found' });
        }
        res.status(200).json({ success: true, message: 'Earning credited successfully', data: { history: updated } });
    } catch (error) {
        next(error);
    }
}

export async function cancelEarningAddonHistory(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid history id' });
        }
        const { reason } = validateEarningAddonHistoryActionDto(req.body || {});
        const updated = await adminService.cancelEarningAddonHistory(id, reason);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'History record not found' });
        }
        res.status(200).json({ success: true, message: 'Earning cancelled successfully', data: { history: updated } });
    } catch (error) {
        next(error);
    }
}

export async function checkEarningAddonCompletions(req, res, next) {
    try {
        const { deliveryPartnerId, force } = validateCheckCompletionsDto(req.body || {});
        const data = await adminService.checkEarningAddonCompletions(deliveryPartnerId, force);
        res.status(200).json({ success: true, message: 'Completion check done', data });
    } catch (error) {
        next(error);
    }
}

// ----- Restaurant Commission (admin) -----
export async function getRestaurantCommissions(req, res, next) {
    try {
        const data = await adminService.getRestaurantCommissions();
        res.status(200).json({ success: true, message: 'Restaurant commissions fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getRestaurantCommissionBootstrap(req, res, next) {
    try {
        const data = await adminService.getRestaurantCommissionBootstrap();
        res.status(200).json({ success: true, message: 'Restaurant commission bootstrap fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getRestaurantCommissionById(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid commission id' });
        }
        const commission = await adminService.getRestaurantCommissionById(id);
        if (!commission) {
            return res.status(404).json({ success: false, message: 'Commission not found' });
        }
        res.status(200).json({ success: true, message: 'Commission fetched successfully', data: { commission } });
    } catch (error) {
        next(error);
    }
}

export async function createRestaurantCommission(req, res, next) {
    try {
        const body = validateRestaurantCommissionUpsertDto(req.body || {});
        const created = await adminService.createRestaurantCommission(body);
        res.status(201).json({ success: true, message: 'Commission created successfully', data: { commission: created } });
    } catch (error) {
        next(error);
    }
}

export async function updateRestaurantCommission(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid commission id' });
        }
        const body = validateRestaurantCommissionUpsertDto(req.body || {});
        const updated = await adminService.updateRestaurantCommission(id, body);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Commission not found' });
        }
        res.status(200).json({ success: true, message: 'Commission updated successfully', data: { commission: updated } });
    } catch (error) {
        next(error);
    }
}

export async function deleteRestaurantCommission(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid commission id' });
        }
        const result = await adminService.deleteRestaurantCommission(id);
        if (!result) {
            return res.status(404).json({ success: false, message: 'Commission not found' });
        }
        res.status(200).json({ success: true, message: 'Commission deleted successfully', data: result });
    } catch (error) {
        next(error);
    }
}

export async function toggleRestaurantCommissionStatus(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid commission id' });
        }
        const updated = await adminService.toggleRestaurantCommissionStatus(id);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Commission not found' });
        }
        res.status(200).json({ success: true, message: 'Status updated successfully', data: { commission: updated } });
    } catch (error) {
        next(error);
    }
}

// ----- Delivery commission rules (admin) -----
export async function getDeliveryCommissionRules(req, res, next) {
    try {
        const data = await adminService.getDeliveryCommissionRules();
        res.status(200).json({ success: true, message: 'Commission rules fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function createDeliveryCommissionRule(req, res, next) {
    try {
        const body = validateDeliveryCommissionRuleDto(req.body || {});
        const created = await adminService.createDeliveryCommissionRule(body);
        res.status(201).json({ success: true, message: 'Commission rule created successfully', data: { commission: created } });
    } catch (error) {
        next(error);
    }
}

export async function updateDeliveryCommissionRule(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid commission id' });
        }
        const body = validateDeliveryCommissionRuleDto(req.body || {});
        const updated = await adminService.updateDeliveryCommissionRule(id, body);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Commission rule not found' });
        }
        res.status(200).json({ success: true, message: 'Commission rule updated successfully', data: { commission: updated } });
    } catch (error) {
        next(error);
    }
}

export async function deleteDeliveryCommissionRule(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid commission id' });
        }
        const result = await adminService.deleteDeliveryCommissionRule(id);
        if (!result) {
            return res.status(404).json({ success: false, message: 'Commission rule not found' });
        }
        res.status(200).json({ success: true, message: 'Commission rule deleted successfully', data: result });
    } catch (error) {
        next(error);
    }
}

export async function toggleDeliveryCommissionRuleStatus(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid commission id' });
        }
        const { status } = validateOptionalStatusDto(req.body || {});
        if (typeof status !== 'boolean') {
            return res.status(400).json({ success: false, message: 'status is required' });
        }
        const updated = await adminService.toggleDeliveryCommissionRuleStatus(id, status);
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Commission rule not found' });
        }
        res.status(200).json({ success: true, message: 'Status updated successfully', data: { commission: updated } });
    } catch (error) {
        next(error);
    }
}

// ----- Fee Settings (admin) -----
export async function getFeeSettings(req, res, next) {
    try {
        const data = await adminService.getFeeSettings(req.query?.zoneId);
        res.status(200).json({ success: true, message: 'Fee settings fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

/** GET /fee-settings/public: the zone's fees plus the order limits in force. */
export async function getPublicFeeSettings(req, res, next) {
    try {
        const data = await adminService.getPublicFeeSettings(req.query?.zoneId);
        res.status(200).json({ success: true, message: 'Fee settings fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function createOrUpdateFeeSettings(req, res, next) {
    try {
        const body = validateFeeSettingsUpsertDto(req.body || {});
        const feeSettings = await adminService.upsertFeeSettings(body);
        res.status(200).json({ success: true, message: 'Fee settings saved successfully', data: { feeSettings } });
    } catch (error) {
        next(error);
    }
}

// ----- Referral Settings (admin) -----
export async function getReferralSettings(req, res, next) {
    try {
        const data = await adminService.getReferralSettings();
        res.status(200).json({ success: true, message: 'Referral settings fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function createOrUpdateReferralSettings(req, res, next) {
    try {
        const body = validateReferralSettingsUpsertDto(req.body || {});
        const referralSettings = await adminService.upsertReferralSettings(body);
        res.status(200).json({ success: true, message: 'Referral settings saved successfully', data: { referralSettings } });
    } catch (error) {
        next(error);
    }
}

// ----- Delivery Cash Limit (admin) -----
export async function getDeliveryCashLimit(req, res, next) {
    try {
        const data = await adminService.getDeliveryCashLimitSettings();
        res.status(200).json({ success: true, message: 'Delivery cash limit fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function updateDeliveryCashLimit(req, res, next) {
    try {
        const data = await adminService.upsertDeliveryCashLimitSettings(req.body || {});
        res.status(200).json({ success: true, message: 'Delivery cash limit updated successfully', data });
    } catch (error) {
        next(error);
    }
}

// ----- Delivery Emergency Help (admin) -----
export async function getEmergencyHelp(req, res, next) {
    try {
        const data = await adminService.getDeliveryEmergencyHelp();
        res.status(200).json({ success: true, message: 'Emergency help fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function createOrUpdateEmergencyHelp(req, res, next) {
    try {
        const body = validateDeliveryEmergencyHelpUpsertDto(req.body || {});
        const data = await adminService.upsertDeliveryEmergencyHelp(body);
        res.status(200).json({ success: true, message: 'Emergency help saved successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function approveRestaurant(req, res, next) {
    try {
        const { id } = req.params;
        if (!isId(id)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid restaurant id'
            });
        }
        const restaurant = await adminService.approveRestaurant(id);
        if (!restaurant) {
            return res.status(404).json({
                success: false,
                message: 'Restaurant not found'
            });
        }
        res.status(200).json({
            success: true,
            message: 'Restaurant approved successfully',
            data: restaurant
        });
    } catch (error) {
        next(error);
    }
}

export async function createRestaurant(req, res, next) {
    try {
        const restaurant = await adminService.createRestaurantByAdmin(req.body || {});
        // Created from an unregistered lead: the lead is converted, so drop it.
        let leadRemoved = false;
        if (req.body?.leadId) {
            try {
                leadRemoved = await adminService.consumeUnregisteredLead(req.body.leadId);
            } catch {
                leadRemoved = false;
            }
        }
        res.status(201).json({
            success: true,
            message: 'Restaurant created successfully',
            data: restaurant,
            ...(req.body?.leadId ? { leadRemoved } : {})
        });
    } catch (error) {
        next(error);
    }
}

export async function rejectRestaurant(req, res, next) {
    try {
        const { id } = req.params;
        const { reason } = req.body || {};
        if (!isId(id)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid restaurant id'
            });
        }
        const restaurant = await adminService.rejectRestaurant(id, reason);
        if (!restaurant) {
            return res.status(404).json({
                success: false,
                message: 'Restaurant not found'
            });
        }
        res.status(200).json({
            success: true,
            message: 'Restaurant rejected successfully',
            data: restaurant
        });
    } catch (error) {
        next(error);
    }
}

// ----- Delivery join requests -----
export async function getDeliveryJoinRequests(req, res, next) {
    try {
        const data = await adminService.getDeliveryJoinRequests(req.query);
        res.status(200).json({
            success: true,
            message: 'Delivery join requests fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}


// ----- Support tickets -----
export async function getSupportTicketStats(req, res, next) {
    try {
        const data = await adminService.getSupportTicketStats();
        res.status(200).json({
            success: true,
            message: 'Support ticket stats fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getSupportTickets(req, res, next) {
    try {
        const data = await adminService.getDeliverySupportTickets(req.query);
        res.status(200).json({
            success: true,
            message: 'Support tickets fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function updateSupportTicket(req, res, next) {
    try {
        const ticket = await adminService.updateDeliverySupportTicket(req.params.id, req.body);
        if (!ticket) {
            return res.status(404).json({
                success: false,
                message: 'Support ticket not found'
            });
        }
        res.status(200).json({
            success: true,
            message: 'Support ticket updated successfully',
            data: ticket
        });
    } catch (error) {
        next(error);
    }
}

// ----- Delivery partners -----
export async function getRiderActiveOrders(req, res, next) {
    try {
        const orders = await adminService.getRiderActiveOrders();
        res.status(200).json({
            success: true,
            message: 'Rider active orders fetched successfully',
            data: { orders }
        });
    } catch (error) {
        next(error);
    }
}

export async function getDeliveryPartners(req, res, next) {
    try {
        const data = await adminService.getDeliveryPartners(req.query);
        res.status(200).json({
            success: true,
            message: 'Delivery partners fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getDeliverymanReviews(req, res, next) {
    try {
        const data = await adminService.getDeliverymanReviews(req.query);
        res.status(200).json({
            success: true,
            message: 'Deliveryman reviews fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getContactMessages(req, res, next) {
    try {
        const data = await adminService.getContactMessages(req.query);
        res.status(200).json({
            success: true,
            message: 'Contact messages fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getBalanceSheetRestaurants(req, res, next) {
    try {
        const data = await adminService.getRestaurantBalances(req.query);
        res.status(200).json({ success: true, message: 'Restaurant balances fetched', data });
    } catch (error) {
        next(error);
    }
}

export async function getBalanceSheetRiders(req, res, next) {
    try {
        const data = await adminService.getRiderBalances(req.query);
        res.status(200).json({ success: true, message: 'Rider balances fetched', data });
    } catch (error) {
        next(error);
    }
}

export async function payoutBalance(req, res, next) {
    try {
        const data = await adminService.payoutEntity(req.params.entityType, req.params.entityId, {
            ...(req.body || {}),
            // Recorded on the settlement so a payout can be traced to who ran it.
            adminId: req.user?.userId,
        });
        res.status(200).json({ success: true, message: 'Payout recorded', data });
    } catch (error) {
        next(error);
    }
}

export async function getBalanceSheetHistory(req, res, next) {
    try {
        const data = await adminService.getSettlementHistory(req.query);
        res.status(200).json({ success: true, message: 'Settlement history fetched', data });
    } catch (error) {
        next(error);
    }
}

export async function setRestaurantBillingMode(req, res, next) {
    try {
        const data = await adminService.setRestaurantBillingMode(req.params.id, req.body?.billingMode);
        res.status(200).json({ success: true, message: 'Billing mode updated', data });
    } catch (error) {
        next(error);
    }
}

export async function getItemCommissions(req, res, next) {
    try {
        const data = await adminService.getItemCommissions(req.params.id);
        res.status(200).json({ success: true, message: 'Dish commissions fetched', data });
    } catch (error) {
        next(error);
    }
}

export async function fillItemCommissions(req, res, next) {
    try {
        const data = await adminService.fillItemCommissions(req.params.id, req.body || {});
        res.status(200).json({ success: true, message: `${data.updated} dish rate(s) set`, data });
    } catch (error) {
        next(error);
    }
}

export async function upsertItemCommission(req, res, next) {
    try {
        const data = await adminService.upsertItemCommission(req.params.id, req.params.itemId, req.body || {});
        res.status(200).json({ success: true, message: 'Dish commission updated', data });
    } catch (error) {
        next(error);
    }
}

export async function getDeliveryPartnerSessions(req, res, next) {
    try {
        const data = await adminService.getDeliveryPartnerSessions(req.params.id, req.query);
        res.status(200).json({ success: true, message: 'Duty log fetched', data });
    } catch (error) {
        next(error);
    }
}

export async function getDeliveryPartnerById(req, res, next) {
    try {
        const delivery = await adminService.getDeliveryPartnerById(req.params.id);
        if (!delivery) {
            return res.status(404).json({
                success: false,
                message: 'Delivery partner not found'
            });
        }
        res.status(200).json({
            success: true,
            message: 'Delivery partner fetched successfully',
            data: { delivery }
        });
    } catch (error) {
        next(error);
    }
}

export async function approveDeliveryPartner(req, res, next) {
    try {
        const partner = await adminService.approveDeliveryPartner(req.params.id);
        if (!partner) {
            return res.status(404).json({
                success: false,
                message: 'Delivery partner not found'
            });
        }
        res.status(200).json({
            success: true,
            message: 'Delivery partner approved successfully',
            data: partner
        });
    } catch (error) {
        next(error);
    }
}

export async function rejectDeliveryPartner(req, res, next) {
    try {
        const reason = req.body?.reason != null ? String(req.body.reason).trim() : '';
        const partner = await adminService.rejectDeliveryPartner(req.params.id, reason);
        if (!partner) {
            return res.status(404).json({
                success: false,
                message: 'Delivery partner not found'
            });
        }
        res.status(200).json({
            success: true,
            message: 'Delivery partner rejected successfully',
            data: partner
        });
    } catch (error) {
        next(error);
    }
}

// ----- Zones -----
export async function listLedgerEntries(req, res, next) {
    try {
        const data = await adminService.listLedgerEntries(req.query);
        return res.status(200).json({ success: true, message: 'Ledger entries fetched successfully', data: data });
    } catch (error) { next(error); }
}

export async function createLedgerEntry(req, res, next) {
    try {
        const data = await adminService.createLedgerEntry(req.body || {}, req.user?.userId);
        return res.status(201).json({ success: true, message: 'Entry recorded', data: data });
    } catch (error) { next(error); }
}

export async function updateLedgerEntry(req, res, next) {
    try {
        const data = await adminService.updateLedgerEntry(req.params.id, req.body || {});
        return res.status(200).json({ success: true, message: 'Entry updated', data: data });
    } catch (error) { next(error); }
}

export async function deleteLedgerEntry(req, res, next) {
    try {
        const data = await adminService.deleteLedgerEntry(req.params.id);
        return res.status(200).json({ success: true, message: 'Entry deleted', data: data });
    } catch (error) { next(error); }
}

export async function listCuisines(req, res, next) {
    try {
        const data = await adminService.listCuisines(req.query);
        return res.status(200).json({ success: true, message: 'Cuisines fetched successfully', data: data });
    } catch (error) { next(error); }
}

export async function createCuisine(req, res, next) {
    try {
        const data = await adminService.createCuisine(req.body || {});
        return res.status(201).json({ success: true, message: 'Cuisine created successfully', data: data });
    } catch (error) { next(error); }
}

export async function updateCuisine(req, res, next) {
    try {
        const data = await adminService.updateCuisine(req.params.id, req.body || {});
        return res.status(200).json({ success: true, message: 'Cuisine updated successfully', data: data });
    } catch (error) { next(error); }
}

export async function deleteCuisine(req, res, next) {
    try {
        const data = await adminService.deleteCuisine(req.params.id);
        return res.status(200).json({ success: true, message: data.deleted ? 'Cuisine deleted' : 'Cuisine hidden from the picker', data: data });
    } catch (error) { next(error); }
}

export async function getZoneCities(req, res, next) {
    try {
        const data = await adminService.getZoneCities();
        return res.status(200).json({ success: true, message: 'Zone cities fetched successfully', data: data });
    } catch (error) {
        next(error);
    }
}

export async function getZones(req, res, next) {
    try {
        const data = await adminService.getZones(req.query);
        res.status(200).json({
            success: true,
            message: 'Zones fetched successfully',
            data
        });
    } catch (error) {
        next(error);
    }
}

export async function getZoneById(req, res, next) {
    try {
        const zone = await adminService.getZoneById(req.params.id);
        if (!zone) {
            return res.status(404).json({
                success: false,
                message: 'Zone not found'
            });
        }
        res.status(200).json({
            success: true,
            message: 'Zone fetched successfully',
            data: { zone }
        });
    } catch (error) {
        next(error);
    }
}

export async function createZone(req, res, next) {
    try {
        const result = await adminService.createZone(req.body || {}, { adminId: req.user?.userId });
        if (result.error) {
            return res.status(400).json({
                success: false,
                message: result.error
            });
        }
        res.status(201).json({
            success: true,
            message: 'Zone created successfully',
            data: result
        });
    } catch (error) {
        next(error);
    }
}

export async function updateZone(req, res, next) {
    try {
        const result = await adminService.updateZone(req.params.id, req.body || {}, { adminId: req.user?.userId });
        if (!result) {
            return res.status(404).json({
                success: false,
                message: 'Zone not found'
            });
        }
        res.status(200).json({
            success: true,
            message: 'Zone updated successfully',
            data: result
        });
    } catch (error) {
        next(error);
    }
}

export async function deleteZone(req, res, next) {
    try {
        const result = await adminService.deleteZone(req.params.id, { adminId: req.user?.userId });
        if (!result) {
            return res.status(404).json({
                success: false,
                message: 'Zone not found'
            });
        }
        res.status(200).json({
            success: true,
            message: 'Zone deleted successfully',
            data: result
        });
    } catch (error) {
        next(error);
    }
}

/** Several zones drawn in one session, saved together or not at all. */
export async function createZonesBulk(req, res, next) {
    try {
        const result = await adminService.createZonesBulk(req.body || {}, { adminId: req.user?.userId });
        if (result.errors) {
            const n = result.errors.length;
            return res.status(400).json({
                success: false,
                message: `${n} zone${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} fixing. Nothing was saved yet.`,
                data: { errors: result.errors },
            });
        }
        res.status(201).json({
            success: true,
            message: `${result.zones.length} zone${result.zones.length === 1 ? '' : 's'} created`,
            data: result,
        });
    } catch (error) {
        next(error);
    }
}

/** Riders, ongoing orders, small zones and restaurants that would block deleting a zone. */
export async function getZoneDependencies(req, res, next) {
    try {
        const result = await adminService.getZoneDependencies(req.params.id);
        if (!result) {
            return res.status(404).json({ success: false, message: 'This zone is no longer available.' });
        }
        const { zone, ...counts } = result;
        const canDelete = !counts.riders && !counts.ongoingOrders && !counts.smallZones && !counts.restaurants && !counts.cohort;
        res.status(200).json({
            success: true,
            message: 'Zone dependencies fetched successfully',
            data: { zoneId: zone.id, name: zone.name, ...counts, canDelete },
        });
    } catch (error) {
        next(error);
    }
}

// ----- COD & User Payments -----
const ZONE_PAYMENT_SELECT = {
    id: true, name: true, city: true,
    codEnabled: true, codMinDeliveredOrders: true, onlinePaymentEnabled: true,
    parentZoneId: true, parentZone: { select: { name: true } },
};

// One zone as the screen shows it: the stored settings and what they mean.
// effective keeps its COD shape; online payment sits beside it so an older
// screen reading effective.newCustomer is unaffected. A small zone's blanks
// follow its main zone (`main`, when given), as checkout does.
const zonePaymentView = (zone, platformCodEnabled, main = null) => {
    const merged = main
        ? {
            ...zone,
            codEnabled: zone.codEnabled ?? main.codEnabled,
            onlinePaymentEnabled: zone.onlinePaymentEnabled ?? main.onlinePaymentEnabled,
            codMinDeliveredOrders: Number(zone.codMinDeliveredOrders) > 0
                ? zone.codMinDeliveredOrders
                : main.codMinDeliveredOrders,
        }
        : zone;
    const effective = effectiveCod(merged, platformCodEnabled);
    return {
        ...zone,
        parentZoneName: zone.parentZone?.name || null,
        effective,
        effectiveOnlinePayment: effectiveOnlinePayment(merged, effective),
    };
};

// The screen shows the platform switch and every zone's own setting side by
// side, because "why can this customer not pay cash" is a question about all
// three inputs at once.
export async function getCodSettings(req, res, next) {
    try {
        const platformEnabled = await resolvePlatformCodEnabled();
        // Every zone, inactive ones included: a zone that is off today still
        // carries the COD setting it will come back with. Deleted zones never come back.
        const zones = await prisma.foodZone.findMany({
            where: { deletedAt: null },
            select: ZONE_PAYMENT_SELECT,
            orderBy: [{ city: 'asc' }, { name: 'asc' }],
        });

        res.status(200).json({
            success: true,
            message: 'COD settings fetched successfully',
            data: {
                platformCodEnabled: platformEnabled,
                // No platform-wide online switch: a zone that says nothing takes
                // online payments. Sent so the screen does not have to assume it.
                platformOnlinePaymentEnabled: true,
                zones: zones.map((zone) => zonePaymentView(
                    zone,
                    platformEnabled,
                    zone.parentZoneId ? zones.find((z) => z.id === zone.parentZoneId) : null,
                )),
            },
        });
    } catch (error) {
        next(error);
    }
}

export async function updateCodSettings(req, res, next) {
    try {
        const raw = req.body?.codEnabled;
        const codEnabled = raw === true || raw === 'true' ? true
            : raw === false || raw === 'false' ? false
                : null;
        if (codEnabled === null) {
            return res.status(400).json({ success: false, message: 'codEnabled must be true or false' });
        }

        const saved = await setPlatformCodEnabled(codEnabled);
        res.status(200).json({
            success: true,
            message: 'COD settings updated successfully',
            data: { platformCodEnabled: saved },
        });
    } catch (error) {
        next(error);
    }
}

export async function updateZoneCodSettings(req, res, next) {
    try {
        const { data, error } = parseZoneCodSettings(req.body || {});
        if (error) {
            return res.status(400).json({ success: false, message: error });
        }

        const id = String(req.params.id || '');
        const exists = await prisma.foodZone.findUnique({ where: { id }, select: { id: true } });
        if (!exists) {
            return res.status(404).json({ success: false, message: 'Zone not found' });
        }

        const zone = await prisma.foodZone.update({
            where: { id },
            data,
            select: ZONE_PAYMENT_SELECT,
        });

        const platformEnabled = await resolvePlatformCodEnabled();
        const main = zone.parentZoneId
            ? await prisma.foodZone.findUnique({ where: { id: zone.parentZoneId }, select: ZONE_PAYMENT_SELECT })
            : null;
        res.status(200).json({
            success: true,
            message: 'Zone COD settings updated successfully',
            data: { zone: zonePaymentView(zone, platformEnabled, main) },
        });
    } catch (error) {
        next(error);
    }
}

// Admin refund is POST /orders/:orderId/refund → orderController.processRefundAdminController
// → orderService.processRefundAdmin, which does the real Razorpay refund + ledger
// update. This file used to carry a second, unrouted refund handler that called
// adminService.processRefund — a function that was never defined, so it could
// only ever 500 if something had wired it up.

export async function getWithdrawals(req, res, next) {
    try {
        const data = await adminService.getWithdrawals(req.query || {});
        res.status(200).json({ success: true, message: 'Withdrawals fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function updateWithdrawalStatus(req, res, next) {
    try {
        const { id } = req.params;
        const data = await adminService.updateWithdrawalStatus(id, req.body || {});
        res.status(200).json({ success: true, message: 'Withdrawal status updated successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getDeliveryWithdrawals(req, res, next) {
    try {
        const data = await adminService.getDeliveryWithdrawals(req.query || {});
        res.status(200).json({ success: true, message: 'Delivery withdrawals fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function updateDeliveryWithdrawalStatus(req, res, next) {
    try {
        const { id } = req.params;
        const data = await adminService.updateDeliveryWithdrawalStatus(id, req.body || {});
        res.status(200).json({ success: true, message: 'Delivery withdrawal status updated successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getDeliveryWallets(req, res, next) {
    try {
        const data = await adminService.getDeliveryWallets(req.query || {});
        res.status(200).json({ success: true, message: 'Delivery wallets fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function updateDeliveryBoyWallet(req, res, next) {
    try {
        // The acting admin is recorded on the ledger entry — an adjustment
        // nobody is named on is not much of an audit trail.
        const data = await adminService.updateDeliveryBoyWallet(req.body, req.user?.userId);
        res.status(200).json({ success: true, message: 'Wallet updated successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function updateDeliveryPartnerProfile(req, res, next) {
    try {
        const { id } = req.params;
        // Multipart when document photos are replaced; plain JSON otherwise.
        const data = await adminService.updateDeliveryPartnerProfile(id, req.body || {}, { adminId: req.user?.userId, files: req.files || [] });
        res.status(200).json({
            success: true,
            message: 'Delivery partner updated successfully',
            data,
        });
    } catch (error) {
        next(error);
    }
}

export async function setDeliveryPartnerBlocked(req, res, next) {
    try {
        const blocked = req.body?.blocked !== false && req.body?.blocked !== 'false';
        // Blocking needs a reason: the rider is shown it when they try to log in.
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
        if (blocked && !reason) {
            return res.status(400).json({ success: false, message: 'A reason is required to block a delivery partner' });
        }
        await adminService.setDeliveryPartnerBlocked(req.params.id, blocked, reason);
        res.status(200).json({
            success: true,
            message: blocked ? 'Delivery partner blocked' : 'Delivery partner unblocked',
        });
    } catch (error) {
        next(error);
    }
}

export async function deleteDeliveryPartnerPermanently(req, res, next) {
    try {
        await adminService.deleteDeliveryPartnerPermanently(req.params.id);
        res.status(200).json({ success: true, message: 'Delivery partner deleted' });
    } catch (error) {
        next(error);
    }
}

export async function deleteDeliveryPartner(req, res, next) {
    try {
        const { id } = req.params;
        const reason = typeof req.body?.reason === 'string' ? req.body.reason : '';
        await adminService.deleteDeliveryPartner(id, reason);
        res.status(200).json({ success: true, message: 'Delivery partner deactivated successfully' });
    } catch (error) {
        next(error);
    }
}

export async function getCashLimitSettlements(req, res, next) {
    try {
        const data = await adminService.getCashLimitSettlements(req.query || {});
        res.status(200).json({ success: true, message: 'Cash limit settlements fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getSidebarBadges(req, res, next) {
    try {
        const counts = await adminService.getSidebarBadges();
        res.status(200).json({ success: true, counts });
    } catch (error) {
        next(error);
    }
}

export async function getExpiredFssaiNotifications(req, res, next) {
    try {
        const { listExpiredFssaiRestaurants } = await import('../../restaurant/services/fssaiExpiry.service.js');
        const items = await listExpiredFssaiRestaurants();
        res.status(200).json({
            success: true,
            message: 'Expired FSSAI notifications fetched successfully',
            data: { items }
        });
    } catch (error) {
        next(error);
    }
}
export async function bulkApproveFoodItems(req, res, next) {
    try {
        const { restaurantId } = req.body;
        const result = await adminService.bulkApproveFoodItems(restaurantId);
        res.status(200).json({
            success: true,
            message: `Successfully approved ${result.modifiedCount} items`,
            data: result
        });
    } catch (error) {
        next(error);
    }
}

export async function bulkDeleteFoodItems(req, res, next) {
    try {
        const { restaurantId, foodIds, selectAll, search } = req.body || {};
        const result = await adminService.bulkDeleteFoods({
            restaurantId,
            foodIds,
            selectAll: selectAll === true,
            search,
            category: req.body?.category,
        });
        res.status(200).json({
            success: true,
            message: `Successfully deleted ${result.deletedCount} item(s)`,
            data: result,
        });
    } catch (error) {
        next(error);
    }
}

// ----- Subscription Settings -----
export async function getRestaurantSubscriptionSettings(req, res, next) {
    try {
        const data = await adminService.getRestaurantSubscriptionSettings();
        res.status(200).json({ success: true, message: 'Subscription settings fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function updateRestaurantSubscriptionSettings(req, res, next) {
    try {
        const data = await adminService.updateRestaurantSubscriptionSettings(req.body);
        res.status(200).json({ success: true, message: 'Subscription settings updated successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function getRestaurantSubscriptionHistory(req, res, next) {
    try {
        const data = await adminService.getAdminRestaurantSubscriptionHistory(req.query || {});
        res.status(200).json({ success: true, message: 'Restaurant subscription history fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

// ----- Feature Settings -----
export async function getFeatureSettings(req, res, next) {
    try {
        const data = await featureSettingsService.listFeatureSettings();
        res.status(200).json({ success: true, message: 'Feature settings fetched successfully', data });
    } catch (error) {
        next(error);
    }
}

export async function updateFeatureSetting(req, res, next) {
    try {
        const key = req.params?.key;
        const data = await featureSettingsService.updateFeatureSetting(key, req.body || {});
        if (!data) {
            return res.status(404).json({ success: false, message: 'Feature not found' });
        }
        res.status(200).json({ success: true, message: 'Feature setting updated successfully', data });
    } catch (error) {
        next(error);
    }
}

/**
 * Restaurant opening hours, edited by an admin.
 *
 * The same service the restaurant's own screen uses. A day holds a list of
 * slots, so a kitchen that shuts between lunch and dinner can say so; the first
 * slot is mirrored into openingTime/closingTime for everything still reading
 * those two fields.
 */
export async function getRestaurantOutletTimings(req, res, next) {
    try {
        const data = await getOutletTimingsForRestaurant(req.params.id);
        res.status(200).json({ success: true, data });
    } catch (error) {
        next(error);
    }
}

export async function updateRestaurantOutletTimings(req, res, next) {
    try {
        const data = await upsertOutletTimingsForRestaurant(req.params.id, req.body?.outletTimings ?? req.body);
        res.status(200).json({ success: true, message: 'Outlet timings updated', data });
    } catch (error) {
        next(error);
    }
}

/** Storefront videos, edited by an admin rather than by the restaurant. */
export async function listRestaurantVideosAdmin(req, res, next) {
    try {
        const data = await listRestaurantVideos(req.params.id);
        res.status(200).json({ success: true, data });
    } catch (error) {
        next(error);
    }
}

export async function uploadRestaurantVideosAdmin(req, res, next) {
    try {
        const data = await uploadRestaurantVideos(req.params.id, req.files || []);
        res.status(201).json({ success: true, message: 'Video uploaded', data });
    } catch (error) {
        next(error);
    }
}

export async function deleteRestaurantVideoAdmin(req, res, next) {
    try {
        // The path, not the signed url: urls expire within the hour, so one sent
        // back by the browser may no longer match what is stored.
        const data = await deleteRestaurantVideo(req.params.id, req.body?.path || req.query?.path);
        res.status(200).json({ success: true, message: 'Video removed', data });
    } catch (error) {
        next(error);
    }
}
