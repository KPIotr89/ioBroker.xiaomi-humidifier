'use strict';

// main.js logic without ioBroker and without network: @iobroker/adapter-core is
// replaced by a minimal stub and the humidifier by a fake.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const { MiioError } = require('../lib/miio');

class FakeAdapter {
    constructor() {
        this.namespace = 'xiaomi-humidifier.0';
        this.states = {};
        this.logs = [];
        this.log = {};
        for (const level of [ 'debug', 'info', 'warn', 'error' ]) {
            this.log[level] = msg => this.logs.push({ level, msg });
        }
    }
    /** What js-controller does once the adapter is connected to its DB. */
    simulateDbConnect() {
        this.connected = true;
    }
    on() {}
    setTimeout(fn, ms) {
        return setTimeout(fn, ms);
    }
    clearTimeout(handle) {
        clearTimeout(handle);
    }
    async setStateAsync(id, state) {
        this.states[id] = { ...state };
    }
    async setStateChangedAsync(id, state) {
        const old = this.states[id];
        if (!old || old.val !== state.val || old.ack !== state.ack) {
            this.states[id] = { ...state };
        }
    }
}

function loadMain() {
    const mainPath = path.join(__dirname, '..', 'main.js');
    const original = Module._load;
    Module._load = function (request, ...args) {
        if (request === '@iobroker/adapter-core') {
            return { Adapter: FakeAdapter };
        }
        return original.call(this, request, ...args);
    };
    try {
        delete require.cache[require.resolve(mainPath)];
        return require(mainPath);
    } finally {
        Module._load = original;
    }
}

const STATE = {
    power: true,
    mode: 4,
    target_humidity: 55,
    humidity: 43,
    temperature: 22.5,
    led: true,
    buzzer: false,
    no_water: false,
    tank_removed: false,
    fault: 0,
};

function makeAdapter(fakeHumidifier) {
    const adapter = loadMain()({});
    adapter.simulateDbConnect();
    adapter.infoDone = true;
    adapter.humidifier = fakeHumidifier;
    adapter.interval = 30000;
    adapter.transientRetryMs = 20;
    return adapter;
}

test('info.connection becomes true although Adapter.connected is already true', async () => {
    const adapter = makeAdapter({ protocol: 'miot', read: async () => ({ ...STATE }) });
    await adapter.readOnce([]);
    assert.deepEqual(adapter.states['info.connection'], { val: true, ack: true });
    assert.equal(adapter.deviceOnline, true);
    assert.equal(adapter.connected, true, 'js-controller state untouched');
    assert.equal(adapter.states.humidity.val, 43);
});

test('offline: nothing changes for 2 failed cycles, warn + info.connection=false on the 3rd, then only debug', async () => {
    let online = true;
    const adapter = makeAdapter({
        protocol: 'miot',
        read: async () => {
            if (!online) {
                throw new MiioError('no reply from 192.168.0.150 within 5000 ms', 'TIMEOUT');
            }
            return { ...STATE };
        },
    });
    const warns = () => adapter.logs.filter(l => l.level === 'warn').length;

    await adapter.readOnce([]);
    online = false;
    await adapter.readOnce([]);
    await adapter.readOnce([]);
    assert.deepEqual(adapter.states['info.connection'], { val: true, ack: true }, 'no flicker after 2 failures');
    assert.equal(warns(), 0);
    assert.equal(adapter.states.humidity.val, 43, 'last values kept');

    await adapter.readOnce([]);
    assert.deepEqual(adapter.states['info.connection'], { val: false, ack: true });
    assert.equal(warns(), 1);
    assert.equal(adapter.offline, true);
    assert.equal(adapter.currentInterval(), 300000, 'slow polling while offline');

    await adapter.readOnce([]);
    await adapter.readOnce([]);
    assert.equal(warns(), 1, 'one warning per outage');
    assert.equal(adapter.connected, true, 'js-controller state untouched after errors');

    online = true;
    await adapter.readOnce([]);
    assert.deepEqual(adapter.states['info.connection'], { val: true, ack: true });
    assert.equal(adapter.logs.filter(l => l.level === 'info' && /reachable again/.test(l.msg)).length, 1);
    assert.equal(adapter.currentInterval(), 30000, 'configured interval restored');
    assert.equal(adapter.failures, 0);
});

test('two failed cycles then success: no warn, no info, counter reset', async () => {
    let fail = 2;
    const adapter = makeAdapter({
        protocol: 'miot',
        read: async () => {
            if (fail-- > 0) {
                throw new MiioError('no reply', 'TIMEOUT');
            }
            return { ...STATE };
        },
    });
    await adapter.readOnce([]);
    await adapter.readOnce([]);
    await adapter.readOnce([]);
    assert.equal(adapter.logs.filter(l => l.level !== 'debug').length, 0);
    assert.equal(adapter.failures, 0);
    assert.deepEqual(adapter.states['info.connection'], { val: true, ack: true });
});

test('device-level error still counts as reachable', async () => {
    const adapter = makeAdapter({
        protocol: 'miot',
        read: async () => {
            throw new MiioError('device rejected get_properties (code -4001)', 'DEVICE', -4001);
        },
    });
    await adapter.readOnce([]);
    assert.deepEqual(adapter.states['info.connection'], { val: true, ack: true });
    assert.equal(adapter.connected, true);
});

// ------------------------------------------------- loopback simulator (real miIO stack)

const { MiioDevice } = require('../lib/miio');
const { Humidifier } = require('../lib/humidifier');
const { TOKEN_HEX, startFakeDevice } = require('./fake-device');

const ACK_TIMEOUT = { error: { code: -9999, message: 'user ack timeout' } };
const MIOT_VALUES = {
    power: true, fault: 0, mode: 4, target_humidity: 60, humidity: 50, temperature: 25,
    buzzer: true, led: true, no_water: false, tank_removed: false,
};

/**
 * Simulated jsq5: answers miIO.info and get_properties. `script` is a list of
 * answers for the next get_properties calls ('ok' | 'ack' | 'drop'); when it is
 * empty the device answers normally.
 */
async function simulator(script = []) {
    const sim = await startFakeDevice({
        handler: p => {
            if (p.method === 'miIO.info') {
                return { result: { model: 'deerma.humidifier.jsq5', fw_ver: '2.1.3_0024' } };
            }
            if (p.method === 'get_properties') {
                const next = script.length ? script.shift() : 'ok';
                if (next === 'ack') {
                    return ACK_TIMEOUT;
                }
                if (next === 'drop') {
                    return null;
                }
                return { result: p.params.map(q => ({ did: q.did, siid: q.siid, piid: q.piid, code: 0, value: MIOT_VALUES[q.did] })) };
            }
            return { error: { code: -5001, message: 'unknown method' } };
        },
    });
    const adapter = loadMain()({});
    adapter.simulateDbConnect();
    adapter.interval = 30000;
    adapter.transientRetryMs = 20;
    adapter.device = new MiioDevice({ ip: '127.0.0.1', port: sim.port, token: TOKEN_HEX, timeout: 100, retries: 0, log: adapter.log });
    adapter.humidifier = new Humidifier(adapter.device, adapter.log);
    const gets = () => sim.seen.requests.filter(r => r.method === 'get_properties').length;
    const levels = lvl => adapter.logs.filter(l => l.level === lvl);
    const close = () => {
        adapter.device.close();
        sim.server.close();
    };
    return { sim, adapter, gets, levels, close };
}

test('simulator: single -9999 is retried once in the same cycle, no warn', async () => {
    const t = await simulator([ 'ok', 'ack' ]);
    try {
        await t.adapter.readOnce([]);
        assert.equal(t.adapter.states.humidity.val, 50);
        await t.adapter.readOnce([]);
        assert.equal(t.gets(), 3, 'cycle 2: -9999 then a retry');
        assert.equal(t.adapter.failures, 0, 'retry succeeded - not a failed cycle');
        assert.equal(t.levels('warn').length, 0);
        assert.ok(t.levels('debug').some(l => /Transient device error/.test(l.msg)));
        assert.deepEqual(t.adapter.states['info.connection'], { val: true, ack: true });
    } finally {
        t.close();
    }
});

test('simulator: -9999 twice in one cycle skips it, states kept, debug only', async () => {
    const t = await simulator([ 'ok', 'ack', 'ack' ]);
    try {
        await t.adapter.readOnce([]);
        const before = t.adapter.states.last_update;
        await t.adapter.readOnce([]);
        assert.equal(t.gets(), 3);
        assert.equal(t.adapter.failures, 1);
        assert.equal(t.adapter.states.last_update, before, 'nothing written in a skipped cycle');
        assert.equal(t.adapter.states.humidity.val, 50);
        assert.equal(t.levels('warn').length, 0);
        assert.deepEqual(t.adapter.states['info.connection'], { val: true, ack: true });
        await t.adapter.readOnce([]);
        assert.equal(t.adapter.failures, 0, 'next good cycle resets the counter');
    } finally {
        t.close();
    }
});

test('simulator: 3 cycles of -9999 in a row -> one warn and info.connection=false, then recovery', async () => {
    const t = await simulator([ 'ok', 'ack', 'ack', 'ack', 'ack', 'ack', 'ack', 'ack', 'ack' ]);
    try {
        await t.adapter.readOnce([]);
        await t.adapter.readOnce([]);
        await t.adapter.readOnce([]);
        assert.equal(t.levels('warn').length, 0, 'still quiet after 2 failed cycles');
        assert.deepEqual(t.adapter.states['info.connection'], { val: true, ack: true });
        await t.adapter.readOnce([]);
        assert.equal(t.levels('warn').length, 1);
        assert.match(t.levels('warn')[0].msg, /3 times in a row.*-9999/);
        assert.deepEqual(t.adapter.states['info.connection'], { val: false, ack: true });
        await t.adapter.readOnce([]);
        assert.equal(t.levels('warn').length, 1, 'no repeat while it lasts');
        await t.adapter.readOnce([]); // script empty -> answers again
        assert.deepEqual(t.adapter.states['info.connection'], { val: true, ack: true });
        assert.equal(t.levels('info').filter(l => /reachable again/.test(l.msg)).length, 1);
    } finally {
        t.close();
    }
});

test('simulator: unplugged device -> warn after 3 cycles, 5 min polling, configured interval when back', async () => {
    const t = await simulator();
    try {
        await t.adapter.readOnce([]);
        assert.equal(t.adapter.currentInterval(), 30000);
        t.sim.state.offline = true;
        await t.adapter.readOnce([]);
        await t.adapter.readOnce([]);
        assert.equal(t.levels('warn').length, 0);
        await t.adapter.readOnce([]);
        assert.equal(t.levels('warn').length, 1);
        assert.match(t.levels('warn')[0].msg, /TIMEOUT.*unplugged\?.*every 5 min/);
        assert.deepEqual(t.adapter.states['info.connection'], { val: false, ack: true });
        assert.equal(t.adapter.currentInterval(), 300000);
        assert.equal(t.adapter.states.humidity.val, 50, 'last values kept while offline');
        await t.adapter.readOnce([]);
        assert.equal(t.levels('warn').length, 1);
        t.sim.state.offline = false;
        await t.adapter.readOnce([]);
        assert.deepEqual(t.adapter.states['info.connection'], { val: true, ack: true });
        assert.equal(t.adapter.currentInterval(), 30000);
        assert.equal(t.levels('info').filter(l => /reachable again/.test(l.msg)).length, 1);
    } finally {
        t.close();
    }
});

test('permanent device error: one warn after 3 cycles, stays reachable, normal polling', async () => {
    let fail = 4;
    const adapter = makeAdapter({
        protocol: 'miot',
        read: async () => {
            if (fail-- > 0) {
                throw new MiioError('device rejected get_properties (code -4001)', 'DEVICE', -4001);
            }
            return { ...STATE };
        },
    });
    for (let i = 0; i < 4; i++) {
        await adapter.readOnce([]);
    }
    assert.equal(adapter.logs.filter(l => l.level === 'warn').length, 1);
    assert.deepEqual(adapter.states['info.connection'], { val: true, ack: true });
    assert.equal(adapter.offline, false);
    assert.equal(adapter.currentInterval(), 30000);
    await adapter.readOnce([]);
    assert.ok(adapter.logs.some(l => l.level === 'info' && /reads work again/.test(l.msg)));
});
