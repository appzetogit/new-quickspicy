import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';

/**
 * The "how was your experience" survey, answered from all three apps.
 *
 * `userId` is polymorphic — `userModel` names the table it points at — so there
 * is no foreign key and the author has to be looked up per table.
 */

const MODULES = ['user', 'restaurant', 'delivery'];

const MODEL_BY_ROLE = {
    RESTAURANT: 'FoodRestaurant',
    DELIVERY_PARTNER: 'FoodDeliveryPartner',
};

/**
 * The survey stores 1–5; every screen shows it out of 10.
 * `very_bad` and `bad` both land on 1, `above_average` and `good` both on 4 —
 * the form has more labels than the scale has points.
 */
const RATING_BY_EXPERIENCE = {
    very_bad: 1,
    bad: 1,
    below_average: 2,
    average: 3,
    above_average: 4,
    good: 4,
    very_good: 5,
};

export async function createFeedbackExperience({ userId, role }, body = {}) {
    const rating = Number(body.rating);
    const module = String(body.module || '').trim();

    if (!rating || !module) throw new ValidationError('Rating and module are required');
    if (!MODULES.includes(module)) throw new ValidationError('Invalid module');
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        throw new ValidationError('Rating must be a whole number from 1 to 5');
    }

    const userModel = MODEL_BY_ROLE[role] || 'FoodUser';

    return prisma.feedbackExperience.create({
        data: {
            userId,
            userModel,
            module,
            rating,
            comment: String(body.comment || ''),
            // Only a restaurant's own feedback is attributable to a restaurant.
            restaurantId: userModel === 'FoodRestaurant' ? userId : null,
        },
    });
}

/** Resolve the authors across the three tables in three queries, not N. */
const loadAuthors = async (rows) => {
    const idsByModel = { FoodUser: [], FoodRestaurant: [], FoodDeliveryPartner: [] };
    for (const row of rows) idsByModel[row.userModel]?.push(row.userId);

    const [users, restaurants, partners] = await Promise.all([
        idsByModel.FoodUser.length
            ? prisma.foodUser.findMany({
                where: { id: { in: idsByModel.FoodUser } },
                select: { id: true, name: true, phone: true, email: true },
            })
            : [],
        idsByModel.FoodRestaurant.length
            ? prisma.foodRestaurant.findMany({
                where: { id: { in: idsByModel.FoodRestaurant } },
                select: { id: true, restaurantName: true, ownerPhone: true, ownerEmail: true },
            })
            : [],
        idsByModel.FoodDeliveryPartner.length
            ? prisma.foodDeliveryPartner.findMany({
                where: { id: { in: idsByModel.FoodDeliveryPartner } },
                select: { id: true, name: true, phone: true, email: true },
            })
            : [],
    ]);

    const byId = new Map();
    for (const u of users) byId.set(u.id, { name: u.name, phone: u.phone, email: u.email });
    for (const p of partners) byId.set(p.id, { name: p.name, phone: p.phone, email: p.email });
    for (const r of restaurants) {
        byId.set(r.id, { name: r.restaurantName, phone: r.ownerPhone, email: r.ownerEmail });
    }
    return byId;
};

export async function getFeedbackExperiences(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 10, 1), 1000); // the report page loads its whole range at once
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const where = {};
    if (MODULES.includes(String(query.module || '').trim())) where.module = String(query.module).trim();

    if (query.startDate || query.endDate) {
        where.createdAt = {};
        if (query.startDate) where.createdAt.gte = new Date(query.startDate);
        if (query.endDate) {
            const end = new Date(query.endDate);
            end.setHours(23, 59, 59, 999);
            where.createdAt.lte = end;
        }
    }

    // The filter panel sends the doubled value it displays.
    if (query.rating) where.rating = Math.ceil(parseInt(query.rating, 10) / 2) || 1;
    if (RATING_BY_EXPERIENCE[query.experience]) where.rating = RATING_BY_EXPERIENCE[query.experience];

    // Customers rate their orders (restaurant + rider), not the survey, so those
    // ratings are listed here too as customer ("user") feedback.
    const withOrders = !where.module || where.module === 'user';
    const orderWhere = {
        AND: [
            { OR: [{ restaurantRating: { not: null } }, { partnerRating: { not: null } }] },
            ...(where.createdAt ? [{ createdAt: where.createdAt }] : []),
            ...(where.rating ? [{ OR: [{ restaurantRating: where.rating }, { partnerRating: where.rating }] }] : []),
        ],
    };

    // Two date-sorted sources: take the first skip+limit of each, merge, slice.
    const [rows, total, stats, orders, orderTotal, orderStats] = await Promise.all([
        prisma.feedbackExperience.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: skip + limit,
            include: { restaurant: { select: { id: true, restaurantName: true } } },
        }),
        prisma.feedbackExperience.count({ where }),
        prisma.feedbackExperience.aggregate({
            where,
            _avg: { rating: true },
            _min: { rating: true },
            _max: { rating: true },
            _count: { rating: true },
        }),
        withOrders
            ? prisma.foodOrder.findMany({
                where: orderWhere,
                orderBy: { createdAt: 'desc' },
                take: skip + limit,
                select: {
                    id: true, orderId: true, order_id: true, createdAt: true,
                    restaurantRating: true, restaurantRatingComment: true,
                    partnerRating: true, partnerRatingComment: true,
                    user: { select: { name: true, phone: true, email: true } },
                    restaurant: { select: { id: true, restaurantName: true } },
                },
            })
            : [],
        withOrders ? prisma.foodOrder.count({ where: orderWhere }) : 0,
        withOrders
            ? prisma.foodOrder.aggregate({
                where: orderWhere,
                _avg: { restaurantRating: true, partnerRating: true },
                _min: { restaurantRating: true, partnerRating: true },
                _max: { restaurantRating: true, partnerRating: true },
                _count: { restaurantRating: true, partnerRating: true },
            })
            : null,
    ]);

    const authors = await loadAuthors(rows);

    const surveyRows = rows.map((row) => {
        const author = authors.get(row.userId) || {};
        return {
            ...row,
            _id: row.id,
            source: 'survey',
            userName: author.name || 'N/A',
            userPhone: author.phone || 'N/A',
            userEmail: author.email || 'N/A',
        };
    });

    const orderRows = orders.map((o) => ({
        id: o.id,
        _id: o.id,
        source: 'order',
        module: 'user',
        orderId: o.orderId || o.order_id,
        rating: o.restaurantRating ?? o.partnerRating,
        restaurantRating: o.restaurantRating,
        restaurantRatingComment: o.restaurantRatingComment,
        deliveryRating: o.partnerRating,
        deliveryRatingComment: o.partnerRatingComment,
        comment: [o.restaurantRatingComment, o.partnerRatingComment].filter(Boolean).join(' | '),
        restaurantId: o.restaurant?.id || null,
        restaurant: o.restaurant,
        userName: o.user?.name || 'N/A',
        userPhone: o.user?.phone || 'N/A',
        userEmail: o.user?.email || 'N/A',
        createdAt: o.createdAt,
    }));

    const feedbacks = [...surveyRows, ...orderRows]
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .slice(skip, skip + limit);

    // Every rating value (survey, restaurant, rider) weighs the same in the stats.
    const parts = [[stats._avg.rating, stats._min.rating, stats._max.rating, stats._count.rating]];
    if (orderStats) {
        for (const k of ['restaurantRating', 'partnerRating']) {
            parts.push([orderStats._avg[k], orderStats._min[k], orderStats._max[k], orderStats._count[k]]);
        }
    }
    const used = parts.filter(([, , , n]) => n > 0);
    const n = used.reduce((s, [, , , c]) => s + c, 0);
    const avg = n ? used.reduce((s, [a, , , c]) => s + a * c, 0) / n : null;
    const min = used.length ? Math.min(...used.map(([, m]) => m)) : null;
    const max = used.length ? Math.max(...used.map(([, , m]) => m)) : null;

    // Everything the panel shows is out of 10.
    const outOfTen = (value) => (value == null ? 0 : value * 2);
    const all = total + orderTotal;

    return {
        feedbacks,
        pagination: { total: all, page, limit, pages: Math.ceil(all / limit) || 1 },
        statistics: {
            totalFeedback: all,
            averageRating: outOfTen(avg),
            minRating: outOfTen(min),
            maxRating: outOfTen(max),
        },
    };
}

export async function deleteFeedbackExperience(id) {
    if (!isId(id)) return false;
    const { count } = await prisma.feedbackExperience.deleteMany({ where: { id: String(id) } });
    return count > 0;
}
