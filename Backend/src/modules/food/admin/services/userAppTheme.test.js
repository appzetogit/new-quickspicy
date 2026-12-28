import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { getPowerScanningSettings, updatePowerScanningSettings } from './businessSettings.service.js';

/** The customer app's seasonal theme, set by the admin on the Power Scanning page. */
test('the admin switches the customer app to Christmas and back', async (t) => {
    const before = await getPowerScanningSettings();
    t.after(() => updatePowerScanningSettings({ user: { appTheme: before.user.appTheme, christmasColor: before.user.christmasColor, newYearColor: before.user.newYearColor } }));

    const christmas = await updatePowerScanningSettings({ user: { appTheme: 'christmas', christmasColor: 'a50f2d' } });
    assert.equal(christmas.user.appTheme, 'christmas');
    assert.equal(christmas.user.christmasColor, '#A50F2D');
    // The public read the app makes gives the same.
    assert.deepEqual((await getPowerScanningSettings()).user, christmas.user);

    // A save from the page's other cards leaves the theme alone.
    const untouched = await updatePowerScanningSettings({ restaurant: { themeColor: before.restaurant.themeColor } });
    assert.equal(untouched.user.appTheme, 'christmas');

    // A bad colour keeps the saved one; an unknown theme is refused.
    assert.equal((await updatePowerScanningSettings({ user: { christmasColor: 'red' } })).user.christmasColor, '#A50F2D');
    await assert.rejects(updatePowerScanningSettings({ user: { appTheme: 'diwali' } }), /default, christmas or newyear/);

    // New Year, with its own colour; the Christmas red stays as it was.
    const newYear = await updatePowerScanningSettings({ user: { appTheme: 'newyear', newYearColor: '1e3a8a' } });
    assert.equal(newYear.user.appTheme, 'newyear');
    assert.equal(newYear.user.newYearColor, '#1E3A8A');
    assert.equal(newYear.user.christmasColor, '#A50F2D');
    assert.equal((await updatePowerScanningSettings({ user: { newYearColor: 'gold' } })).user.newYearColor, '#1E3A8A');

    assert.equal((await updatePowerScanningSettings({ user: { appTheme: 'default' } })).user.appTheme, 'default');
});

test.after(() => prisma.$disconnect());
