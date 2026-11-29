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

test('read errors never overwrite Adapter.connected; warn only on change', async () => {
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

    await adapter.readOnce([]);
    online = false;
    await adapter.readOnce([]);
    await adapter.readOnce([]);
    assert.deepEqual(adapter.states['info.connection'], { val: false, ack: true });
    assert.equal(adapter.deviceOnline, false);
    assert.equal(adapter.connected, true, 'js-controller state untouched after errors');
    assert.equal(adapter.logs.filter(l => l.level === 'warn').length, 1, 'one warning, no spam');

    online = true;
    await adapter.readOnce([]);
    assert.deepEqual(adapter.states['info.connection'], { val: true, ack: true });
    assert.ok(adapter.logs.some(l => l.level === 'info' && /reachable again/.test(l.msg)));
    assert.equal(adapter.connected, true);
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
