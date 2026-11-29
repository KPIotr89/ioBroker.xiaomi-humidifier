'use strict';

/**
 * Xiaomi Mi Smart Antibacterial Humidifier (Deerma).
 *
 * Protocol is chosen from the model reported by miIO.info:
 *  - MIoT (get_properties / set_properties, siid/piid) for models in
 *    MIOT_MAPPINGS - deerma.humidifier.jsq5 (spec deerma-jsq5:1) and jsqs,
 *  - legacy miIO (get_prop / Set_*) for everything else - same as
 *    AirHumidifierMjjsq in python-miio (mjjsq / jsq / jsq1), one property per
 *    get_prop call like python-miio (max_properties=1).
 */

const { MiioError } = require('./miio');

const LEGACY_PROPS = [
    'OnOff_State',
    'Humidifier_Gear',
    'HumiSet_Value',
    'Humidity_Value',
    'TemperatureValue',
    'Led_State',
    'TipSound_State',
    'waterstatus',
    'watertankstatus',
];

const MODES = { 1: 'Low', 2: 'Medium', 3: 'High', 4: 'Auto (target humidity)' };
const FAULTS = { 0: 'OK', 1: 'No water', 2: 'Water separation' };
const TARGET_MIN = 40;
const TARGET_MAX_LEGACY = 70;
const TARGET_MAX_MIOT = 80;
const TARGET_MAX = TARGET_MAX_MIOT; // object range; clamping is per protocol

// urn:miot-spec-v2:device:humidifier:0000A00E:deerma-jsq5:1 (same table as
// deerma-jsqs:2 in python-miio airhumidifier_jsqs.py)
const MIOT_DEERMA = {
    power: { siid: 2, piid: 1 }, // bool
    fault: { siid: 2, piid: 2 }, // 0 no fault, 1 no water, 2 water separation (tank off?)
    mode: { siid: 2, piid: 5 }, // 1..3 levels, 4 auto
    target_humidity: { siid: 2, piid: 6 }, // 40..80
    humidity: { siid: 3, piid: 1 },
    temperature: { siid: 3, piid: 7 },
    buzzer: { siid: 5, piid: 1 },
    led: { siid: 6, piid: 1 },
    no_water: { siid: 7, piid: 1 }, // water-shortage-fault
    tank_removed: { siid: 7, piid: 2 }, // "the-tank-filed" - python-miio shows it as "water tank detached"; to confirm live
};

const MIOT_MAPPINGS = {
    'deerma.humidifier.jsq5': MIOT_DEERMA,
    'deerma.humidifier.jsqs': MIOT_DEERMA,
};
const MIOT_BOOL = [ 'power', 'led', 'buzzer', 'no_water', 'tank_removed' ];

function toBool(value) {
    if (typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number') {
        return value !== 0;
    }
    const text = String(value).trim().toLowerCase();
    if ([ 'true', '1', 'on', 'yes' ].includes(text)) {
        return true;
    }
    if ([ 'false', '0', 'off', 'no' ].includes(text)) {
        return false;
    }
    throw new MiioError(`"${value}" is not a boolean`, 'ARG');
}

function toMode(value) {
    const mode = Number(value);
    if (!Number.isInteger(mode) || !MODES[mode]) {
        throw new MiioError(`mode "${value}" must be 1-4`, 'ARG');
    }
    return mode;
}

function toTarget(value, max = TARGET_MAX_LEGACY) {
    const num = Math.round(Number(value));
    if (!Number.isFinite(num)) {
        throw new MiioError(`target humidity "${value}" is not a number`, 'ARG');
    }
    return Math.min(max, Math.max(TARGET_MIN, num));
}

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const flag = (v, onValue) => (v === undefined || v === null ? undefined : v === onValue);

/** Legacy raw values -> normalised state. Missing values stay undefined. */
function normalizeLegacy(raw) {
    return {
        power: flag(raw.OnOff_State, 1),
        mode: num(raw.Humidifier_Gear),
        target_humidity: num(raw.HumiSet_Value),
        humidity: num(raw.Humidity_Value),
        temperature: num(raw.TemperatureValue),
        led: flag(raw.Led_State, 1),
        buzzer: flag(raw.TipSound_State, 1),
        // python-miio: 0 means "no water" / "tank detached"
        no_water: raw.waterstatus === undefined || raw.waterstatus === null ? undefined : raw.waterstatus === 0,
        tank_removed:
            raw.watertankstatus === undefined || raw.watertankstatus === null ? undefined : raw.watertankstatus === 0,
    };
}

function normalizeMiot(values) {
    const out = {};
    for (const key of Object.keys(MIOT_DEERMA)) {
        const v = values[key];
        if (v === undefined || v === null) {
            out[key] = undefined;
        } else if (MIOT_BOOL.includes(key)) {
            out[key] = !!v;
        } else {
            out[key] = num(v);
        }
    }
    return out;
}

class Humidifier {
    /**
     * @param {import('./miio').MiioDevice} device
     * @param {object} log
     */
    constructor(device, log) {
        this.device = device;
        this.log = log || { debug() {}, info() {}, warn() {} };
        this.model = null;
        this.protocol = null; // 'legacy' | 'miot'
    }

    async info() {
        const info = await this.device.send('miIO.info', []);
        if (info && info.model) {
            this.model = info.model;
        }
        return info || {};
    }

    /** Max target humidity accepted by the protocol in use. */
    get targetMax() {
        return this.protocol === 'miot' ? TARGET_MAX_MIOT : TARGET_MAX_LEGACY;
    }

    async read() {
        if (!this.protocol && MIOT_MAPPINGS[this.model]) {
            this.log.info(`Model ${this.model} - using MIoT get_properties/set_properties`);
            this.protocol = 'miot';
        }
        if (this.protocol === 'miot') {
            return this.readMiot();
        }
        try {
            const state = await this.readLegacy();
            this.protocol = 'legacy';
            return state;
        } catch (e) {
            if (e.code === 'DEVICE' && !this.protocol) {
                throw new MiioError(
                    `${e.message}; model "${this.model || 'unknown'}" has no MIoT table in this adapter - ` +
                        'please report the model and this message',
                    'DEVICE',
                    e.deviceCode,
                );
            }
            throw e;
        }
    }

    async readLegacy() {
        const raw = {};
        for (const prop of LEGACY_PROPS) {
            const result = await this.device.send('get_prop', [ prop ]);
            if (!Array.isArray(result)) {
                throw new MiioError(`unexpected get_prop reply for ${prop}: ${JSON.stringify(result)}`, 'DECODE');
            }
            raw[prop] = result[0];
        }
        this.lastRaw = raw;
        return normalizeLegacy(raw);
    }

    async readMiot() {
        const mapping = MIOT_MAPPINGS[this.model];
        const request = Object.entries(mapping).map(([ did, p ]) => ({ did, siid: p.siid, piid: p.piid }));
        const result = await this.device.send('get_properties', request);
        if (!Array.isArray(result)) {
            throw new MiioError(`unexpected get_properties reply: ${JSON.stringify(result)}`, 'DECODE');
        }
        const values = {};
        for (const item of result) {
            if (item && item.code === 0) {
                values[item.did] = item.value;
            }
        }
        this.lastRaw = values;
        return normalizeMiot(values);
    }

    async _setMiot(key, value) {
        const p = MIOT_MAPPINGS[this.model][key];
        const result = await this.device.send('set_properties', [ { did: key, siid: p.siid, piid: p.piid, value } ]);
        const item = Array.isArray(result) ? result[0] : null;
        if (item && item.code !== 0) {
            throw new MiioError(`device rejected ${key}=${value} (code ${item.code})`, 'DEVICE', item.code);
        }
        return result;
    }

    async _legacy(method, value) {
        const result = await this.device.send(method, [ value ]);
        // legacy devices answer ["ok"]
        if (Array.isArray(result) && result[0] !== 'ok') {
            this.log.debug(`${method}(${value}) answered ${JSON.stringify(result)}`);
        }
        return result;
    }

    async setPower(value) {
        const on = toBool(value);
        return this.protocol === 'miot' ? this._setMiot('power', on) : this._legacy('Set_OnOff', on ? 1 : 0);
    }

    async setMode(value) {
        const mode = toMode(value);
        return this.protocol === 'miot' ? this._setMiot('mode', mode) : this._legacy('Set_HumidifierGears', mode);
    }

    async setTargetHumidity(value) {
        const target = toTarget(value, this.targetMax);
        return this.protocol === 'miot'
            ? this._setMiot('target_humidity', target)
            : this._legacy('Set_HumiValue', target);
    }

    async setLed(value) {
        const on = toBool(value);
        return this.protocol === 'miot' ? this._setMiot('led', on) : this._legacy('SetLedState', on ? 1 : 0);
    }

    async setBuzzer(value) {
        const on = toBool(value);
        return this.protocol === 'miot' ? this._setMiot('buzzer', on) : this._legacy('SetTipSound_Status', on ? 1 : 0);
    }
}

module.exports = {
    Humidifier,
    LEGACY_PROPS,
    MODES,
    FAULTS,
    MIOT_MAPPINGS,
    TARGET_MIN,
    TARGET_MAX,
    TARGET_MAX_LEGACY,
    TARGET_MAX_MIOT,
    normalizeLegacy,
    normalizeMiot,
    toBool,
    toMode,
    toTarget,
};
