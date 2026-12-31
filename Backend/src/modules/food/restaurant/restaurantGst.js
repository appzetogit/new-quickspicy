/**
 * The GST percentage a restaurant's customers pay on their food (client's rule,
 * 31 Dec 2026): only a GST registered restaurant, at the percentage the admin
 * set for it. Everyone else is 0, whatever its zone's fee settings say.
 */
export function restaurantGstRate(restaurant) {
    if (restaurant?.gstRegistered !== true) return 0;
    const rate = Number(restaurant.gstRate);
    return Number.isFinite(rate) && rate > 0 && rate <= 100 ? rate : 0;
}
