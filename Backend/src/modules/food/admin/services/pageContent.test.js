import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { upsertLegalPage, getPublicPageByKey } from './pageContent.service.js';

/**
 * QA #3: the privacy policy "updated by admin" never showed in the user app.
 * The saved page was empty: a blank save replaced the text. A blank legal page
 * is now refused, and a saved one is what the app reads straight away.
 */
const module = 'DELIVERY';

test.after(async () => {
    await prisma.foodPageContent.deleteMany({ where: { key: 'shipping', module } });
    await prisma.$disconnect();
});

test('a blank legal page is refused, a written one shows in the app at once', async () => {
    await assert.rejects(() => upsertLegalPage('shipping', { title: 'Shipping', content: '<p><br></p>' }, null, module), /Write the page text/);
    await assert.rejects(() => upsertLegalPage('shipping', { title: 'Shipping', content: '   ' }, null, module), /Write the page text/);

    const text = `Shipping policy ${Date.now()}`;
    await upsertLegalPage('shipping', { title: 'Shipping', content: `<p>${text}</p>` }, null, module);
    const page = await getPublicPageByKey('shipping', module);
    assert.match(page.data.content, new RegExp(text));
});
