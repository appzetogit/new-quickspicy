/**
 * Publish the policy pages (privacy, terms, refund, shipping, cancellation,
 * support, about) from scripts/policies into the shared "ALL" page, which the
 * website and all three apps fall back to.
 *
 * A page that already has text is left alone, so nothing an admin wrote is
 * replaced, unless it is named:
 *
 *   node scripts/publish-policies.mjs              fill the empty ones
 *   node scripts/publish-policies.mjs --replace=privacy,terms
 */
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { prisma } from '../src/config/prisma.js';
import {
    getAdminPageByKey,
    upsertAboutPage,
    upsertLegalPage,
} from '../src/modules/food/admin/services/pageContent.service.js';

const EMAIL = 'quickspicyofficial@gmail.com';
const MOBILE = '+91 81256 33886';

const PAGES = {
    privacy: 'Privacy Policy',
    terms: 'Terms and Conditions',
    refund: 'Refund Policy',
    shipping: 'Shipping & Delivery Policy',
    cancellation: 'Cancellation Policy',
    support: 'Help & Support',
};

const ABOUT = {
    appName: 'Quick Spicy',
    version: '1.0.0',
    description: 'Quick Spicy is a food ordering and delivery platform. Order from restaurants near you, pay online or in cash where available, and follow your order to your door.',
};

const replace = new Set(
    (process.argv.find((a) => a.startsWith('--replace=')) || '').replace('--replace=', '').split(',').filter(Boolean),
);
const hasText = (html) => String(html || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim().length > 0;

try {
    for (const [key, title] of Object.entries(PAGES)) {
        const { data } = await getAdminPageByKey(key, 'ALL');
        if (hasText(data?.content) && !replace.has(key)) {
            console.log(`${key}: already has text, left alone`);
            continue;
        }
        const content = await readFile(new URL(`./policies/${key}.html`, import.meta.url), 'utf8');
        await upsertLegalPage(key, { title, content, email: EMAIL, mobile: MOBILE }, null, 'ALL');
        console.log(`${key}: published`);
    }
    const { data: about } = await getAdminPageByKey('about', 'ALL');
    if (hasText(about?.description) && !replace.has('about')) {
        console.log('about: already has text, left alone');
    } else {
        await upsertAboutPage({ ...(about || {}), ...ABOUT }, null, 'ALL');
        console.log('about: published');
    }
} finally {
    await prisma.$disconnect();
}
