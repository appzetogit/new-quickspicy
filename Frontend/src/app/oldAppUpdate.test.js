import test from 'node:test'
import assert from 'node:assert/strict'
import { STORE_LINKS, appFromAddress, isAppleDevice, isUpdateRequired, updateTarget } from './oldAppUpdate.js'

test('the address each old app opens tells which app it is', () => {
  const cases = [
    ['/', '', 'user'], ['', '', 'user'], ['/user/auth/sign-in', '', 'user'], ['/food/user', '', 'user'],
    ['/restaurant/', '', 'restaurant'], ['/restaurant', '', 'restaurant'], ['/food/restaurant/orders', '', 'restaurant'],
    ['/delivery/', '', 'delivery'], ['/delivery/sign-in', '', 'delivery'],
    // After start-up the route lives in the hash.
    ['/', '#/food/delivery', 'delivery'], ['/delivery/', '#/food/delivery/login?a=1', 'delivery'], ['/', '#/food/user', 'user'],
    // A customer looking at a restaurant is still in the customer app.
    ['/food/user/restaurants/kondal', '', 'user'], ['/restaurants/kondal', '', 'user'], ['/', '#section', 'user'],
  ]
  for (const [path, hash, app] of cases) assert.equal(appFromAddress(path, hash), app, `${path} ${hash}`)
})

test('every app and phone gets its own store page', () => {
  const urls = []
  for (const app of ['user', 'restaurant', 'delivery']) {
    for (const apple of [true, false]) {
      const t = updateTarget({}, app, apple)
      assert.match(t.url, apple ? /^https:\/\/apps\.apple\.com\// : /^https:\/\/play\.google\.com\//)
      assert.equal(t.store, apple ? 'App Store' : 'Play Store')
      urls.push(t.url)
    }
  }
  assert.equal(new Set(urls).size, Object.keys(STORE_LINKS).length)
})

test('a saved link wins, and a broken one falls back', () => {
  const at = (downloadUrl) => updateTarget({ userAppAndroid: { downloadUrl } }, 'user', false).url
  assert.equal(at(' https://example.com/app '), 'https://example.com/app')
  for (const bad of ['', null, 'play store', 'javascript:alert(1)', 'http://example.com']) {
    assert.equal(at(bad), STORE_LINKS.userAppAndroid, String(bad))
  }
})

test('off unless the admin switched it on', () => {
  for (const s of [undefined, null, {}, { oldAppUpdate: {} }, { oldAppUpdate: { enabled: false } }, { oldAppUpdate: { enabled: 'true' } }]) {
    assert.equal(isUpdateRequired(s), false)
  }
  assert.equal(isUpdateRequired({ oldAppUpdate: { enabled: true } }), true)
  assert.equal(isAppleDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)'), true)
  assert.equal(isAppleDevice('Mozilla/5.0 (Linux; Android 16; wv)'), false)
})
