import test from 'node:test';
import assert from 'node:assert/strict';
import { validateLogoutDto } from './logout.dto.js';

test('sign-out goes through when the app no longer holds a token', () => {
    for (const body of [{ refreshToken: null, fcmToken: null }, {}, { refreshToken: 'abc', fcmToken: null }]) {
        const out = validateLogoutDto(body);
        assert.equal(out.refreshToken || '', body.refreshToken || '');
    }
    assert.throws(() => validateLogoutDto({ refreshToken: 5 }));
});
