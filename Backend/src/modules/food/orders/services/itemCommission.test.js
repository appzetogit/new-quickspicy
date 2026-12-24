import test from 'node:test';
import assert from 'node:assert/strict';

import { commissionOn, customerPrice } from '../../pricing/priceRules.service.js';
import { commissionOnTopOf, priceMarkupOf } from './foodTransaction.service.js';

/** Commission added to the menu price: the arithmetic, without a database. */
const pct = (value) => ({ commissionType: 'percentage', commissionValue: value });
const flat = (value) => ({ commissionType: 'amount', commissionValue: value });

test('a percentage or a flat amount goes on top of the menu price', () => {
    assert.equal(customerPrice(80, null, pct(10)), 88);
    assert.equal(customerPrice(80, null, flat(15)), 95);
    assert.equal(customerPrice(80, null, null), 80);
    assert.equal(customerPrice(80, null, pct(0)), 80);
    assert.equal(customerPrice(10, null, flat(15)), 25, 'a flat amount may be more than the dish');
});

test('to the paisa, so what is charged is the rate that was set', () => {
    assert.equal(customerPrice(85, null, pct(10)), 93.5);
    assert.equal(commissionOn(100, pct(33.33)), 33.33);
});

test('a free item carries none', () => {
    assert.equal(customerPrice(0, null, flat(15)), 0);
});

test('with a price rule, the commission is still on the restaurant price', () => {
    assert.equal(customerPrice(250, { percent: 10, rounding: 'nearest' }, pct(10)), 300, '275 by the rule + 25');
});

test('an order adds up each one sold, and the commission is part of the markup', () => {
    const items = [
        { price: 88, basePrice: 80, commissionOnTop: 8, quantity: 2 },
        { price: 45, basePrice: 30, commissionOnTop: 15, quantity: 1 },
    ];
    assert.equal(commissionOnTopOf(items), 31);
    assert.equal(priceMarkupOf({ items }), 31);
    assert.equal(commissionOnTopOf([]), 0);
});
