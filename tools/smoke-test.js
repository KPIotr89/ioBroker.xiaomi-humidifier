#!/usr/bin/env node
'use strict';

/**
 * Manual live test against a real humidifier - no ioBroker required.
 * The token is read from the environment so it never lands in shell history:
 *
 *   XIAOMI_TOKEN=<32 hex> node tools/smoke-test.js 192.168.0.150 [--verbose] [--batch] [--toggle-led]
 *
 *   --batch       legacy models only: try all properties in one get_prop call
 *                 (python-miio asks one at a time; this checks whether that is needed)
 *   --toggle-led  flip the display LED, read back, restore it
 */

const { MiioDevice, isValidToken } = require('../lib/miio');
const { Humidifier, LEGACY_PROPS } = require('../lib/humidifier');

const ip = process.argv[2];
const token = (process.env.XIAOMI_TOKEN || '').trim();
const verbose = process.argv.includes('--verbose');

if (!ip || !isValidToken(token)) {
    console.error('usage: XIAOMI_TOKEN=<32 hex> node tools/smoke-test.js <ip> [--verbose] [--batch] [--toggle-led]');
    process.exit(1);
}

const log = {
    debug: m => verbose && console.log(`  . ${m}`),
    info: m => console.log(`  i ${m}`),
    warn: m => console.warn(`  ! ${m}`),
    error: m => console.error(`  E ${m}`),
};

(async () => {
    const device = new MiioDevice({ ip, token, log });
    const h = new Humidifier(device, log);
    try {
        let t0 = Date.now();
        const hello = await device.hello();
        console.log(`hello      : device ${hello.deviceId} (0x${hello.deviceId.toString(16)}), stamp ${hello.stamp}  (${Date.now() - t0} ms)`);

        t0 = Date.now();
        const info = await h.info();
        console.log(`miIO.info  : model ${info.model}, fw ${info.fw_ver}, hw ${info.hw_ver || '-'}  (${Date.now() - t0} ms)`);

        t0 = Date.now();
        const state = await h.read();
        console.log(`read       : protocol ${h.protocol}  (${Date.now() - t0} ms)`);
        console.log(`raw        : ${JSON.stringify(h.lastRaw)}`);
        if (h.protocol === 'miot') {
            console.log('             (fault 2/2 and tank 7/2 meaning: compare with the tank on / off / empty)');
        }
        console.log(`state      : ${JSON.stringify(state)}`);

        if (process.argv.includes('--batch') && h.protocol === 'legacy') {
            t0 = Date.now();
            try {
                const all = await device.send('get_prop', LEGACY_PROPS);
                console.log(`batch      : ${JSON.stringify(all)}  (${Date.now() - t0} ms)`);
            } catch (e) {
                console.log(`batch      : FAILED ${e.code}: ${e.message}`);
            }
        }

        if (process.argv.includes('--toggle-led')) {
            const before = state.led;
            await h.setLed(!before);
            const mid = await h.read();
            await h.setLed(before);
            const after = await h.read();
            console.log(`led toggle : ${before} -> ${mid.led} -> ${after.led}  ${mid.led === !before && after.led === before ? 'OK' : 'MISMATCH'}`);
        }
    } catch (e) {
        console.error(`FAILED ${e.code || ''}: ${e.message}`);
        process.exitCode = 1;
    } finally {
        device.close();
    }
})();
