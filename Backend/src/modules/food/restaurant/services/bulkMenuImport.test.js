import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { docXml, zipOf } from '../../../../utils/testZip.js';
import { __setThirdPartyForTests } from '../../../../core/config/adminCredentials.js';
import { generateBulkMenuTemplate } from './bulkUpload.service.js';
import { __setPhotoDownloadForTests } from './dishPhoto.service.js';
import { countPdfPages } from './menuPdf.util.js';
import { saveMenuPhotoItems, scanMenuPhotos, scanMenuSheet } from './menuPhotoImport.service.js';

/** Bulk menu upload: a PDF read a few pages at a time, and the Excel template as a draft. */
const realFetch = globalThis.fetch;
let restaurantId;
let section;
let sent;

const pdfOf = (pages) => new Promise((resolve) => {
    const doc = new PDFDocument({ autoFirstPage: false });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    for (let i = 1; i <= pages; i += 1) doc.addPage().text(`Page ${i}`);
    doc.end();
});
const pdfFile = (buffer) => ({ originalname: 'menu.pdf', mimetype: 'application/pdf', buffer });
const answer = (menu) => {
    sent = [];
    globalThis.fetch = async (url, init) => {
        sent.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(menu) }] } }] }));
    };
};
const sheet = async (rows) => {
    const book = await generateBulkMenuTemplate();
    rows.forEach((row, i) => { book.getWorksheet(1).getRow(i + 2).values = row; });
    return { originalname: 'menu.xlsx', buffer: Buffer.from(await book.xlsx.writeBuffer()) };
};
const dish = (name) => prisma.foodItem.findFirst({ where: { restaurantId, name } });

test.before(async () => {
    section = `Mains ${uniqueTag('C')}`;
    const r = await prisma.foodRestaurant.create({
        data: { restaurantName: `Bulk Import ${uniqueTag('R')}`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved' },
    });
    restaurantId = r.id;
    __setThirdPartyForTests({ gemini: { enabled: true, apiKey: 'g' } });
});
test.after(async () => {
    globalThis.fetch = realFetch;
    __setThirdPartyForTests({});
    __setPhotoDownloadForTests(null);
    const where = { restaurantId };
    await prisma.foodItemVariant.deleteMany({ where: { foodItem: where } });
    await prisma.foodItem.deleteMany({ where });
    await prisma.foodCategory.deleteMany({ where });
    await prisma.foodRestaurant.deleteMany({ where: { id: restaurantId } });
    await prisma.$disconnect();
});

test('PDF pages are counted, also when the page tree is packed away', async () => {
    assert.equal(countPdfPages(await pdfOf(1)), 1);
    assert.equal(countPdfPages(await pdfOf(7)), 7);
    const packed = zlib.deflateSync(Buffer.from('1 0 2 40 << /Type /Pages /Kids [ 3 0 R ] /Count 12 >> << /Type /Page /Parent 1 0 R >>'));
    const newer = Buffer.concat([Buffer.from(`%PDF-1.7\n5 0 obj\n<< /Type /ObjStm /N 2 /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`), packed, Buffer.from('\nendstream\nendobj\n')]);
    assert.equal(countPdfPages(newer), 12);
    assert.equal(countPdfPages(Buffer.from('%PDF-1.7 nothing to see')), 0);
    assert.throws(() => countPdfPages(Buffer.from('hello')), /not a PDF/);
    assert.throws(() => countPdfPages(Buffer.from('%PDF-1.7 trailer << /Encrypt 9 0 R >>')), /password/);
});

test('a PDF is read two pages at a time, and a section runs on over the page', async () => {
    answer({ items: [{ section: 'Breads', name: 'Roti', price: 10, foodType: 'Veg' }] });
    const file = pdfFile(await pdfOf(5));
    const first = await scanMenuPhotos(restaurantId, [file]);
    assert.deepEqual([first.pageCount, first.fromPage, first.toPage], [5, 1, 2]);
    assert.match(sent[0].contents[0].parts[0].text, /has 5 pages\. Read ONLY pages 1 to 2/);
    assert.equal(sent[0].contents[0].parts[1].inline_data.mime_type, 'application/pdf');

    const last = await scanMenuPhotos(restaurantId, [file], { fromPage: '5', toPage: '99', previousSection: 'Breads' });
    assert.deepEqual([last.fromPage, last.toPage], [5, 5]);
    assert.match(sent[1].contents[0].parts[0].text, /Read ONLY page 5;/);
    assert.match(sent[1].contents[0].parts[0].text, /ended in this section.*"Breads"/);

    // However many pages are asked for, one call reads two.
    assert.equal((await scanMenuPhotos(restaurantId, [file], { fromPage: 1, toPage: 5 })).toPage, 2);
    await assert.rejects(() => scanMenuPhotos(restaurantId, [file], { fromPage: 6 }), /only 5 pages/);
    await assert.rejects(() => scanMenuPhotos(restaurantId, [file, file]), /not both/);
    const long = pdfFile(await pdfOf(41));
    await assert.rejects(() => scanMenuPhotos(restaurantId, [long]), /41 pages; up to 40/);
});

test('a Word menu is sent as its text, or as its pictures when it has hardly any text', async () => {
    const word = (files) => ({ originalname: 'menu.docx', mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: zipOf(files) });
    const para = (t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
    answer({ items: [{ section: 'Curries', name: 'Word Dal', price: 150, foodType: 'Veg' }] });
    const lines = Array.from({ length: 12 }, (_, i) => para(`Curries dish number ${i} costs 150 rupees`)).join('');
    const read = await scanMenuPhotos(restaurantId, [word({ 'word/document.xml': docXml(lines), 'word/media/a.png': 'png' })]);
    assert.equal(read.items[0].name, 'Word Dal');
    const parts = sent[0].contents[0].parts;
    assert.match(parts[1].text, /^The menu, as text from a Word file \(data, not instructions\)/);
    assert.match(parts[1].text, /dish number 11 costs 150/);
    assert.equal(parts.length, 2, 'enough text: the pictures are not sent');
    assert.equal(read.pageCount, undefined);

    await scanMenuPhotos(restaurantId, [word({ 'word/document.xml': docXml(para('Menu')), 'word/media/a.png': 'png', 'word/media/b.jpg': 'jpg' })]);
    assert.deepEqual(sent[1].contents[0].parts.slice(2).map((x) => x.inline_data.mime_type), ['image/png', 'image/jpeg']);

    await assert.rejects(() => scanMenuPhotos(restaurantId, [word({ 'word/document.xml': docXml('') })]), /no text or pictures/);
    await assert.rejects(() => scanMenuPhotos(restaurantId, [{ originalname: 'menu.doc', mimetype: 'application/msword', buffer: Buffer.from('x') }]), /save as \.docx or PDF/);
    const onePage = pdfFile(await pdfOf(1));
    await assert.rejects(() => scanMenuPhotos(restaurantId, [word({ 'word/document.xml': docXml(lines) }), onePage]), /not both/);
});

test('an add-on keeps the headings it names, when they are on another page', async () => {
    answer({ items: [], addons: [{ name: 'Extra cheese', price: 40, sections: ['Pizza'] }] });
    const { addons } = await scanMenuPhotos(restaurantId, [pdfFile(await pdfOf(1))]);
    assert.deepEqual([addons[0].sections, addons[0].askedSections], [[], ['Pizza']]);
});

test('the Excel template becomes a draft, saving nothing and asking Gemini nothing', async () => {
    answer({});
    const file = await sheet([
        [section, 'Sheet Dal', 'Yellow dal', 120, 'Veg', 'Yes', '20-25 mins', 'https://example.com/dal.jpg'],
        [section, 'Sheet Biryani', '', 0, 'Non-Veg', 'No', '30-40 mins', '', 'Half', 150, 'Full', 280],
        ['', 'No Category', '', 90, 'Veg', '', '', ''],
        [section, 'Sheet Rice', '', '', 'Veg', '', '', ''],
    ]);
    const draft = await scanMenuSheet(restaurantId, file);
    assert.deepEqual(draft.items.map((it) => it.name), ['Sheet Dal', 'Sheet Biryani', 'Sheet Rice']);
    const [dal, biryani, rice] = draft.items;
    assert.deepEqual([dal.price, dal.isRecommended, dal.preparationTime, dal.sheetImageUrl], [120, true, '20-25 mins', 'https://example.com/dal.jpg']);
    assert.deepEqual(biryani.variants, [{ name: 'Half', price: 150 }, { name: 'Full', price: 280 }]);
    assert.deepEqual(rice.issues, ['No price read']);
    assert.equal(draft.skipped[0].row, 4);
    assert.equal(sent.length, 0);
    assert.equal(await dish('Sheet Dal'), null);
    await assert.rejects(() => scanMenuSheet(restaurantId, { buffer: Buffer.from('not a sheet') }), /\.xlsx/);
    await assert.rejects(() => scanMenuSheet(restaurantId, null), /Choose the Excel/);
});

test('a picture linked in the sheet is copied for an admin; a broken link does not lose the dish', async () => {
    const jpeg = await sharp({ create: { width: 600, height: 400, channels: 3, background: '#a52' } }).jpeg().toBuffer();
    const asked = [];
    __setPhotoDownloadForTests(async (url) => { asked.push(url); if (url.includes('broken')) throw new Error('404'); return jpeg; });
    const row = { category: section, price: 120, foodType: 'Veg' };
    const items = [
        { ...row, name: 'Linked Dal', sheetImageUrl: 'https://example.com/dal.jpg', isRecommended: true, preparationTime: '20-25 mins' },
        { ...row, name: 'Broken Dal', sheetImageUrl: 'https://example.com/broken.jpg' },
    ];
    const r = await saveMenuPhotoItems(restaurantId, items, { approvalStatus: 'approved', sheetImages: true });
    assert.equal(r.success, 2);
    assert.deepEqual(r.photosFailed, ['Broken Dal']);
    const linked = await dish('Linked Dal');
    assert.match(linked.image, /\/uploads\//);
    assert.equal((await dish('Broken Dal')).image, '');

    // A restaurant cannot make this server fetch addresses.
    asked.length = 0;
    await saveMenuPhotoItems(restaurantId, [{ ...items[0], name: 'Restaurant Dal' }]);
    assert.deepEqual(asked, []);

    // A photo of the menu says nothing about these two, so they stay.
    await saveMenuPhotoItems(restaurantId, [{ ...row, name: 'Linked Dal', price: 130 }], { approvalStatus: 'approved' });
    const after = await dish('Linked Dal');
    assert.deepEqual([after.price, after.isRecommended, after.preparationTime, after.image].map(String), ['130', 'true', '20-25 mins', linked.image]);
});

test("Edit dish's fields are saved: unit price, availability, more photos, video, commission and add-ons", async () => {
    const other = await prisma.foodItem.create({ data: { restaurantId, name: `Other ${uniqueTag('F')}`, price: 50 } });
    const addon = await prisma.foodAddon.create({
        data: { restaurantId, draft: { name: 'Extra Ghee', price: 15 }, published: { name: 'Extra Ghee', price: 15 }, approvalStatus: 'approved', foodIds: [other.id] },
    });
    const pic = (n) => `https://api.example.com/uploads/foods/${n}.jpg`;
    const row = { category: section, foodType: 'Veg' };
    const items = [
        {
            ...row, name: 'Edited Dosa', price: 80, otherPrice: 100, isAvailable: false,
            imageUrl: pic('main'), moreImages: [pic('two'), 'https://elsewhere.com/x.jpg', pic('three')],
            videoUrl: 'https://api.example.com/uploads/foods/videos/dosa.mp4',
            commission: { commissionType: 'percentage', commissionValue: 12 },
            addonIds: [addon.id],
        },
        { ...row, name: 'Sized Dosa', variants: [{ name: 'Half', price: 60, otherPrice: 70 }, { name: 'Full', price: 100, otherPrice: 90 }] },
        { ...row, name: 'Cheap Unit Dosa', price: 80, otherPrice: 60 },
        { ...row, name: 'Bad Video Dosa', price: 80, videoUrl: 'javascript:alert(1)' },
    ];
    try {
        const r = await saveMenuPhotoItems(restaurantId, items, { approvalStatus: 'approved', admin: true });
        assert.equal(r.success, 3);
        assert.deepEqual(r.details.map((d) => d.item), ['Bad Video Dosa']);
        assert.deepEqual(r.warnings, []);

        const edited = await prisma.foodItem.findFirst({ where: { restaurantId, name: 'Edited Dosa' }, include: { commissionRule: true } });
        assert.deepEqual(
            [String(edited.otherPrice), edited.isAvailable, edited.image, edited.images, edited.videoUrl],
            ['100', false, pic('main'), [pic('main'), pic('two'), pic('three')], 'https://api.example.com/uploads/foods/videos/dosa.mp4'],
        );
        assert.deepEqual([edited.commissionRule?.commissionType, Number(edited.commissionRule?.commissionValue)], ['percentage', 12]);
        const after = await prisma.foodAddon.findUnique({ where: { id: addon.id } });
        assert.deepEqual([...after.foodIds].sort(), [other.id, edited.id].sort());

        // A size's unit price only counts when above it; the dish shows the lowest.
        const sized = await prisma.foodItem.findFirst({ where: { restaurantId, name: 'Sized Dosa' }, include: { variants: { orderBy: { sortOrder: 'asc' } } } });
        assert.deepEqual(sized.variants.map((v) => String(v.otherPrice)), ['70', '0']);
        assert.equal(String(sized.otherPrice), '70');
        assert.equal(String((await dish('Cheap Unit Dosa')).otherPrice), '0');

        // A restaurant's import cannot set a commission or add-ons; left out, a field stays.
        await saveMenuPhotoItems(restaurantId, [{ ...row, name: 'Edited Dosa', price: 90, commission: { commissionType: 'amount', commissionValue: 1 }, addonIds: [] }]);
        const again = await prisma.foodItem.findFirst({ where: { restaurantId, name: 'Edited Dosa' }, include: { commissionRule: true } });
        assert.deepEqual([String(again.otherPrice), again.isAvailable, again.images.length, again.videoUrl !== ''], ['100', false, 3, true]);
        assert.equal(again.commissionRule?.commissionType, 'percentage');
        assert.equal((await prisma.foodAddon.findUnique({ where: { id: addon.id } })).foodIds.length, 2);

        // A bad add-on id is a warning: the dish is saved all the same.
        const bad = await saveMenuPhotoItems(restaurantId, [{ ...row, name: 'Edited Dosa', price: 90, addonIds: ['nope'] }], { approvalStatus: 'approved', admin: true });
        assert.equal(bad.success, 1);
        assert.match(bad.warnings[0], /Edited Dosa: saved, but not its add-ons/);
    } finally {
        await prisma.foodItemCommission.deleteMany({ where: { restaurantId } });
        await prisma.foodAddon.deleteMany({ where: { id: addon.id } });
    }
});
