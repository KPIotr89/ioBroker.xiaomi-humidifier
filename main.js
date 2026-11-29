'use strict';

const utils = require('@iobroker/adapter-core');
const { MiioDevice, isValidToken } = require('./lib/miio');
const { Humidifier, toTarget } = require('./lib/humidifier');
const { OBJECTS, WRITABLE, STATE_KEYS } = require('./lib/objects');

const MIN_INTERVAL = 10;
const DEFAULT_INTERVAL = 30;

class XiaomiHumidifier extends utils.Adapter {
    constructor(options) {
        super({ ...options, name: 'xiaomi-humidifier' });

        this.device = null;
        this.humidifier = null;
        this.pollTimer = null;
        this.unloaded = false;
        // Not "connected": utils.Adapter already owns that property (js-controller DB link).
        this.deviceOnline = null; // null = unknown yet, so the first failure is logged
        this.infoDone = false;
        this.lastError = '';
        this.readChain = Promise.resolve();

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    // ------------------------------------------------------------------ setup

    async onReady() {
        await this.createObjects();
        await this.setStateAsync('info.connection', { val: false, ack: true });

        const ip = (this.config.ip || '').trim();
        const token = (this.config.token || '').trim();
        if (!ip) {
            this.log.error('No device IP address configured - stopping.');
            return;
        }
        if (!isValidToken(token)) {
            // never print the value itself
            this.log.error(`Token must be 32 hex characters (configured: ${token.length} characters) - stopping.`);
            return;
        }

        this.interval = Math.max(MIN_INTERVAL, Number(this.config.interval) || DEFAULT_INTERVAL) * 1000;
        this.device = new MiioDevice({ ip, token, timeout: 5000, retries: 2, log: this.log });
        this.humidifier = new Humidifier(this.device, this.log);

        for (const key of Object.keys(WRITABLE)) {
            this.subscribeStates(key);
        }
        this.log.info(`Polling Xiaomi humidifier at ${ip} every ${this.interval / 1000} s`);
        this.poll();
    }

    async createObjects() {
        for (const obj of OBJECTS) {
            await this.setObjectNotExistsAsync(obj._id, { type: obj.type, common: obj.common, native: obj.native });
        }
    }

    // ---------------------------------------------------------------- polling

    schedulePoll() {
        if (this.unloaded) {
            return;
        }
        if (this.pollTimer) {
            this.clearTimeout(this.pollTimer);
        }
        this.pollTimer = this.setTimeout(() => this.poll(), this.interval);
    }

    async poll() {
        await this.refresh();
        this.schedulePoll();
    }

    /** One read cycle; concurrent callers share the queue so reads never overlap. */
    refresh(forceKeys = []) {
        const run = () => this.readOnce(forceKeys);
        this.readChain = this.readChain.then(run, run);
        return this.readChain;
    }

    async readOnce(forceKeys) {
        if (this.unloaded || !this.humidifier) {
            return;
        }
        try {
            if (!this.infoDone) {
                await this.readInfo();
            }
            const state = await this.humidifier.read();
            await this.publish(state, forceKeys);
            await this.setConnected(true);
            this.lastError = '';
        } catch (e) {
            await this.handleError(e);
        }
    }

    async readInfo() {
        try {
            const info = await this.humidifier.info();
            const model = info.model || '';
            const firmware = info.fw_ver || '';
            await this.setStateAsync('info.model', { val: model, ack: true });
            await this.setStateAsync('info.firmware', { val: firmware, ack: true });
            this.log.info(`Device model ${model || 'unknown'}, firmware ${firmware || 'unknown'}`);
            if (model && !/^deerma\.humidifier\./.test(model)) {
                this.log.warn(`Model ${model} is not a Deerma humidifier - the property set may not fit`);
            }
            this.infoDone = true;
        } catch (e) {
            if (e.code !== 'DEVICE') {
                throw e; // offline or wrong token - handled by the poll
            }
            this.log.warn(`miIO.info rejected by the device: ${e.message}`);
            this.infoDone = true;
        }
    }

    async publish(state, forceKeys) {
        for (const key of STATE_KEYS) {
            const val = state[key];
            if (val === undefined) {
                continue;
            }
            if (forceKeys.includes(key)) {
                // a command was written with ack=false - confirm it even if the value did not change
                await this.setStateAsync(key, { val, ack: true });
            } else {
                await this.setStateChangedAsync(key, { val, ack: true });
            }
        }
        await this.setStateChangedAsync('info.protocol', { val: this.humidifier.protocol || '', ack: true });
        await this.setStateAsync('last_update', { val: Math.round(Date.now() / 1000), ack: true });
    }

    async setConnected(online) {
        if (this.deviceOnline === online) {
            return;
        }
        if (online && this.deviceOnline === false) {
            this.log.info('Humidifier reachable again');
        }
        this.deviceOnline = online;
        await this.setStateAsync('info.connection', { val: online, ack: true });
    }

    async handleError(e) {
        const wasOnline = this.deviceOnline;
        // A device-level error means it answered - it is reachable, the request is the problem.
        await this.setConnected(e.code === 'DEVICE');

        const msg = `${e.code || 'ERR'}: ${e.message}`;
        let hint = '';
        if (e.code === 'TIMEOUT') {
            hint = ' - check IP, Wi-Fi and the token (a wrong token usually gets no reply at all)';
        } else if (e.code === 'TOKEN') {
            hint = ' - the token does not match this device';
        }
        // warn only when something changes, otherwise debug - no spam every interval
        const changed = wasOnline !== this.deviceOnline || msg !== this.lastError;
        this.log[changed ? 'warn' : 'debug'](`Read failed (${msg})${hint}`);
        this.lastError = msg;
    }

    // --------------------------------------------------------------- commands

    async onStateChange(id, state) {
        if (!state || state.ack || !this.humidifier) {
            return;
        }
        const key = id.slice(this.namespace.length + 1);
        const setter = WRITABLE[key];
        if (!setter) {
            return;
        }
        try {
            if (!this.humidifier.protocol) {
                // first read not done yet - we do not know legacy vs MIoT
                await this.refresh();
            }
            if (key === 'target_humidity') {
                const clamped = toTarget(state.val, this.humidifier.targetMax);
                if (clamped !== Number(state.val)) {
                    this.log.info(`Target humidity ${state.val} clamped to ${clamped}`);
                }
            }
            await this.humidifier[setter](state.val);
            this.log.debug(`command ${key}=${state.val} accepted`);
        } catch (e) {
            this.log.warn(`Command ${key}=${state.val} failed: ${e.message}`);
        }
        // Read back immediately; ack=true carries what the device actually reports.
        await this.refresh([ key ]);
    }

    // ----------------------------------------------------------------- unload

    async onUnload(callback) {
        this.unloaded = true;
        try {
            if (this.pollTimer) {
                this.clearTimeout(this.pollTimer);
            }
            if (this.device) {
                this.device.close();
            }
            await this.setStateAsync('info.connection', { val: false, ack: true });
        } catch (e) {
            // nothing sensible left to do during shutdown
        }
        callback();
    }
}

if (require.main !== module) {
    module.exports = options => new XiaomiHumidifier(options);
} else {
    new XiaomiHumidifier();
}
