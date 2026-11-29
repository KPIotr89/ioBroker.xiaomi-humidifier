'use strict';

/**
 * Xiaomi Mi Smart Antibacterial Humidifier (Deerma, ZNJSQ01DEM).
 *
 * Legacy miIO properties - same as AirHumidifierMjjsq in python-miio, which
 * covers deerma.humidifier.mjjsq / jsq / jsq1. python-miio requests these one
 * property per call (max_properties=1), so we do the same.
 *
 * MIoT fallback (get_properties/set_properties) only for models with a known
 * siid/piid table - see MIOT_MAPPINGS.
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
const TARGET_MIN = 40;
const TARGET_MAX = 70;

// Source: python-miio airhumidifier_jsqs.py, spec
// urn:miot-spec-v2:device:humidifier:0000A00E:deerma-jsqs:2
const MIOT_JSQS = {
    power: { siid: 2, piid: 1 },
    mode: { siid: 2, piid: 5 }, // 1..3 levels, 4 auto
    target_humidity: { siid: 2, piid: 6 }, // 40..80
    humidity: { siid: 3, piid: 1 },
    temperature: { siid: 3, piid: 7 },
    buzzer: { siid: 5, piid: 1 },
    led: { siid: 6, piid: 1 },
    no_water: { siid: 7, piid: 1 }, // water_shortage_fault
    tank_removed: { siid: 7, piid: 2 }, // "tank_filed" - python-miio prints it as "water tank detached"
};

const MIOT_MAPPINGS = {
    'deerma.humidifier.jsqs': MIOT_JSQS,
    'deerma.humidifier.jsq5': MIOT_JSQS,
};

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

function toTarget(value) {
    const num = Math.round(Number(value));
    if (!Number.isFinite(num)) {
        throw new MiioError(`target humidity "${value}" is not a number`, 'ARG');
    }
    return Math.min(TARGET_MAX, Math.max(TARGET_MIN, num));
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
    for (const key of Object.keys(MIOT_JSQS)) {
        const v = values[key];
        if (v === undefined || v === null) {
            out[key] = undefined;
        } else if ([ 'power', 'led', 'buzzer', 'no_water', 'tank_removed' ].includes(key)) {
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

    async read() {
        if (this.protocol === 'miot') {
            return this.readMiot();
        }
        try {
            const state = await this.readLegacy();
            this.protocol = 'legacy';
            return state;
        } catch (e) {
            if (e.code !== 'DEVICE' || this.protocol === 'legacy') {
                throw e;
            }
            const mapping = MIOT_MAPPINGS[this.model];
            if (!mapping) {
                throw new MiioError(
                    `${e.message}; model "${this.model || 'unknown'}" has no MIoT mapping in this adapter - ` +
                        'please report the model and this message',
                    'DEVICE',
                    e.deviceCode,
                );
            }
            this.log.info(`Legacy get_prop rejected (${e.message}) - switching to MIoT for ${this.model}`);
            this.protocol = 'miot';
            return this.readMiot();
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
        const target = toTarget(value);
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
    MIOT_MAPPINGS,
    TARGET_MIN,
    TARGET_MAX,
    normalizeLegacy,
    normalizeMiot,
    toBool,
    toMode,
    toTarget,
};
