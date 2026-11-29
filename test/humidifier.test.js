'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MiioError } = require('../lib/miio');
const { Humidifier, LEGACY_PROPS, normalizeLegacy, toBool, toTarget } = require('../lib/humidifier');

// Response captured by python-miio for deerma.humidifier.mjjsq (docstring in airhumidifier_mjjsq.py)
const SAMPLE = {
    Humidifier_Gear: 4,
    Humidity_Value: 44,
    HumiSet_Value: 54,
    Led_State: 1,
    OnOff_State: 0,
    TemperatureValue: 21,
    TipSound_State: 1,
    waterstatus: 1,
    watertankstatus: 1,
};

function fakeDevice(handler) {
    const calls = [];
    return {
        calls,
        send: async (method, params) => {
            calls.push({ method, params });
            return handler(method, params);
        },
    };
}

test('legacy normalisation', () => {
    assert.deepEqual(normalizeLegacy(SAMPLE), {
        power: false,
        mode: 4,
        target_humidity: 54,
        humidity: 44,
        temperature: 21,
        led: true,
        buzzer: true,
        no_water: false,
        tank_removed: false,
    });
    const empty = normalizeLegacy({ ...SAMPLE, waterstatus: 0, watertankstatus: 0, OnOff_State: null });
    assert.equal(empty.no_water, true);
    assert.equal(empty.tank_removed, true);
    assert.equal(empty.power, undefined);
});

test('legacy read asks one property per get_prop', async () => {
    const dev = fakeDevice((method, params) => [ SAMPLE[params[0]] ]);
    const h = new Humidifier(dev);
    const state = await h.read();
    assert.equal(h.protocol, 'legacy');
    assert.equal(dev.calls.length, LEGACY_PROPS.length);
    assert.ok(dev.calls.every(c => c.method === 'get_prop' && c.params.length === 1));
    assert.equal(state.humidity, 44);
});

test('legacy commands', async () => {
    const dev = fakeDevice(() => [ 'ok' ]);
    const h = new Humidifier(dev);
    h.protocol = 'legacy';
    await h.setPower(true);
    await h.setPower('0');
    await h.setMode(3);
    await h.setTargetHumidity(55.4);
    await h.setTargetHumidity(90);
    await h.setLed(false);
    await h.setBuzzer('on');
    assert.deepEqual(dev.calls, [
        { method: 'Set_OnOff', params: [ 1 ] },
        { method: 'Set_OnOff', params: [ 0 ] },
        { method: 'Set_HumidifierGears', params: [ 3 ] },
        { method: 'Set_HumiValue', params: [ 55 ] },
        { method: 'Set_HumiValue', params: [ 70 ] },
        { method: 'SetLedState', params: [ 0 ] },
        { method: 'SetTipSound_Status', params: [ 1 ] },
    ]);
    await assert.rejects(h.setMode(5), e => e.code === 'ARG');
    await assert.rejects(h.setMode('x'), e => e.code === 'ARG');
});

test('falls back to MIoT for a known model when get_prop is rejected', async () => {
    const dev = fakeDevice((method, params) => {
        if (method === 'get_prop') {
            throw new MiioError('device rejected get_prop', 'DEVICE', -5001);
        }
        if (method === 'get_properties') {
            return params.map(p => ({ ...p, code: 0, value: p.did === 'mode' ? 2 : p.did === 'power' }));
        }
        return [ { code: 0 } ];
    });
    const h = new Humidifier(dev);
    h.model = 'deerma.humidifier.jsqs';
    const state = await h.read();
    assert.equal(h.protocol, 'miot');
    assert.equal(state.power, true);
    assert.equal(state.mode, 2);
    await h.setTargetHumidity(45);
    assert.deepEqual(dev.calls.at(-1), {
        method: 'set_properties',
        params: [ { did: 'target_humidity', siid: 2, piid: 6, value: 45 } ],
    });
});

test('unknown model: readable error instead of a silent MIoT guess', async () => {
    const dev = fakeDevice(() => {
        throw new MiioError('device rejected get_prop: unknown (code -5001)', 'DEVICE', -5001);
    });
    const h = new Humidifier(dev);
    h.model = 'deerma.humidifier.jsq';
    await assert.rejects(h.read(), e => e.code === 'DEVICE' && /no MIoT mapping/.test(e.message));
    assert.equal(h.protocol, null);
});

test('value coercion', () => {
    assert.equal(toBool('true'), true);
    assert.equal(toBool(0), false);
    assert.equal(toBool('OFF'), false);
    assert.throws(() => toBool('maybe'));
    assert.equal(toTarget(39), 40);
    assert.equal(toTarget('65'), 65);
});
