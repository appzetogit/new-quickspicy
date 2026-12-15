import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { __setThirdPartyForTests } from '../../../../core/config/adminCredentials.js';
import {
    scanMenuPhotos,
    saveMenuPhotoItems,
    normalizeMenuItem,
    parseGeminiMenu,
} from './menuPhotoImport.service.js';

/**
 * Menu upload by photo (client list #48). Google Gemini is replaced by a fake
 * fetch: what is tested is what we send it, how its answer is tidied, and
 * that saving goes through the same rules as the Excel upload.
 */
const created = { restaurants: [] };
let restaurantId = null;
let vegRestaurantId = null;
const realFetch = globalThis.fetch;
let calls = [];

const photo = (name = 'menu.jpg', type = 'image/jpeg') => ({
    originalname: name, mimetype: type, buffer: Buffer.from(`fake-${name}`),
});

/** Answers the next Gemini calls with these { status, body } in turn. */
const fakeGemini = (...answers) => {
    calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init, body: JSON.parse(init.body) });
        const next = answers.length > 1 ? answers.shift() : answers[0];
        return new Response(JSON.stringify(next.body), { status: next.status || 200 });
    };
};
const geminiReply = (menu) => ({
    body: { candidates: [{ content: { parts: [{ text: JSON.stringify(menu) }] }, finishReason: 'STOP' }] },
});

const makeRestaurant = async (over = {}) => {
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `Photo Menu ${uniqueTag('R')}`,
            ownerName: 'Owner',
            ownerPhone: uniquePhone('9'),
            status: 'approved',
            ...over,
        },
    });
    created.restaurants.push(r.id);
    return r.id;
};

test.before(async () => {
    restaurantId = await makeRestaurant();
    vegRestaurantId = await makeRestaurant({ pureVegRestaurant: true });
});

test.after(async () => {
    globalThis.fetch = realFetch;
    __setThirdPartyForTests({});
    const foods = await prisma.foodItem.findMany({ where: { restaurantId: { in: created.restaurants } }, select: { id: true } });
    await prisma.foodItemVariant.deleteMany({ where: { foodItemId: { in: foods.map((f) => f.id) } } });
    await prisma.foodItem.deleteMany({ where: { restaurantId: { in: created.restaurants } } });
    await prisma.foodCategory.deleteMany({ where: { restaurantId: { in: created.restaurants } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.$disconnect();
});

test('without a Gemini key the scan says how to set it up, and calls nobody', async () => {
    __setThirdPartyForTests({ gemini: { enabled: false, apiKey: 'switched-off' } });
    const saved = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    fakeGemini(geminiReply({ items: [] }));
    try {
        await assert.rejects(() => scanMenuPhotos(restaurantId, [photo()]), /3rd Party, Google Gemini/);
        assert.equal(calls.length, 0);
    } finally {
        if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
    }
});

test('photos are checked before anything is sent', async () => {
    __setThirdPartyForTests({ gemini: { enabled: true, apiKey: 'test-key' } });
    fakeGemini(geminiReply({ items: [] }));
    await assert.rejects(() => scanMenuPhotos(restaurantId, []), /at least one photo/);
    await assert.rejects(() => scanMenuPhotos(restaurantId, [photo('menu.pdf', 'application/pdf')]), /not a photo/);
    await assert.rejects(() => scanMenuPhotos(restaurantId, Array.from({ length: 7 }, (_, i) => photo(`m${i}.jpg`))), /Up to 6/);
    await assert.rejects(() => scanMenuPhotos('not-an-id', [photo()]), /Choose a restaurant/);
    assert.equal(calls.length, 0);
});

test('the photos are read into a reviewable draft', async () => {
    __setThirdPartyForTests({ gemini: { enabled: true, apiKey: 'test-key', model: 'gemini-test' } });
    const existingName = `Paneer Tikka ${uniqueTag('E')}`;
    await prisma.foodItem.create({ data: { restaurantId, name: existingName, price: 100, approvalStatus: 'approved' } });

    fakeGemini(geminiReply({
        items: [
            { section: 'Starters', name: existingName, price: 240, foodType: 'Veg' },
            { section: 'Starters', name: 'Chicken 65', price: 'Rs. 280/-', foodType: 'Unknown' },
            { section: 'Biryani', name: 'Veg Biryani', price: 0, variants: [{ name: 'Half', price: 150 }, { name: 'Full', price: 260 }], foodType: 'Veg' },
            { section: 'Breads', name: 'Butter Naan', variants: [{ name: 'Regular', price: 45 }] },
            { section: 'Breads', name: 'Butter Naan', price: 45 },
            { section: 'Drinks', name: 'Masala Chaas', price: 0 },
            { section: 'Drinks', name: '   ' },
        ],
        notes: 'Bottom of page 2 is blurred.',
    }));

    const draft = await scanMenuPhotos(restaurantId, [photo('p1.jpg'), photo('p2.png', 'image/png')]);

    // What went to Google: the key in a header, both photos inline, JSON asked for.
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /models\/gemini-test:generateContent$/);
    assert.equal(calls[0].init.headers['x-goog-api-key'], 'test-key');
    const parts = calls[0].body.contents[0].parts;
    assert.equal(parts.filter((p) => p.inline_data).length, 2);
    assert.equal(parts[2].inline_data.mime_type, 'image/png');
    assert.equal(calls[0].body.generationConfig.responseMimeType, 'application/json');

    assert.equal(draft.notes, 'Bottom of page 2 is blurred.');
    assert.equal(draft.items.length, 5, 'blank and repeated dishes are dropped');
    const byName = Object.fromEntries(draft.items.map((it) => [it.name, it]));

    assert.ok(byName[existingName].existingFoodId, 'a dish already on the menu is flagged');
    assert.equal(byName['Chicken 65'].price, 280);
    assert.equal(byName['Chicken 65'].foodType, 'Non-Veg', 'guessed from the name');
    assert.ok(byName['Chicken 65'].issues.some((i) => /guessed/.test(i)));
    assert.deepEqual(byName['Veg Biryani'].variants, [{ name: 'Half', price: 150 }, { name: 'Full', price: 260 }]);
    assert.equal(byName['Veg Biryani'].price, 0);
    assert.equal(byName['Butter Naan'].price, 45, 'one size is just the price');
    assert.deepEqual(byName['Butter Naan'].variants, []);
    assert.ok(byName['Masala Chaas'].issues.includes('No price read'));
});

test('a model Google has retired falls back to the current one', async () => {
    __setThirdPartyForTests({ gemini: { enabled: true, apiKey: 'test-key', model: 'gemini-old' } });
    fakeGemini(
        { status: 404, body: { error: { message: 'models/gemini-old is not found' } } },
        geminiReply({ items: [{ section: 'Menu', name: 'Tea', price: 20, foodType: 'Veg' }] }),
    );
    const draft = await scanMenuPhotos(restaurantId, [photo()]);
    assert.equal(calls.length, 2);
    assert.match(calls[1].url, /gemini-flash-latest/);
    assert.equal(draft.items[0].name, 'Tea');
});

test('a refused key or a busy Gemini reads as something an admin can act on', async () => {
    __setThirdPartyForTests({ gemini: { enabled: true, apiKey: 'bad-key' } });
    fakeGemini({ status: 400, body: { error: { message: 'API key not valid. Please pass a valid API key.' } } });
    await assert.rejects(() => scanMenuPhotos(restaurantId, [photo()]), /refused the API key/);
    fakeGemini({ status: 429, body: { error: { message: 'Resource exhausted' } } });
    await assert.rejects(() => scanMenuPhotos(restaurantId, [photo()]), /Try again in a minute/);
});

test('a pure veg restaurant sees non-veg dishes flagged', async () => {
    __setThirdPartyForTests({ gemini: { enabled: true, apiKey: 'test-key' } });
    fakeGemini(geminiReply({ items: [{ section: 'Menu', name: 'Egg Curry', price: 120, foodType: 'Egg' }] }));
    const draft = await scanMenuPhotos(vegRestaurantId, [photo()]);
    assert.equal(draft.restaurant.pureVeg, true);
    assert.ok(draft.items[0].issues.some((i) => /Pure veg/.test(i)));
});

test('an admin save puts the reviewed dishes live, sizes and sections included', async () => {
    const section = `Photo Mains ${uniqueTag('C')}`;
    const results = await saveMenuPhotoItems(restaurantId, [
        { category: section, name: 'Dal Makhani', price: 220, foodType: 'Veg', description: 'Slow cooked' },
        { category: section, name: 'Veg Pulao', price: 0, foodType: 'Veg', variants: [{ name: 'Half', price: 120 }, { name: 'Full', price: 200 }] },
        { category: section, name: 'No Price', price: 0, foodType: 'Veg' },
        { category: '', name: 'No Section', price: 50 },
    ], { approvalStatus: 'approved' });

    assert.equal(results.success, 2);
    assert.equal(results.failed, 2);
    assert.ok(results.details.some((d) => d.item === 'No Section'));

    const dal = await prisma.foodItem.findFirst({ where: { restaurantId, name: 'Dal Makhani' } });
    assert.equal(dal.approvalStatus, 'approved');
    assert.equal(dal.categoryName, section);
    assert.equal(Number(dal.price), 220);
    const pulao = await prisma.foodItem.findFirst({ where: { restaurantId, name: 'Veg Pulao' }, include: { variants: true } });
    assert.equal(pulao.variants.length, 2);
    assert.equal(Number(pulao.price), 120, 'shown at its cheapest size');

    // Importing the same menu again updates, it does not double the dish.
    await saveMenuPhotoItems(restaurantId, [{ category: section, name: 'Dal Makhani', price: 230, foodType: 'Veg' }], { approvalStatus: 'approved' });
    const dals = await prisma.foodItem.findMany({ where: { restaurantId, name: 'Dal Makhani' } });
    assert.equal(dals.length, 1);
    assert.equal(Number(dals[0].price), 230);
});

test('a restaurant save waits for approval, and pure veg still refuses non-veg', async () => {
    const results = await saveMenuPhotoItems(vegRestaurantId, [
        { category: 'Snacks', name: 'Veg Sandwich', price: 90, foodType: 'Veg' },
        { category: 'Snacks', name: 'Chicken Sandwich', price: 140, foodType: 'Non-Veg' },
    ]);
    assert.equal(results.success, 1);
    assert.ok(results.details.some((d) => d.item === 'Chicken Sandwich' && /pure veg/i.test(d.error)));
    const sandwich = await prisma.foodItem.findFirst({ where: { restaurantId: vegRestaurantId, name: 'Veg Sandwich' } });
    assert.equal(sandwich.approvalStatus, 'pending');

    await assert.rejects(() => saveMenuPhotoItems(restaurantId, []), /No dishes/);
});

test('Gemini answers wrapped in a code block or as a bare list still parse', () => {
    assert.equal(parseGeminiMenu('```json\n{"items":[{"name":"Tea"}]}\n```').items.length, 1);
    assert.equal(parseGeminiMenu('[{"name":"Tea"},{"name":"Coffee"}]').items.length, 2);
    assert.throws(() => parseGeminiMenu('sorry, I cannot read this'), /readable menu/);
    assert.equal(normalizeMenuItem({ name: '' }), null);
});
