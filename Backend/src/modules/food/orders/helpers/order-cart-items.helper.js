import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import {
  loadLiveRules,
  rulesForFoods,
  addonRuleForRestaurant,
  loadCommissionRates,
  commissionOn,
  customerPrice,
  toAppPrice,
} from '../../pricing/priceRules.service.js';
import { toFoodTypeColumn } from '../../shared/foodType.util.js';

const uniqueIds = (ids = []) =>
  [...new Set(ids.map((id) => String(id || '').trim()).filter(isId))];

function resolveFoodItemPrice(foodDoc, rawItem) {
  const variantId = String(rawItem?.variantId || '').trim();
  // `variants` is a relation; each row carries its own id. `_id` is still
  // accepted because the prisma client extension adds it to every result and
  // shipped clients echo it back.
  const variants = Array.isArray(foodDoc?.variants) ? foodDoc.variants : [];

  if (variantId) {
    const variant = variants.find(
      (entry) => String(entry?.id ?? entry?._id ?? '') === variantId,
    );
    if (!variant) {
      throw new ValidationError(`${foodDoc.name} is no longer available in the selected size`);
    }
    const price = Number(variant.price) || 0;
    const otherPrice = Number(variant.otherPrice) || 0;
    return {
      price,
      otherPrice: otherPrice > price ? otherPrice : 0,
      variantId,
      variantName: String(variant.name || rawItem?.variantName || '').trim(),
      variantPrice: price,
    };
  }

  if (variants.length > 0) {
    throw new ValidationError(`Please select a size for ${foodDoc.name}`);
  }

  const price = Number(foodDoc.price) || 0;
  const otherPrice = Number(foodDoc.otherPrice) || 0;
  return {
    price,
    otherPrice: otherPrice > price ? otherPrice : 0,
    variantId: '',
    variantName: '',
    variantPrice: price,
  };
}

/** A priced cart line as an order item row. */
export const orderItemRow = (item) => ({
  itemId: String(item.itemId),
  name: item.name,
  variantId: item.variantId || '',
  variantName: item.variantName || '',
  variantPrice: Number(item.variantPrice) || 0,
  price: Number(item.price) || 0,
  otherPrice: Number(item.otherPrice) || 0,
  basePrice: item.basePrice === undefined ? null : Number(item.basePrice) || 0,
  baseVariantPrice: item.baseVariantPrice === undefined ? null : Number(item.baseVariantPrice) || 0,
  markupPercent: Number(item.markupPercent) || 0,
  priceRuleId: item.priceRuleId || null,
  quantity: Number(item.quantity) || 1,
  isVeg: Boolean(item.isVeg),
  foodType: item.foodType || (item.isVeg ? 'Veg' : 'NonVeg'),
  image: item.image || '',
  notes: item.notes || '',
  addons: item.addons || [],
});

export async function resolveOrderCartItems(restaurantId, rawItems = []) {
  const items = Array.isArray(rawItems) ? rawItems : [];
  if (!items.length) throw new ValidationError('At least one item required');

  const rId = String(restaurantId);
  const itemIds = uniqueIds(items.map((item) => item.itemId || item.id));

  const [foodDocs, addonDocs, restaurantAddons] = await Promise.all([
    itemIds.length
      ? prisma.foodItem.findMany({
          where: { restaurantId: rId, id: { in: itemIds }, approvalStatus: 'approved' },
          // The variant the customer chose is priced from these rows.
          include: { variants: { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] } },
        })
      : [],
    itemIds.length
      ? prisma.foodAddon.findMany({
          where: {
            restaurantId: rId,
            id: { in: itemIds },
            isDeleted: false,
            approvalStatus: 'approved',
            isAvailable: true,
          },
          select: { id: true, published: true },
        })
      : [],
    // Add-ons attached to a line, rather than sent as their own line item.
    //
    // Looked up across the whole restaurant, not just the ids in the cart, since
    // an attached add-on's id never appears in items[].itemId.
    prisma.foodAddon.findMany({
      where: { restaurantId: rId, isDeleted: false, approvalStatus: 'approved' },
      // Priced per variant where the restaurant set one: extra cheese can cost
      // more on a large pizza than a small one.
      include: { variantPrices: { select: { variantId: true, price: true } } },
    }),
  ]);

  const foodById = new Map(foodDocs.map((doc) => [doc.id, doc]));

  // Admin price rules and the commission turn the restaurant's price into the
  // customer's. The restaurant's price is kept on every line as `basePrice`, so
  // payouts are worked out on what the restaurant actually charged, and the
  // commission in one unit as `commissionOnTop`.
  const liveRules = await loadLiveRules();
  const ruleByFood = await rulesForFoods(foodDocs, { rules: liveRules });
  const addonRule = await addonRuleForRestaurant(rId, { rules: liveRules });
  const rates = await loadCommissionRates([rId]);
  const addonRate = rates.forAddons(rId);
  const appAddonPrice = (base) => customerPrice(base, addonRule, addonRate);
  // `published` is Json, so the "has been published" check is a plain JS filter
  // rather than a null comparison Prisma spells three different ways.
  const addonById = new Map(
    addonDocs.filter((doc) => doc.published).map((doc) => [doc.id, doc]),
  );

  const attachableById = new Map();
  // Several dishes can each have their own "Extra cheese" at its own price.
  const attachableByName = new Map();
  for (const doc of restaurantAddons) {
    const published = doc?.published;
    if (!published?.name) continue;
    const entry = {
      addonId: doc.id,
      isAvailable: doc.isAvailable !== false,
      foodIds: (doc.foodIds || []).map(String),
      name: String(published.name).trim(),
      price: Number(published.price) || 0,
      priceByVariant: new Map(
        (doc.variantPrices || []).map((v) => [String(v.variantId), Number(v.price) || 0]),
      ),
    };
    attachableById.set(entry.addonId, entry);
    const nameKey = entry.name.toLowerCase();
    attachableByName.set(nameKey, [...(attachableByName.get(nameKey) || []), entry]);
  }

  /**
   * Resolves whatever the client attached to a line into priced add-ons.
   *
   * Accepts ids or names, and objects or bare strings, because the shipped
   * apps send names while a corrected client sends ids — matching both means
   * live orders are billed correctly today without waiting on an app release.
   * Anything unrecognised is ignored rather than guessed at: charging for an
   * add-on we cannot identify is worse than omitting it. One we do know but
   * that is switched off, or is not for this dish, is refused by name: billing
   * it sells what the kitchen does not have, and dropping it silently changes
   * the order the customer confirmed.
   */
  const resolveAttachedAddons = (raw, foodDoc, variantId = '') => {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out = [];
    for (const entry of raw) {
      const key = String(
        (entry && typeof entry === 'object' ? entry.addonId ?? entry.id ?? entry.name : entry) ?? '',
      ).trim();
      if (!key) continue;
      const fits = (a) => a.foodIds.length === 0 || a.foodIds.includes(String(foodDoc.id));
      const named = (attachableByName.get(key.toLowerCase()) || []).filter(fits);
      const match = attachableById.get(key) || named.find((a) => a.isAvailable) || named[0];
      if (!match) continue;
      if (!match.isAvailable || !fits(match)) {
        throw new ValidationError(
          `"${match.name}" is not available with ${foodDoc.name} right now. Please remove it and add the dish again.`,
        );
      }
      // The price is decided here, never taken from the client: the variant's
      // own price when the restaurant set one, else the add-on's price.
      const { priceByVariant, isAvailable: _on, foodIds: _for, ...addon } = match;
      const forVariant = variantId ? priceByVariant?.get(String(variantId)) : undefined;
      const basePrice = forVariant === undefined ? addon.price : forVariant;
      out.push({ ...addon, price: appAddonPrice(basePrice), basePrice });
    }
    return out;
  };

  const resolved = [];

  for (const rawItem of items) {
    const itemId = String(rawItem?.itemId || rawItem?.id || '').trim();
    const quantity = Math.max(1, Number(rawItem?.quantity) || 1);

    if (!isId(itemId)) {
      throw new ValidationError('One or more cart items are invalid');
    }

    const foodDoc = foodById.get(itemId);
    if (foodDoc) {
      if (foodDoc.isAvailable === false) {
        throw new ValidationError(`${foodDoc.name} is currently unavailable`);
      }

      const base = resolveFoodItemPrice(foodDoc, rawItem);
      const rule = ruleByFood.get(itemId) || null;
      const rate = rates.forDish(rId, itemId);
      const appPrice = customerPrice(base.price, rule, rate);
      const appOther = base.otherPrice > 0 ? customerPrice(base.otherPrice, rule, rate) : 0;
      const pricing = {
        ...base,
        price: appPrice,
        otherPrice: appOther > appPrice ? appOther : 0,
        variantPrice: appPrice,
      };
      const addons = resolveAttachedAddons(rawItem?.addons, foodDoc, pricing.variantId);
      const addonsTotal = addons.reduce((sum, a) => sum + a.price, 0);
      const addonsBaseTotal = addons.reduce((sum, a) => sum + a.basePrice, 0);

      resolved.push({
        itemId,
        name: String(foodDoc.name || rawItem?.name || 'Item').trim(),
        ...pricing,
        // The unit price the customer pays, add-ons included, so subtotal and
        // every total derived from it match what the app displayed.
        price: pricing.price + addonsTotal,
        // The same unit at the restaurant's own prices.
        basePrice: base.price + addonsBaseTotal,
        baseVariantPrice: base.price,
        commissionOnTop:
          commissionOn(base.price, rate) + addons.reduce((sum, a) => sum + commissionOn(a.basePrice, addonRate), 0),
        markupPercent: rule ? Number(rule.percent) || 0 : 0,
        priceRuleId: rule ? String(rule.id) : null,
        addons,
        quantity,
        isVeg: String(foodDoc.foodType || '').toLowerCase() === 'veg',
        // Veg / Egg / NonVeg (Prisma enum member) — isVeg alone shows Egg as non-veg.
        foodType: toFoodTypeColumn(foodDoc.foodType),
        // For coupons that cover only some categories.
        categoryName: String(foodDoc.categoryName || ''),
        image: String(foodDoc.image || rawItem?.image || ''),
        notes: String(rawItem?.notes || ''),
      });
      continue;
    }

    const addonDoc = addonById.get(itemId);
    if (addonDoc?.published) {
      const published = addonDoc.published;
      const basePrice = Number(published.price) || 0;
      const price = appAddonPrice(basePrice);
      const ruled = Boolean(addonRule) && toAppPrice(basePrice, addonRule) !== basePrice;
      resolved.push({
        itemId,
        name: String(published.name || rawItem?.name || 'Add-on').trim(),
        price,
        basePrice,
        baseVariantPrice: basePrice,
        commissionOnTop: commissionOn(basePrice, addonRate),
        markupPercent: ruled ? Number(addonRule.percent) || 0 : 0,
        priceRuleId: ruled ? String(addonRule.id) : null,
        otherPrice: 0,
        variantId: '',
        variantName: '',
        variantPrice: price,
        quantity,
        isVeg: published.foodType !== 'non-veg',
        foodType: published.foodType !== 'non-veg' ? 'Veg' : 'NonVeg',
        isAddon: true,
        image: String(published.image || rawItem?.image || ''),
        notes: String(rawItem?.notes || ''),
      });
      continue;
    }

    throw new ValidationError(
      `${String(rawItem?.name || 'An item')} is no longer available from this restaurant`,
    );
  }

  return resolved;
}
