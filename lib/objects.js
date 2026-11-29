'use strict';

const { MODES, FAULTS, TARGET_MIN, TARGET_MAX } = require('./humidifier');

// Writable states -> Humidifier setter
const WRITABLE = {
    power: 'setPower',
    mode: 'setMode',
    target_humidity: 'setTargetHumidity',
    led: 'setLed',
    buzzer: 'setBuzzer',
};

// Order of states published after every read
const STATE_KEYS = [
    'power',
    'mode',
    'target_humidity',
    'humidity',
    'temperature',
    'led',
    'buzzer',
    'no_water',
    'tank_removed',
    'fault',
];

const state = (id, common) => ({ _id: id, type: 'state', common: { read: true, ...common }, native: {} });

const OBJECTS = [
    { _id: 'info', type: 'channel', common: { name: 'Information' }, native: {} },
    state('info.connection', {
        name: 'Device reachable',
        type: 'boolean',
        role: 'indicator.connected',
        write: false,
        def: false,
    }),
    state('info.model', { name: 'miIO model', type: 'string', role: 'info.name', write: false, def: '' }),
    state('info.firmware', { name: 'Firmware version', type: 'string', role: 'info.firmware', write: false, def: '' }),
    state('info.protocol', {
        name: 'Protocol in use (legacy / miot)',
        type: 'string',
        role: 'text',
        write: false,
        def: '',
    }),

    state('power', { name: 'Power', type: 'boolean', role: 'switch.power', write: true, def: false }),
    state('mode', {
        name: 'Mode',
        type: 'number',
        role: 'level.mode',
        write: true,
        min: 1,
        max: 4,
        states: { ...MODES },
        def: 1,
    }),
    state('target_humidity', {
        name: 'Target humidity',
        type: 'number',
        role: 'level.humidity',
        unit: '%',
        write: true,
        min: TARGET_MIN,
        max: TARGET_MAX,
        def: 50,
    }),
    state('humidity', { name: 'Humidity', type: 'number', role: 'value.humidity', unit: '%', write: false }),
    state('temperature', {
        name: 'Temperature',
        type: 'number',
        role: 'value.temperature',
        unit: '°C',
        write: false,
    }),
    state('led', { name: 'Display LED', type: 'boolean', role: 'switch.light', write: true, def: true }),
    state('buzzer', { name: 'Buzzer', type: 'boolean', role: 'switch', write: true, def: true }),
    state('no_water', { name: 'Water tank empty', type: 'boolean', role: 'indicator.alarm', write: false, def: false }),
    state('tank_removed', {
        name: 'Water tank removed',
        type: 'boolean',
        role: 'indicator.alarm',
        write: false,
        def: false,
    }),
    state('fault', {
        name: 'Fault (MIoT 2/2)',
        type: 'number',
        role: 'value',
        write: false,
        states: { ...FAULTS },
        def: 0,
    }),
    state('last_update', {
        name: 'Last successful read (unix, s)',
        type: 'number',
        role: 'value.time',
        unit: 's',
        write: false,
        def: 0,
    }),
];

module.exports = { OBJECTS, WRITABLE, STATE_KEYS };
