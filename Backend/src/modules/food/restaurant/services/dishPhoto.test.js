import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { __setThirdPartyForTests } from '../../../../core/config/adminCredentials.js';
import { __setPhotoDownloadForTests, downloadImage, findDishPhotos, isPublicAddress, searchName } from './dishPhoto.service.js';
import { saveMenuPhotoItems, scanMenuPhotos } from './menuPhotoImport.service.js';

/**
 * Dish photos and add-ons of the menu upload by photo. Pexels, Serper and
 * Gemini are a fake fetch; the image download is replaced too.
 */
const realFetch = globalThis.fetch;
const created = [];
let restaurantId;
let vegRestaurantId;
let big;
let tiny;
let calls;

const makeRestaurant = async (over = {}) => {
    const r = await prisma.foodRestaurant.create({
        data: { restaurantName: `Dish Photo ${uniqueTag('R')}`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved', ...over },
    });
    created.push(r.id);
    return r.id;
};
const KEYS = { gemini: { enabled: true, apiKey: 'g' }, pexels: { enabled: true, apiKey: 'p' }, serper: { enabled: true, apiKey: 's' } };
const good = (number, score = 8) => ({ number, matchesDish: true, hasText: false, blurry: false, isPhoto: true, score });
const pexelsPhoto = (id) => ({ url: `https://www.pexels.com/photo/${id}/`, photographer: 'Asha', width: 3000, height: 2000, src: { large2x: `https://images.pexels.com/${id}.jpg` } });
const googlePhoto = (id, host = 'blog.example.com') => ({ link: `https://${host}/${id}`, imageUrl: `https://${host}/${id}.jpg`, imageWidth: 1200, imageHeight: 800, source: 'Food blog' });

/** pexels / google: lists, or a status number to fail with. verdicts: Gemini's answer, or a function of the request. */
const fake = ({ pexels = [], google = [], verdicts = [] }) => {
    calls = [];
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
    globalThis.fetch = async (url, init) => {
        const u = String(url);
        calls.push({ url: u, init });
        if (u.includes('api.pexels.com')) return typeof pexels === 'number' ? json({}, pexels) : json({ photos: pexels });
        if (u.includes('serper.dev')) return typeof google === 'number' ? json({}, google) : json({ images: google });
        const body = JSON.parse(init.body);
        const photos = typeof verdicts === 'function' ? verdicts(body) : verdicts;
        return json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ photos }) }] } }] });
    };
};
const to = (part) => calls.filter((c) => c.url.includes(part));

test.before(async () => {
    restaurantId = await makeRestaurant();
    vegRestaurantId = await makeRestaurant({ pureVegRestaurant: true });
    const image = (width, height) => sharp({ create: { width, height, channels: 3, background: '#a52' } }).jpeg().toBuffer();
    big = await image(1200, 800);
    tiny = await image(200, 150);
});
test.beforeEach(() => {
    __setThirdPartyForTests(KEYS);
    __setPhotoDownloadForTests(async () => big);
});
test.after(async () => {
    globalThis.fetch = realFetch;
    __setThirdPartyForTests({});
    __setPhotoDownloadForTests(null);
    const where = { restaurantId: { in: created } };
    await prisma.foodAddon.deleteMany({ where });
    await prisma.foodItemVariant.deleteMany({ where: { foodItem: where } });
    await prisma.foodItem.deleteMany({ where });
    await prisma.foodCategory.deleteMany({ where });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
});

test('a Pexels photo that passes is stored and used; Google is not asked', async () => {
    fake({ pexels: [pexelsPhoto(1), pexelsPhoto(2)], verdicts: [good(1, 6), good(2, 9)] });
    const { photos } = await findDishPhotos(restaurantId, [{ key: 'k1', name: 'Paneer Tikka (6 pcs)', foodType: 'Veg' }]);
    assert.equal(photos[0].key, 'k1');
    assert.equal(photos[0].photo.pageUrl, 'https://www.pexels.com/photo/2/', 'the better one');
    assert.equal(photos[0].photo.credit, 'Asha');
    assert.equal(photos[0].photo.needsLicenceCheck, false);
    assert.match(photos[0].photo.url, /\/uploads\//, 'our own copy, not a link to theirs');
    assert.equal(to('serper.dev').length, 0);
    assert.match(to('pexels.com')[0].url, /query=Paneer\+Tikka\+food/, 'the size is left out of the search');
});

test('text, blur, the wrong dish, drawings and low scores are all turned down', async () => {
    const bad = [{ hasText: true }, { blurry: true }, { matchesDish: false }, { isPhoto: false }].map((b, i) => ({ ...good(i + 1, 10), ...b }));
    fake({ pexels: [1, 2, 3, 4].map(pexelsPhoto), verdicts: bad });
    let { photos } = await findDishPhotos(restaurantId, [{ name: 'Dal Tadka' }]);
    assert.equal(photos[0].photo, null);
    assert.equal(photos[0].reason, 'No suitable photo found');
    assert.ok(!photos[0].failed);

    // Nothing usable in the answer: a photo is never waved through.
    for (const verdicts of [[good(9)], [{ number: 1 }], [good(1, 3)], 'nonsense', []]) {
        fake({ pexels: [pexelsPhoto(1)], verdicts });
        ({ photos } = await findDishPhotos(restaurantId, [{ name: 'Dal Tadka' }]));
        assert.equal(photos[0].photo, null, JSON.stringify(verdicts));
    }
});

test('Google is the fallback: Creative Commons asked for, and the admin must check the licence', async () => {
    fake({ pexels: 429, google: [googlePhoto('a')], verdicts: [good(1)] });
    const { photos } = await findDishPhotos(restaurantId, [{ name: 'Misal Pav' }]);
    const sent = to('serper.dev')[0];
    assert.equal(JSON.parse(sent.init.body).tbs, 'il:cl');
    assert.equal(sent.init.headers['X-API-KEY'], 's');
    assert.equal(photos[0].photo.source, 'google');
    assert.equal(photos[0].photo.needsLicenceCheck, true);
});

test('stock sites, delivery apps, plain http and small pictures are never downloaded or used', async () => {
    const asked = [];
    __setPhotoDownloadForTests(async (url) => { asked.push(url); return tiny; });
    fake({
        google: [
            googlePhoto('a', 'www.shutterstock.com'), googlePhoto('b', 'stock.adobe.com'), googlePhoto('c', 'b.zmtcdn.com'),
            { ...googlePhoto('d'), imageUrl: 'http://blog.example.com/d.jpg' }, { ...googlePhoto('e'), imageWidth: 90 }, googlePhoto('f'),
        ],
        verdicts: [good(1)],
    });
    const { photos } = await findDishPhotos(restaurantId, [{ name: 'Vada Pav' }]);
    assert.deepEqual(asked, ['https://blog.example.com/f.jpg']);
    assert.equal(photos[0].photo, null, 'it said 1200 wide but is 200');
    assert.equal(to('googleapis.com').length, 0, 'nothing to check, so Gemini is not paid to look');
});

test('two dishes never share a photo, and one turned down does not come back', async () => {
    fake({ pexels: [pexelsPhoto(1)], verdicts: [good(1)] });
    const two = await findDishPhotos(restaurantId, [{ name: 'Idli' }, { name: 'Dosa' }]);
    assert.equal(two.photos.filter((p) => p.photo).length, 1);
    const again = await findDishPhotos(restaurantId, [{ name: 'Idli' }], { exclude: ['https://www.pexels.com/photo/1/'] });
    assert.equal(again.photos[0].photo, null);
});

test('set-up problems are told apart from "no photo"', async () => {
    __setThirdPartyForTests({ gemini: KEYS.gemini });
    const env = [process.env.PEXELS_API_KEY, process.env.SERPER_API_KEY];
    delete process.env.PEXELS_API_KEY;
    delete process.env.SERPER_API_KEY;
    await assert.rejects(() => findDishPhotos(restaurantId, [{ name: 'Idli' }]), /not set up/);
    [process.env.PEXELS_API_KEY, process.env.SERPER_API_KEY] = env.map((v) => v ?? '');

    __setThirdPartyForTests(KEYS);
    fake({ pexels: 401, google: 403 });
    const { photos } = await findDishPhotos(restaurantId, [{ name: 'Idli' }]);
    assert.equal(photos[0].failed, true);
    assert.match(photos[0].reason, /Pexels refused the API key; Serper refused the API key/);
    await assert.rejects(() => findDishPhotos(restaurantId, Array(5).fill({ name: 'x' })), /Up to 4/);
    await assert.rejects(() => findDishPhotos(restaurantId, []), /No dishes/);
});

test('this server cannot be pointed at its own network', async () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1', '2002:7f00:1::', 'nope']) {
        assert.equal(isPublicAddress(ip), false, ip);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
    await assert.rejects(() => downloadImage('https://127.0.0.1/a.jpg'), /private address/);
    await assert.rejects(() => downloadImage('https://[::1]/a.jpg'), /private address/);
    await assert.rejects(() => downloadImage('https://localhost/a.jpg'), /private address/, 'a name that resolves inside');
    await assert.rejects(() => downloadImage('http://example.com/a.jpg'), /not https/);
    assert.equal(searchName('Half Chicken Biryani 500 ml'), 'Chicken Biryani');
    assert.equal(searchName('Full'), 'Full');
});

test('a reviewed photo is saved with its source; any other address is left out', async () => {
    const section = `Mains ${uniqueTag('C')}`;
    const imageCredit = { source: 'pexels', pageUrl: 'https://www.pexels.com/photo/1/', credit: 'Asha', licence: 'Pexels licence' };
    await saveMenuPhotoItems(restaurantId, [
        { category: section, name: 'Shahi Paneer', price: 200, foodType: 'Veg', imageUrl: '/uploads/restaurants/x/food/a.webp', imageCredit },
        { category: section, name: 'Kadai Paneer', price: 210, foodType: 'Veg', imageUrl: 'http://169.254.169.254/latest', imageCredit },
    ], { approvalStatus: 'approved' });
    const find = (name) => prisma.foodItem.findFirst({ where: { restaurantId, name } });
    const shahi = await find('Shahi Paneer');
    assert.equal(shahi.image, '/uploads/restaurants/x/food/a.webp');
    assert.deepEqual(shahi.images, [shahi.image]);
    assert.equal(shahi.imageCredit.credit, 'Asha');
    assert.equal(shahi.imageCredit.image, shahi.image);
    const kadai = await find('Kadai Paneer');
    assert.equal(kadai.image, '');
    assert.equal(kadai.imageCredit, null);

    // Importing again without a photo keeps the one it has.
    await saveMenuPhotoItems(restaurantId, [{ category: section, name: 'Shahi Paneer', price: 220, foodType: 'Veg' }], { approvalStatus: 'approved' });
    assert.equal((await find('Shahi Paneer')).image, shahi.image);
});

test('add-ons are read with the dishes they go with', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({
        items: [{ section: 'Pizza', name: 'Margherita', price: 200, foodType: 'Veg' }, { section: 'Pizza', name: 'Farmhouse', price: 260, foodType: 'Veg' }],
        addons: [
            { name: 'Extra cheese', price: 'Rs. 40', sections: ['PIZZA'] },
            { name: 'Extra cheese', price: 40, sections: ['Pizza'] },
            { name: 'Olives', price: 30, sections: ['Pizza'], dishes: ['farmhouse'] },
            { name: 'Chicken topping', price: 60, sections: ['Unknown'] },
            { name: ' ', price: 5 },
        ],
    }) }] } }] }));
    const photo = { originalname: 'm.jpg', mimetype: 'image/jpeg', buffer: Buffer.from('x') };
    const { addons } = await scanMenuPhotos(restaurantId, [photo]);
    assert.deepEqual(addons.map((a) => a.name), ['Extra cheese', 'Olives', 'Chicken topping']);
    assert.deepEqual([addons[0].price, addons[0].sections, addons[0].foodType], [40, ['Pizza'], 'veg']);
    assert.deepEqual([addons[1].sections, addons[1].dishes], [[], ['Farmhouse']], 'named dishes win over the section');
    assert.equal(addons[2].foodType, 'non-veg');
    assert.match(addons[2].issues[0], /does not say which dishes/);
});

test('saved add-ons go on their dishes only, live for an admin and pending for a restaurant', async () => {
    const section = `Pizza ${uniqueTag('C')}`;
    const dishes = [{ category: section, name: 'Corn Pizza', price: 200, foodType: 'Veg' }, { category: section, name: 'Onion Pizza', price: 180, foodType: 'Veg' }];
    const group = 'Choose your dip';
    const r = await saveMenuPhotoItems(restaurantId, dishes, {
        approvalStatus: 'approved',
        addons: [
            { name: 'Cheese burst', price: 50, sections: [section.toUpperCase()] },
            { name: 'Mint dip', price: 0, dishes: ['corn pizza'], group, required: true },
            { name: 'Garlic dip', price: 10, dishes: ['Corn Pizza'], group, required: true },
            { name: 'Nowhere', price: 10, dishes: ['Not a dish'] },
            { name: 'No price', price: '', sections: [section] },
        ],
    });
    assert.equal(r.success, 2);
    assert.equal(r.addons.success, 3);
    assert.deepEqual(r.addons.details.map((d) => d.index), [3, 4]);
    assert.match(r.addons.details[0].error, /Choose the dishes/, 'never falls back to every dish');

    const all = await prisma.foodAddon.findMany({ where: { restaurantId } });
    const by = (name) => all.filter((a) => a.draft.name === name);
    assert.equal(by('Cheese burst')[0].foodIds.length, 2);
    assert.equal(by('Cheese burst')[0].approvalStatus, 'approved');
    assert.equal(by('Cheese burst')[0].published.price, 50, 'customers can see it');
    assert.deepEqual([by('Garlic dip')[0].groupName, by('Garlic dip')[0].groupMinSelect, by('Garlic dip')[0].groupMaxSelect], [group, 1, 1]);

    // The same menu again: nothing doubled, and no price changed behind anyone's back.
    const again = await saveMenuPhotoItems(restaurantId, [], {
        approvalStatus: 'approved',
        addons: [{ name: 'cheese burst', price: 50, sections: [section] }, { name: 'Mint dip', price: 15, dishes: ['Corn Pizza'] }, { name: 'Mint dip', price: 0, dishes: ['Corn Pizza', 'Onion Pizza'] }],
    });
    assert.equal(again.addons.success, 2);
    assert.match(again.addons.details[0].error, /Already an add-on on these dishes at ₹0/);
    const mint = (await prisma.foodAddon.findMany({ where: { restaurantId } })).filter((a) => a.draft.name === 'Mint dip');
    assert.equal(mint.length, 1);
    assert.equal(mint[0].foodIds.length, 2);

    const veg = await saveMenuPhotoItems(vegRestaurantId, [dishes[0]], {
        addons: [{ name: 'Extra corn', price: 20, dishes: ['Corn Pizza'] }, { name: 'Chicken', price: 60, foodType: 'non-veg', dishes: ['Corn Pizza'] }],
    });
    assert.equal(veg.addons.success, 1);
    assert.match(veg.addons.details[0].error, /Pure veg/);
    const corn = await prisma.foodAddon.findFirst({ where: { restaurantId: vegRestaurantId } });
    assert.equal(corn.approvalStatus, 'pending');
    assert.equal(corn.published, null);
});
