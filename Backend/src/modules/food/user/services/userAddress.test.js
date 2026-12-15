import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import {
    listAddresses,
    addAddress,
    updateAddress,
    deleteAddress,
    setDefaultAddress,
} from './userAddress.service.js';
import { uniquePhone } from '../../../../utils/testIds.js';
import { validateCreateAddressDto, validateUpdateAddressDto } from '../validators/userAddress.validator.js';

/**
 * Addresses were an embedded array on FoodUser; they are their own table now,
 * with "exactly one default per customer" enforced by a partial unique index
 * rather than by whatever the last save happened to leave true.
 */
let userId;

const address = (over = {}) => ({
    label: 'home',
    street: '12 MG Road',
    city: 'Indore',
    state: 'MP',
    latitude: 22.7196,
    longitude: 75.8577,
    ...over,
});

test.before(async () => {
    const user = await prisma.foodUser.create({
        data: { phone: uniquePhone('9') },
    });
    userId = user.id;
});

test.after(async () => {
    if (userId) await prisma.foodUser.delete({ where: { id: userId } }).catch(() => {});
    await prisma.$disconnect();
});

test('the first address saved becomes the default', async () => {
    const { address: first } = await addAddress(userId, address());
    assert.equal(first.isDefault, true);
    assert.equal(first.label, 'Home', 'label is normalised to the enum casing');
});

test('later addresses do not steal the default', async () => {
    const { address: second } = await addAddress(userId, address({ label: 'work', street: '9 AB Road' }));
    assert.equal(second.isDefault, false);
    assert.equal(second.label, 'Office', '"work" maps to Office');
});

test('adding a second address of the same label keeps both', async () => {
    // Adding used to overwrite any address sharing a label, which capped a
    // customer at three and destroyed the old one silently.
    await addAddress(userId, address({ label: 'other', street: 'First Other' }));
    await addAddress(userId, address({ label: 'other', street: 'Second Other' }));

    const { addresses } = await listAddresses(userId);
    const others = addresses.filter((a) => a.label === 'Other');
    assert.equal(others.length, 2);
});

test('saving the same place twice keeps one address', async () => {
    // Two identical rows in the list, with no way to tell them apart.
    const { address: first } = await addAddress(
        userId,
        address({ label: 'other', street: '17/C', city: 'Indore', zipCode: '452001' }),
    );
    const { address: again } = await addAddress(
        userId,
        // Same place, typed less tidily.
        address({ label: 'other', street: '  17/C  ', city: 'indore', zipCode: '452001' }),
    );

    assert.equal(again.id, first.id, 'the existing address is returned, not a copy');

    const { addresses } = await listAddresses(userId);
    const matches = addresses.filter((a) => a.id === first.id);
    assert.equal(matches.length, 1);
});

test('coordinates come back as a usable point', async () => {
    const { addresses } = await listAddresses(userId);
    const [first] = addresses;
    assert.equal(first.latitude, 22.7196);
    assert.deepEqual(first.location.coordinates, [75.8577, 22.7196]);
});

test('the database rejects a second default outright', async () => {
    const { addresses } = await listAddresses(userId);
    const notDefault = addresses.find((a) => !a.isDefault);

    // Prisma reports P2002 as "Unique constraint failed on the fields: (`userId`)"
    // and does not name the index, so match on the failure rather than its name.
    await assert.rejects(
        () => prisma.userAddress.update({ where: { id: notDefault.id }, data: { isDefault: true } }),
        (err) => err.code === 'P2002' && /Unique constraint/.test(err.message),
    );
});

test('setting a default clears the previous one', async () => {
    const before = await listAddresses(userId);
    const target = before.addresses.find((a) => !a.isDefault);

    await setDefaultAddress(userId, target.id);

    const after = await listAddresses(userId);
    const defaults = after.addresses.filter((a) => a.isDefault);
    assert.equal(defaults.length, 1);
    assert.equal(defaults[0].id, target.id);
});

test('another user cannot touch this address', async () => {
    const stranger = await prisma.foodUser.create({
        data: { phone: uniquePhone('8') },
    });
    const { addresses } = await listAddresses(userId);

    // Ownership is part of the lookup, so it reads as "not found" rather than
    // confirming the address exists.
    await assert.rejects(
        () => updateAddress(stranger.id, addresses[0].id, { street: 'hijacked' }),
        /Address not found/,
    );

    await prisma.foodUser.delete({ where: { id: stranger.id } });
});

test('deleting the default promotes the newest survivor', async () => {
    const before = await listAddresses(userId);
    const currentDefault = before.addresses.find((a) => a.isDefault);

    await deleteAddress(userId, currentDefault.id);

    const after = await listAddresses(userId);
    const defaults = after.addresses.filter((a) => a.isDefault);
    assert.equal(defaults.length, 1, 'a customer must never be left without a default');
    assert.notEqual(defaults[0].id, currentDefault.id);
});

test('deleting every address leaves none, and does not throw', async () => {
    const { addresses } = await listAddresses(userId);
    for (const a of addresses) await deleteAddress(userId, a.id);

    const after = await listAddresses(userId);
    assert.equal(after.addresses.length, 0);
});

test('a receiver saved with an address is kept, replaced and cleared', async () => {
    const place = { label: 'work', street: '5 Receiver Road' };
    const dto = (over) => validateCreateAddressDto(address({ ...place, ...over }));

    const { address: saved } = await addAddress(userId, dto({ contactName: ' Rahul ', phone: '9123456789' }));
    assert.equal(saved.contactName, 'Rahul');

    // The same place again for someone else: their name and number, one row.
    const { address: again } = await addAddress(userId, dto({ contactName: 'Asha', phone: '9123456780' }));
    assert.deepEqual([again.id, again.contactName, again.phone], [saved.id, 'Asha', '9123456780']);

    // An older app sends no contactName and must not disturb the receiver.
    await addAddress(userId, dto({ phone: '9000000000' }));
    const kept = (await listAddresses(userId)).addresses.find((a) => a.id === saved.id);
    assert.deepEqual([kept.contactName, kept.phone], ['Asha', '9123456780']);

    const { address: own } = await updateAddress(userId, saved.id, validateUpdateAddressDto({ contactName: null }));
    assert.equal(own.contactName, null);
    assert.throws(() => dto({ contactName: 'x'.repeat(61) }), /at most 60/);

    await deleteAddress(userId, saved.id);
});

test('a street or city of only spaces is refused', () => {
    const base = { street: '12 MG Road', city: 'Pune', state: 'MH', latitude: 18.5, longitude: 73.8 };
    assert.throws(() => validateCreateAddressDto({ ...base, street: '   ' }), /Street is required/);
    assert.throws(() => validateCreateAddressDto({ ...base, city: ' ' }), /City is required/);
    assert.throws(() => validateUpdateAddressDto({ city: '  ' }), /City is required/);
    assert.equal(validateCreateAddressDto({ ...base, street: '  12 MG Road ' }).street, '12 MG Road');
});
