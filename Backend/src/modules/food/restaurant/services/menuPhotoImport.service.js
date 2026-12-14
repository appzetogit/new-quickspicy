import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { loadThirdPartyCredentials, thirdPartyService } from '../../../../core/config/adminCredentials.js';
import { fromFoodTypeColumn } from '../../shared/foodType.util.js';
import { logger } from '../../../../utils/logger.js';
import { saveMenuRows } from './bulkUpload.service.js';

/**
 * Menu upload by photo (client list #48).
 *
 * Two steps, so nothing reaches the menu unseen:
 *   1. scan: the photos go to Google Gemini, which reads the sections, dishes,
 *      prices, half / full sizes and veg marks; the dishes come back as a draft.
 *   2. save: the draft, as corrected by whoever reviewed it, is written by the
 *      same code as the Excel bulk upload (saveMenuRows), so categories, the
 *      pure-veg rule, price limits and "same name updates the dish" all match.
 *
 * The key is set in admin, 3rd Party, Google Gemini (GEMINI_API_KEY on the
 * server is the fallback). Photos are sent to Google and not stored here.
 */

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
// An alias Google keeps pointed at its current Flash model, so the import does
// not stop working when a dated model is retired. Admin can name another.
const DEFAULT_MODEL = 'gemini-flash-latest';
const FALLBACK_MODELS = ['gemini-2.5-flash'];

export const MAX_MENU_PHOTOS = 6;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
// Gemini takes up to about 20 MB of inline data per request.
const MAX_TOTAL_BYTES = 18 * 1024 * 1024;
const MAX_ITEMS = 300;
const PHOTO_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

const RESPONSE_SCHEMA = {
    type: 'object',
    properties: {
        items: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    section: { type: 'string', description: 'Menu heading the dish is under, e.g. Starters' },
                    name: { type: 'string' },
                    description: { type: 'string' },
                    price: { type: 'number', description: 'Single price in rupees; 0 when the dish has sizes' },
                    foodType: { type: 'string', enum: ['Veg', 'Egg', 'Non-Veg', 'Unknown'] },
                    variants: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: { name: { type: 'string' }, price: { type: 'number' } },
                            required: ['name', 'price'],
                        },
                    },
                },
                required: ['section', 'name'],
            },
        },
        notes: { type: 'string', description: 'Anything unreadable or doubtful, in one or two short sentences' },
    },
    required: ['items'],
};

const PROMPT = `You are reading photos of an Indian restaurant's printed or handwritten menu.
List every dish exactly once, in menu order, as JSON matching the schema.

Rules:
- section: the heading the dish is listed under (Starters, Main Course, Breads...). If there is none, use "Menu".
- name: the dish name as printed. If it is only in Hindi or another non-Latin script, write it in English letters.
- description: only text printed with the dish (ingredients, serving). Otherwise "".
- price: the number in rupees, without the ₹ sign or "Rs". Never guess a price you cannot read: use 0.
- variants: when a dish has several prices (Half / Full, Small / Medium / Large, Regular / Large, quarter / half / full, 6 pcs / 12 pcs, or columns like these), give one variant per price with the column or size as its name, and set price to 0. A dish with one price has no variants.
- foodType: "Veg" for a green square/dot mark or a veg section, "Non-Veg" for a red or brown mark or meat, chicken, mutton, fish, prawn or keema, "Egg" for egg dishes, "Unknown" when the menu does not say and the name does not make it clear.
- Do not list headings, taxes, timings, phone numbers, combos without a price, or notes as dishes. Do not invent dishes.
- If a photo is not a menu, return no items and say so in notes.`;

/** The key and model in use, or null when menu reading is not set up. */
export async function geminiSettings() {
    await loadThirdPartyCredentials().catch(() => {});
    const saved = thirdPartyService('gemini');
    const apiKey = String(saved?.apiKey || process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) return null;
    const model = String(saved?.model || process.env.GEMINI_MODEL || '').trim() || DEFAULT_MODEL;
    return { apiKey, model };
}

const NOT_SET_UP = 'Menu reading is not set up. Add a Google Gemini API key in admin, 3rd Party, Google Gemini, and switch it on.';

const checkPhotos = (files = []) => {
    const photos = (Array.isArray(files) ? files : []).filter((f) => f?.buffer?.length);
    if (!photos.length) throw new ValidationError('Add at least one photo of the menu');
    if (photos.length > MAX_MENU_PHOTOS) throw new ValidationError(`Up to ${MAX_MENU_PHOTOS} menu photos at a time`);
    let total = 0;
    for (const f of photos) {
        const type = String(f.mimetype || '').toLowerCase();
        if (!PHOTO_TYPES.has(type)) throw new ValidationError(`${f.originalname || 'A file'} is not a photo (JPG, PNG, WEBP or HEIC)`);
        if (f.buffer.length > MAX_PHOTO_BYTES) throw new ValidationError(`${f.originalname || 'A photo'} is over 10 MB`);
        total += f.buffer.length;
    }
    if (total > MAX_TOTAL_BYTES) throw new ValidationError('The photos are too large together. Send fewer or smaller photos (18 MB in all).');
    return photos;
};

/** Gemini's reply text, or a ValidationError the reviewer can act on. */
async function callGemini({ apiKey, model }, photos, { withSchema = true } = {}) {
    const body = {
        contents: [{
            role: 'user',
            parts: [
                { text: PROMPT },
                ...photos.map((f) => ({
                    inline_data: {
                        mime_type: String(f.mimetype).toLowerCase() === 'image/jpg' ? 'image/jpeg' : String(f.mimetype).toLowerCase(),
                        data: f.buffer.toString('base64'),
                    },
                })),
            ],
        }],
        generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
            ...(withSchema ? { responseJsonSchema: RESPONSE_SCHEMA } : {}),
        },
    };

    let res;
    try {
        res = await fetch(`${GEMINI_URL}/${encodeURIComponent(model)}:generateContent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(120_000),
        });
    } catch (error) {
        logger.warn(`Gemini menu read failed: ${error?.message || error}`);
        throw new ValidationError('Could not reach Google Gemini to read the menu. Try again in a minute.');
    }

    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
        const message = String(json?.error?.message || '');
        const err = new ValidationError(
            res.status === 429 ? 'Google Gemini is busy or its free limit is used up. Try again in a minute.'
                : res.status === 401 || res.status === 403 || /api key/i.test(message) ? 'Google Gemini refused the API key. Check the key in admin, 3rd Party, Google Gemini.'
                    : `Google Gemini could not read the photos${message ? `: ${message}` : ''}`,
        );
        err.geminiStatus = res.status;
        err.geminiMessage = message;
        throw err;
    }

    const candidate = json?.candidates?.[0];
    const text = (candidate?.content?.parts || []).map((p) => p?.text || '').join('').trim();
    if (!text) {
        const reason = candidate?.finishReason || json?.promptFeedback?.blockReason || 'no answer';
        throw new ValidationError(`Google Gemini returned no menu (${reason}). Try clearer photos.`);
    }
    return text;
}

/** Reads the photos with the configured model, falling back once if it is gone. */
async function readWithGemini(photos) {
    const settings = await geminiSettings();
    if (!settings) throw new ValidationError(NOT_SET_UP);

    const models = [settings.model, ...FALLBACK_MODELS.filter((m) => m !== settings.model)];
    let lastError = null;
    for (const model of models) {
        try {
            return await callGemini({ ...settings, model }, photos);
        } catch (error) {
            lastError = error;
            // An older model that does not know responseJsonSchema: ask again
            // without it; the prompt still asks for the same JSON.
            if (error.geminiStatus === 400 && /responseJsonSchema|response_json_schema|unknown name/i.test(error.geminiMessage || '')) {
                try { return await callGemini({ ...settings, model }, photos, { withSchema: false }); } catch (e) { lastError = e; }
            }
            // Only a missing model moves on to the next one.
            if (error.geminiStatus !== 404) throw lastError;
        }
    }
    throw lastError;
}

const money = (v) => {
    // The first number in "Rs. 1,250/-" or "₹ 280": stripping every non-digit read "Rs. 280" as 0.28.
    const m = String(v ?? '').replace(/,/g, '').match(/\d+(?:\.\d+)?/);
    const n = m ? Number(m[0]) : 0;
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
};
const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const NON_VEG_WORDS = /\b(chicken|mutton|lamb|fish|prawns?|shrimp|crab|keema|kheema|meat|beef|pork|bacon|ham|salami|tandoori murg|murg|gosht|kebab)\b/i;
const EGG_WORDS = /\b(egg|eggs|anda|omelette|omelet|bhurji)\b/i;

/** One dish from Gemini, tidied, with what the reviewer should look at. */
export function normalizeMenuItem(raw = {}, { pureVeg = false } = {}) {
    const name = clean(raw.name, 200);
    if (!name) return null;
    const issues = [];

    let variants = (Array.isArray(raw.variants) ? raw.variants : [])
        .map((v) => ({ name: clean(v?.name, 60), price: money(v?.price) }))
        .filter((v) => v.name && v.price > 0)
        .slice(0, 10);
    let price = money(raw.price);
    if (variants.length === 1) {
        // One size is just the price.
        price = variants[0].price;
        variants = [];
    }
    if (variants.length) price = 0;
    if (!variants.length && !price) issues.push('No price read');

    let foodType = ['Veg', 'Egg', 'Non-Veg'].includes(raw.foodType) ? raw.foodType : null;
    if (!foodType) {
        foodType = NON_VEG_WORDS.test(name) ? 'Non-Veg' : EGG_WORDS.test(name) ? 'Egg' : 'Veg';
        if (!pureVeg) issues.push(`Veg / non-veg not marked on the menu; guessed ${foodType}`);
    }
    if (pureVeg && foodType !== 'Veg') {
        issues.push('Pure veg restaurant: this reads as non-veg or egg');
    }

    return {
        category: clean(raw.section, 100) || 'Menu',
        name,
        description: clean(raw.description, 500),
        price,
        foodType,
        variants,
        issues,
    };
}

/** Parses Gemini's JSON, tolerating a fenced block or text around it. */
export function parseGeminiMenu(text) {
    let s = String(text || '').trim();
    const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) s = fenced[1].trim();
    let data;
    try {
        data = JSON.parse(s);
    } catch {
        const start = s.indexOf('{');
        const end = s.lastIndexOf('}');
        try { data = JSON.parse(s.slice(start, end + 1)); } catch { data = null; }
    }
    if (!data || typeof data !== 'object') throw new ValidationError('Google Gemini did not return a readable menu. Try again or use clearer photos.');
    if (Array.isArray(data)) data = { items: data };
    return { items: Array.isArray(data.items) ? data.items : [], notes: clean(data.notes, 500) };
}

const loadRestaurant = async (restaurantId) => {
    if (!isId(restaurantId)) throw new ValidationError('Choose a restaurant');
    const restaurant = await prisma.foodRestaurant.findUnique({
        where: { id: String(restaurantId) },
        select: { id: true, restaurantName: true, zoneId: true, pureVegRestaurant: true },
    });
    if (!restaurant) throw new ValidationError('Restaurant not found');
    return restaurant;
};

/**
 * Step 1: read the photos into a draft. Nothing is saved.
 *
 * Each dish says whether it would update one already on the menu (same name)
 * and which existing category its section matches, so the review screen can
 * show what saving will do.
 */
export async function scanMenuPhotos(restaurantId, files) {
    const restaurant = await loadRestaurant(restaurantId);
    const photos = checkPhotos(files);
    const pureVeg = restaurant.pureVegRestaurant === true;

    const { items: rawItems, notes } = parseGeminiMenu(await readWithGemini(photos));
    const items = rawItems
        .map((raw) => normalizeMenuItem(raw, { pureVeg }))
        .filter(Boolean)
        .slice(0, MAX_ITEMS);

    // Read twice on two photos, or printed twice: one row each.
    const seen = new Set();
    const unique = items.filter((it) => {
        const key = `${it.category.toLowerCase()}|${it.name.toLowerCase()}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });

    const [existing, categories] = await Promise.all([
        prisma.foodItem.findMany({
            where: { restaurantId: restaurant.id, name: { in: unique.map((it) => it.name) } },
            select: { id: true, name: true },
        }),
        prisma.foodCategory.findMany({
            where: {
                OR: [{ restaurantId: null }, { restaurantId: restaurant.id }],
                name: { in: [...new Set(unique.map((it) => it.category))], mode: 'insensitive' },
            },
            select: { id: true, name: true },
        }),
    ]);
    const existingByName = new Map(existing.map((f) => [f.name, f.id]));
    const categoryByName = new Map(categories.map((c) => [c.name.toLowerCase(), c]));

    return {
        restaurant: { id: restaurant.id, name: restaurant.restaurantName, pureVeg },
        notes,
        items: unique.map((it) => ({
            ...it,
            existingFoodId: existingByName.get(it.name) || null,
            existingCategory: categoryByName.has(it.category.toLowerCase()),
        })),
    };
}

/**
 * Step 2: save the reviewed dishes. An admin's go live; a restaurant's wait
 * for approval like any dish it adds.
 */
export async function saveMenuPhotoItems(restaurantId, items, { approvalStatus = 'pending' } = {}) {
    const restaurant = await loadRestaurant(restaurantId);
    const list = Array.isArray(items) ? items : [];
    if (!list.length) throw new ValidationError('No dishes to save');
    if (list.length > MAX_ITEMS) throw new ValidationError(`Up to ${MAX_ITEMS} dishes at a time`);

    const parsingErrors = [];
    const rows = [];
    list.forEach((raw, index) => {
        const rowNumber = index + 1;
        const name = clean(raw?.name, 200);
        const category = clean(raw?.category, 100);
        if (!name || !category) {
            parsingErrors.push({ row: rowNumber, item: name || 'Unknown dish', error: 'A dish needs a name and a category' });
            return;
        }
        const variants = (Array.isArray(raw?.variants) ? raw.variants : [])
            .map((v) => ({ name: clean(v?.name, 60), price: Number(v?.price) }))
            .filter((v) => v.name);
        rows.push({
            rowNumber,
            data: {
                category,
                name,
                description: clean(raw?.description, 500),
                price: Number(raw?.price) || 0,
                foodType: fromFoodTypeColumn(raw?.foodType),
                isRecommended: raw?.isRecommended === true,
                prepTime: clean(raw?.preparationTime ?? raw?.prepTime, 40),
                imageUrl: '',
                variants,
            },
        });
    });

    const results = await saveMenuRows(restaurant, rows, {
        approvalStatus: approvalStatus === 'approved' ? 'approved' : 'pending',
        parsingErrors,
    });

    if (approvalStatus !== 'approved' && results.success > 0) {
        try {
            const { notifyAdminsSafely } = await import('../../../../core/notifications/firebase.service.js');
            void notifyAdminsSafely({
                title: 'Menu Imported: Approval Needed',
                body: `${restaurant.restaurantName || 'A restaurant'} added ${results.success} dish${results.success === 1 ? '' : 'es'} from menu photos for approval.`,
                data: { type: 'approval_request', subType: 'food', id: restaurant.id },
            }).catch(() => {});
        } catch (error) {
            logger.warn(`Menu import notification failed: ${error?.message || error}`);
        }
    }
    return results;
}
