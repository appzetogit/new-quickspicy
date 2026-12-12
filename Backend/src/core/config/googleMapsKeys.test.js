import test from 'node:test';
import assert from 'node:assert/strict';

import { googleMapsKeys, __setThirdPartyForTests } from './adminCredentials.js';
import { config } from '../../config/env.js';

/**
 * The Google Maps key is changed from admin → 3rd Party without a deploy: the
 * panel's key wins when that card is switched on, the env key is the fallback.
 */
const savedKey = config.googleMapsApiKey;

test.after(() => {
    config.googleMapsApiKey = savedKey;
    __setThirdPartyForTests({});
});

test('the panel key wins when switched on; the env key is the fallback', async () => {
    config.googleMapsApiKey = 'env-server-key';

    __setThirdPartyForTests({});
    assert.deepEqual(await googleMapsKeys(), { browser: '', server: 'env-server-key' }, 'nothing in the panel');

    __setThirdPartyForTests({ google_maps: { enabled: false, apiKey: 'panel-key' } });
    assert.deepEqual(await googleMapsKeys(), { browser: '', server: 'env-server-key' }, 'switched off: ignored');

    __setThirdPartyForTests({ google_maps: { enabled: true, apiKey: ' "panel-key" ' } });
    assert.deepEqual(await googleMapsKeys(), { browser: 'panel-key', server: 'panel-key' }, 'one key for both, cleaned');

    __setThirdPartyForTests({ google_maps: { enabled: true, apiKey: 'panel-key', serverKey: 'panel-server' } });
    assert.deepEqual(await googleMapsKeys(), { browser: 'panel-key', server: 'panel-server' }, 'a separate server key');

    __setThirdPartyForTests({ google_maps: { enabled: true, apiKey: '', serverKey: '' } });
    assert.deepEqual(await googleMapsKeys(), { browser: '', server: 'env-server-key' }, 'switched on but empty');
});
