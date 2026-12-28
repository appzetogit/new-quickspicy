import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { prisma } from '../../config/prisma.js';
import { config } from '../../config/env.js';
import { createOrUpdateOtp, resolveSmsProvider } from './otp.service.js';
import { uniquePhone } from '../../utils/testIds.js';

/** The shared SMS service gets the number and the code; its failure never blocks a login request. */
test('with SMS_GATEWAY_* set, the code goes to the shared SMS service', async () => {
    const got = []; let status = 200;
    const server = http.createServer((req, res) => {
        let body = ''; req.on('data', (d) => { body += d; });
        req.on('end', () => { got.push({ url: req.url, key: req.headers.authorization, ...JSON.parse(body) }); res.statusCode = status; res.end(JSON.stringify({ success: status === 200, message: 'x' })); });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const before = { url: process.env.SMS_GATEWAY_URL, key: process.env.SMS_GATEWAY_KEY, useDefaultOtp: config.useDefaultOtp };
    const phones = [uniquePhone('7'), uniquePhone('8')];
    try {
        config.useDefaultOtp = false;
        delete process.env.SMS_GATEWAY_URL;
        assert.notEqual(resolveSmsProvider()?.name, 'gateway');
        process.env.SMS_GATEWAY_URL = `http://127.0.0.1:${server.address().port}`;
        process.env.SMS_GATEWAY_KEY = 'k1';
        const otp = await createOrUpdateOtp(phones[0]);
        assert.deepEqual(got, [{ url: '/v1/send-otp', key: 'Bearer k1', phone: phones[0], otp, type: 'login' }]);
        status = 502;
        assert.match(await createOrUpdateOtp(phones[1]), /^\d{4}$/);
    } finally {
        config.useDefaultOtp = before.useDefaultOtp;
        for (const [k, v] of [['SMS_GATEWAY_URL', before.url], ['SMS_GATEWAY_KEY', before.key]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
        await prisma.foodOtp.deleteMany({ where: { phone: { in: phones } } });
        server.close(); await prisma.$disconnect();
    }
});
