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

// MIoT get_properties reply as a jsq5 would send it (values made up, structure per spec)
const JSQ5_VALUES = {
    '2/1': true, '2/2': 0, '2/5': 4, '2/6': 55, '3/1': 43, '3/7': 22.5, '5/1': false, '6/1': true, '7/1': false, '7/2': false,
};

test('jsq5 uses MIoT directly - no get_prop at all', async () => {
    const dev = fakeDevice((method, params) => {
        if (method === 'get_properties') {
            return params.map(p => ({ ...p, code: 0, value: JSQ5_VALUES[`${p.siid}/${p.piid}`] }));
        }
        if (method === 'set_properties') {
            return params.map(p => ({ did: p.did, siid: p.siid, piid: p.piid, code: 0 }));
        }
        throw new Error(`unexpected ${method}`);
    });
    const h = new Humidifier(dev);
    h.model = 'deerma.humidifier.jsq5';
    const state = await h.read();
    assert.equal(h.protocol, 'miot');
    assert.deepEqual(
        dev.calls[0].params.map(p => `${p.siid}/${p.piid}`).sort(),
        Object.keys(JSQ5_VALUES).sort(),
        'all spec properties requested in one call',
    );
    assert.deepEqual(state, {
        power: true,
        fault: 0,
        mode: 4,
        target_humidity: 55,
        humidity: 43,
        temperature: 22.5,
        buzzer: false,
        led: true,
        no_water: false,
        tank_removed: false,
    });

    await h.setPower(false);
    await h.setMode(2);
    await h.setTargetHumidity(78); // 40-80 on MIoT
    await h.setTargetHumidity(95);
    await h.setLed(false);
    await h.setBuzzer(true);
    const sets = dev.calls.filter(c => c.method === 'set_properties').map(c => c.params[0]);
    assert.deepEqual(sets, [
        { did: 'power', siid: 2, piid: 1, value: false },
        { did: 'mode', siid: 2, piid: 5, value: 2 },
        { did: 'target_humidity', siid: 2, piid: 6, value: 78 },
        { did: 'target_humidity', siid: 2, piid: 6, value: 80 },
        { did: 'led', siid: 6, piid: 1, value: false },
        { did: 'buzzer', siid: 5, piid: 1, value: true },
    ]);
});

test('MIoT: property with error code stays undefined, rejected set is an error', async () => {
    const dev = fakeDevice((method, params) => {
        if (method === 'get_properties') {
            return params.map(p => (p.did === 'temperature' ? { ...p, code: -4001 } : { ...p, code: 0, value: 1 }));
        }
        return [ { code: -4004 } ];
    });
    const h = new Humidifier(dev);
    h.model = 'deerma.humidifier.jsq5';
    const state = await h.read();
    assert.equal(state.temperature, undefined);
    assert.equal(state.fault, 1);
    await assert.rejects(h.setLed(true), e => e.code === 'DEVICE' && e.deviceCode === -4004);
});

test('unknown model: readable error instead of a silent MIoT guess', async () => {
    const dev = fakeDevice(() => {
        throw new MiioError('device rejected get_prop: unknown (code -5001)', 'DEVICE', -5001);
    });
    const h = new Humidifier(dev);
    h.model = 'deerma.humidifier.jsq';
    await assert.rejects(h.read(), e => e.code === 'DEVICE' && /no MIoT table/.test(e.message));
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
