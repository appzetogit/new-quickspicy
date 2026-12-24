import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { calculateOrderPricing } from './order-pricing.service.js';
import { createOrder, releaseCouponUsageForOrder } from './order.service.js';
import { validateCalculateOrderDto } from '../validators/order.validator.js';
import { toOrder } from '../order.mapper.js';
import { createAdminOffer } from '../../admin/services/adminOffer.service.js';
import { couponOrderReport } from '../../admin/services/adminTools.service.js';
import { promoUsageReport } from '../../admin/services/reportPromo.service.js';
import { validateCreateOfferDto } from '../../admin/validators/offer.validator.js';
import { offersOnOrder, requestedCodes } from '../../shared/orderOffers.js';

/** Two offers on one order (client CR-05): pricing, use counts, money split, reports. */
const HERE = testPatch(58);
const tag = uniqueTag('TWO').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
let zone; let restaurant; let user; let dish; let fees;
const offerIds = [];
const ADDRESS = {
    label: 'Home', name: 'A', phone: '9811122233', street: '1 Road', city: 'Indore', state: 'MP', zipCode: '452001',
    location: { type: 'Point', coordinates: [HERE.lng + 0.005, HERE.lat] },
};

let n = 0;
const coupon = async (extra) => {
    const couponCode = `${tag}${n += 1}`.slice(-20);
    await createAdminOffer(validateCreateOfferDto({
        couponCode, discountType: 'percentage', discountValue: 30, customerScope: 'all',
        restaurantScope: 'selected', restaurantIds: [restaurant.id], ...extra,
    }));
    const row = await prisma.foodOffer.findUnique({ where: { couponCode } });
    offerIds.push(row.id);
    return row;
};
const items = (quantity = 1) => [{ itemId: dish.id, name: dish.name, price: 200, quantity }];
const quote = async (couponCodes, quantity) => (await calculateOrderPricing(user.id, {
    restaurantId: restaurant.id, items: items(quantity), couponCodes, deliveryAddress: ADDRESS,
})).pricing;

test.before(async () => {
    zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: HERE.ring, isActive: true } });
    fees = await prisma.foodFeeSettings.create({ data: { zoneId: zone.id, isActive: true, platformFee: 5 } });
    await prisma.deliveryFeeBand.create({ data: { feeSettingsId: fees.id, minDistanceKm: 0, maxDistanceKm: 30, fee: 40, feePerKm: 0 } });
    user = await prisma.foodUser.create({ data: { name: `${tag} Customer`, phone: uniquePhone('7') } });
    restaurant = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Kitchen`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            zoneId: zone.id, latitude: HERE.lat, longitude: HERE.lng, isAcceptingOrders: true, outsideHoursOverride: true,
        },
    });
    dish = await prisma.foodItem.create({
        data: { restaurantId: restaurant.id, name: 'Biryani', price: 200, approvalStatus: 'approved', isAvailable: true },
    });
});

test.after(async () => {
    const ids = (await prisma.foodOrder.findMany({ where: { restaurantId: restaurant.id }, select: { id: true } })).map((o) => o.id);
    await prisma.foodNotification.deleteMany({ where: { ownerId: { in: [user.id, restaurant.id] } } });
    await prisma.payment.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodOffer.deleteMany({ where: { id: { in: offerIds } } });
    await prisma.foodItem.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodRestaurantOutletTimings.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodRestaurant.deleteMany({ where: { id: restaurant.id } });
    await prisma.foodUser.deleteMany({ where: { id: user.id } });
    await prisma.deliveryFeeBand.deleteMany({ where: { feeSettingsId: fees.id } });
    await prisma.foodFeeSettings.deleteMany({ where: { id: fees.id } });
    await prisma.foodZone.deleteMany({ where: { id: zone.id } });
    await prisma.$disconnect();
});

test('free delivery and 30% off food work together, each shown on its own', async () => {
    const [free, thirty] = [await coupon({ discountType: 'free_delivery' }), await coupon()];
    const plain = await quote([]);
    assert.equal(plain.deliveryFee, 40);
    const p = await quote([free.couponCode, thirty.couponCode]);
    assert.deepEqual(p.couponCodes, [free.couponCode, thirty.couponCode]);
    assert.deepEqual([p.discount, p.deliveryFee, p.deliveryFeeGst, p.fullDeliveryFee], [60, 0, 0, 40]);
    assert.deepEqual(p.appliedCoupons.map((c) => [c.title, c.discount, c.deliveryDiscount]), [['FREE DELIVERY', 0, 40], ['30% OFF', 60, 0]]);
    const taxOff = plain.tax - p.tax;
    assert.equal(Math.round((plain.total - p.total) * 100) / 100, Math.round((100 + taxOff + plain.deliveryFeeGst) * 100) / 100);
    // The one coupon an older app reads is the one off the food.
    assert.equal(p.couponCode, thirty.couponCode);
    assert.equal(p.appliedCoupon.discount, 60);
});

test('one that does not qualify leaves the other in place', async () => {
    const [thirty, big] = [await coupon(), await coupon({ minOrderValue: 1000 })];
    const p = await quote([big.couponCode, thirty.couponCode]);
    assert.deepEqual(p.couponCodes, [thirty.couponCode]);
    assert.equal(p.discount, 60);
    assert.deepEqual(p.couponErrors.map((e) => [e.couponCode, e.code]), [[big.couponCode, 'min-order']]);
});

test('the same code twice, a third code, and exclusive offers', async () => {
    const [a, b, c, alone] = [await coupon(), await coupon(), await coupon(), await coupon({ isExclusive: true })];
    assert.equal((await quote([a.couponCode, a.couponCode.toLowerCase()])).discount, 60);
    const three = await quote([a.couponCode, b.couponCode, c.couponCode]);
    assert.deepEqual([three.discount, three.couponErrors[0].code], [120, 'too-many-offers']);
    assert.throws(() => validateCalculateOrderDto({ items: items(), restaurantId: restaurant.id, couponCodes: ['A', 'B', 'C'] }), /At most two offers/);
    for (const pair of [[a, alone], [alone, a]]) {
        const p = await quote(pair.map((o) => o.couponCode));
        assert.deepEqual(p.couponCodes, [pair[0].couponCode], 'the first stays');
        assert.match(p.couponErrors[0].message, new RegExp(`${alone.couponCode} cannot be combined`));
    }
    assert.equal((await quote([alone.couponCode])).discount, 60);
});

test('two offers never take off more than the food, and free delivery is not wasted', async () => {
    const [a, b] = [await coupon({ discountValue: 80 }), await coupon({ discountValue: 60 })];
    const p = await quote([a.couponCode, b.couponCode]);
    assert.deepEqual(p.appliedOffers.map((o) => o.discount), [160, 40]);
    assert.equal(p.discount, 200);
    assert.ok(p.total >= 0);
    const [free, again, part] = [await coupon({ discountType: 'free_delivery' }), await coupon({ discountType: 'free_delivery' }), await coupon({ discountType: 'free_delivery', maxDiscount: 25 })];
    assert.equal((await quote([free.couponCode, again.couponCode])).couponErrors[0].code, 'delivery-already-free');
    assert.equal((await quote([part.couponCode])).deliveryFee, 15);
    assert.throws(() => validateCreateOfferDto({ couponCode: 'RESTFREE', discountType: 'free_delivery' }, { capRequired: true }), /created by the admin/);
});

test('an order keeps both offers: use counts, who pays, reports, and giving them back', async () => {
    const free = await coupon({ discountType: 'free_delivery', perUserLimit: 1 });
    const half = await coupon({ adminBearPercentage: 50, restaurantBearPercentage: 50, perUserLimit: 1 });
    const codes = [free.couponCode, half.couponCode];
    const p = await quote(codes);
    const body = {
        restaurantId: restaurant.id, items: items(), address: ADDRESS, deliveryAddress: ADDRESS, paymentMethod: 'cash',
        customerName: 'A', customerPhone: '9811122233',
        pricing: { subtotal: 200, total: p.total, couponCodes: codes },
    };
    const placed = await createOrder(user.id, body);
    const id = String(placed.order._id || placed.order.id);
    const row = await prisma.foodOrder.findUnique({ where: { id }, include: { foodTransaction: true } });
    assert.equal(Number(row.total), p.total);
    assert.equal(row.couponCode, half.couponCode);
    assert.deepEqual(row.appliedOffers.map((o) => [o.code, o.discount, o.deliveryDiscount]), [[free.couponCode, 0, 40], [half.couponCode, 60, 0]]);
    assert.equal(toOrder(row).pricing.appliedOffers.length, 2);
    assert.deepEqual([Number(row.foodTransaction.adminDiscountShare), Number(row.foodTransaction.restaurantDiscountShare)], [30, 30]);

    const used = async () => (await prisma.foodOffer.findMany({ where: { id: { in: [free.id, half.id] } }, select: { usedCount: true } })).map((o) => o.usedCount);
    assert.deepEqual(await used(), [1, 1]);
    // Each is used up on its own, and the order says which.
    await assert.rejects(() => createOrder(user.id, { ...body, items: items(2), pricing: { ...body.pricing, subtotal: 400 } }), /already used this coupon/);

    for (const [code, value] of [[free.couponCode, 40], [half.couponCode, 60]]) {
        const usage = (await promoUsageReport({ couponCode: code })).coupons;
        assert.deepEqual(usage.map((c) => [c.couponCode, c.redemptions, c.totalDiscount]), [[code, 1, value]]);
        const report = await couponOrderReport({ couponCode: code });
        assert.deepEqual(report.coupons.map((c) => [c.couponCode, c.orders, c.discount]), [[code, 1, value]]);
    }

    await releaseCouponUsageForOrder(row);
    assert.deepEqual(await used(), [0, 0]);
});

test('orders and carts from before this read the same way', () => {
    assert.deepEqual(offersOnOrder({ couponCode: 'old10', discount: '25.00' }), [{ code: 'OLD10', discount: 25, deliveryDiscount: 0 }]);
    assert.deepEqual(offersOnOrder({ couponCode: 'OLD10', discount: 0 }), [], 'a code that gave nothing');
    assert.deepEqual(requestedCodes({ couponCode: ' old10 ' }), ['OLD10']);
    assert.deepEqual(requestedCodes({ couponCodes: ['A', 'a', ''], couponCode: 'B' }), ['A']);
});
