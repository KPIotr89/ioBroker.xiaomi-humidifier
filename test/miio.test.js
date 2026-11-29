'use strict';

// Protocol unit tests - no network. The simulator at the end listens on
// 127.0.0.1 only and never talks to a real device.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const dgram = require('dgram');
const miio = require('../lib/miio');

// Dummy token used only by these tests - not a real device token.
const TOKEN_HEX = '00112233445566778899aabbccddeeff';
const TOKEN = Buffer.from(TOKEN_HEX, 'hex');
const md5 = b => crypto.createHash('md5').update(b).digest();

// Reference packet built with python-miio 0.5.12 (miio/protocol.py, Message.build)
// for device ID 0a1b2c3d, stamp 0x12345 and the payload below (python json.dumps
// spacing, NUL-terminated).
const PY_PAYLOAD = '{"id": 1, "method": "get_prop", "params": ["OnOff_State"]}\u0000';
const PY_PACKET =
    '21310060000000000a1b2c3d000123458f5b9b532ff7af40349e46a9015709f1' +
    '2a36b2b7afa85bd6a9f1ed82b485a3d68628cb0ba48901152cb9ce59f42b2925' +
    'd252fba02dfdaa9f1612eaa07c35c2e369b88b7c97f57e3b5cab46513a4b591b';

test('hello packet is 21 31 00 20 + 28 x ff', () => {
    assert.equal(miio.HELLO.length, 32);
    assert.equal(miio.HELLO.subarray(0, 4).toString('hex'), '21310020');
    assert.ok(miio.HELLO.subarray(4).every(b => b === 0xff));
});

test('key = MD5(token), IV = MD5(key + token)', () => {
    const { key, iv } = miio.keyIv(TOKEN);
    assert.deepEqual(key, md5(TOKEN));
    assert.deepEqual(iv, md5(Buffer.concat([ key, TOKEN ])));
});

test('AES-128-CBC round trip with PKCS#7 padding', () => {
    for (const len of [ 0, 1, 15, 16, 17, 100 ]) {
        const plain = crypto.randomBytes(len);
        const enc = miio.encrypt(plain, TOKEN);
        assert.equal(enc.length, (Math.floor(len / 16) + 1) * 16, `padded length for ${len}`);
        assert.deepEqual(miio.decrypt(enc, TOKEN), plain);
    }
});

test('packet is byte-identical to python-miio', () => {
    const packet = miio.buildPacket({
        token: TOKEN,
        deviceId: 0x0a1b2c3d,
        stamp: 0x12345,
        payload: Buffer.from(PY_PAYLOAD, 'utf8'),
    });
    assert.equal(packet.toString('hex'), PY_PACKET);
});

test('header fields and checksum', () => {
    const payload = { id: 7, method: 'get_prop', params: [ 'Humidity_Value' ] };
    const packet = miio.buildPacket({ token: TOKEN, deviceId: 0xdeadbeef, stamp: 4242, payload });
    const h = miio.parseHeader(packet);

    assert.equal(packet.readUInt16BE(0), 0x2131);
    assert.equal(h.length, packet.length);
    assert.equal(h.unknown, 0);
    assert.equal(h.deviceId, 0xdeadbeef);
    assert.equal(h.stamp, 4242);

    const withToken = Buffer.from(packet.subarray(0, 32));
    TOKEN.copy(withToken, 16);
    const expected = md5(Buffer.concat([ withToken, packet.subarray(32) ]));
    assert.deepEqual(h.checksum, expected);

    // payload = JSON + NUL, like python-miio
    const plain = miio.decrypt(packet.subarray(32), TOKEN);
    assert.equal(plain[plain.length - 1], 0);
    assert.deepEqual(miio.parsePacket(packet, TOKEN).payload, payload);
});

test('wrong token is reported as TOKEN, not as garbage', () => {
    const packet = miio.buildPacket({ token: TOKEN, deviceId: 1, stamp: 1, payload: { id: 1, result: [ 'ok' ] } });
    const other = Buffer.from('ffeeddccbbaa99887766554433221100', 'hex');
    assert.throws(() => miio.parsePacket(packet, other), e => e.code === 'TOKEN');
});

test('token validation', () => {
    assert.ok(miio.isValidToken(TOKEN_HEX));
    assert.ok(miio.isValidToken(TOKEN_HEX.toUpperCase()));
    assert.ok(!miio.isValidToken(TOKEN_HEX.slice(1)));
    assert.ok(!miio.isValidToken('zz112233445566778899aabbccddeeff'));
    assert.throws(() => miio.tokenToBuffer('abc'), e => e.code === 'ARG');
});

test('payload decoder strips trailing NUL and tolerates ",," quirk', () => {
    assert.deepEqual(miio.decodePayload(Buffer.from('{"id":1,"result":[1]}\u0000\u0000')), { id: 1, result: [ 1 ] });
    assert.deepEqual(miio.decodePayload(Buffer.from('{"id":1,,"result":[1]}')), { id: 1, result: [ 1 ] });
    assert.throws(() => miio.decodePayload(Buffer.from('nope')), e => e.code === 'DECODE');
});

// ------------------------------------------------------------- loopback simulator

function startFakeDevice({ deviceId = 0x01020304, dropFirst = 0, handler }) {
    return new Promise(resolve => {
        const server = dgram.createSocket('udp4');
        const seen = { hello: 0, requests: [] };
        let toDrop = dropFirst;
        server.on('message', (msg, rinfo) => {
            if (msg.length === 32) {
                seen.hello++;
                const reply = Buffer.alloc(32, 0xff);
                reply.writeUInt16BE(0x2131, 0);
                reply.writeUInt16BE(32, 2);
                reply.writeUInt32BE(0, 4);
                reply.writeUInt32BE(deviceId, 8);
                reply.writeUInt32BE(1000, 12);
                server.send(reply, rinfo.port, rinfo.address);
                return;
            }
            const req = miio.parsePacket(msg, TOKEN);
            seen.requests.push({ ...req.payload, stamp: req.stamp, deviceId: req.deviceId });
            if (toDrop > 0) {
                toDrop--;
                return; // simulate packet loss
            }
            const body = { id: req.payload.id, ...handler(req.payload) };
            const out = miio.buildPacket({ token: TOKEN, deviceId, stamp: 1001, payload: body });
            server.send(out, rinfo.port, rinfo.address);
        });
        server.bind(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen }));
    });
}

test('client: hello, request, response on loopback', async () => {
    const { server, port, seen } = await startFakeDevice({ handler: p => ({ result: [ p.params[0] === 'OnOff_State' ? 1 : 0 ] }) });
    const dev = new miio.MiioDevice({ ip: '127.0.0.1', port, token: TOKEN_HEX, timeout: 300 });
    try {
        assert.deepEqual(await dev.send('get_prop', [ 'OnOff_State' ]), [ 1 ]);
        assert.deepEqual(await dev.send('get_prop', [ 'Led_State' ]), [ 0 ]);
        assert.equal(seen.hello, 1);
        assert.equal(seen.requests[0].deviceId, 0x01020304);
        assert.ok(seen.requests[0].stamp > 1000, 'stamp derived from hello');
        assert.ok(seen.requests[1].id > seen.requests[0].id, 'ids increase');
    } finally {
        dev.close();
        server.close();
    }
});

test('client: retries with a new hello after a lost reply', async () => {
    const { server, port, seen } = await startFakeDevice({ dropFirst: 2, handler: () => ({ result: [ 'ok' ] }) });
    const dev = new miio.MiioDevice({ ip: '127.0.0.1', port, token: TOKEN_HEX, timeout: 200, retries: 2 });
    try {
        assert.deepEqual(await dev.send('Set_OnOff', [ 1 ]), [ 'ok' ]);
        assert.equal(seen.requests.length, 3);
        assert.equal(seen.hello, 3, 'hello repeated after each failure');
    } finally {
        dev.close();
        server.close();
    }
});

test('client: gives up after 1 + 2 attempts with TIMEOUT', async () => {
    const { server, port, seen } = await startFakeDevice({ dropFirst: 99, handler: () => ({ result: [] }) });
    const dev = new miio.MiioDevice({ ip: '127.0.0.1', port, token: TOKEN_HEX, timeout: 150, retries: 2 });
    try {
        await assert.rejects(dev.send('get_prop', [ 'x' ]), e => e.code === 'TIMEOUT');
        assert.equal(seen.requests.length, 3);
    } finally {
        dev.close();
        server.close();
    }
});

test('client: device error is not retried', async () => {
    const { server, port, seen } = await startFakeDevice({
        handler: () => ({ error: { code: -5001, message: 'command error' } }),
    });
    const dev = new miio.MiioDevice({ ip: '127.0.0.1', port, token: TOKEN_HEX, timeout: 300 });
    try {
        await assert.rejects(dev.send('get_prop', [ 'x' ]), e => e.code === 'DEVICE' && e.deviceCode === -5001);
        assert.equal(seen.requests.length, 1);
    } finally {
        dev.close();
        server.close();
    }
});

// ------------------------------------------------------------- token masking in logs

// Fake value standing in for the token a device returns in miIO.info.
const INFO_TOKEN = 'cafebabe0000111122223333deadbeef';
const INFO_REPLY = {
    life: 1234,
    model: 'deerma.humidifier.jsq5',
    token: INFO_TOKEN,
    fw_ver: '2.1.3_0024',
    ap: { ssid: 'home', bssid: 'AA:BB:CC:DD:EE:FF', rssi: -50 },
    netif: { localIp: '192.168.0.150' },
};

test('redact masks every key containing "token", nested and case-insensitive, without mutating', () => {
    const input = { result: { ...INFO_REPLY, nested: [ { Token: 'x' }, { miio_token: 'y' } ] } };
    const out = miio.redact(input);
    assert.equal(out.result.token, '***');
    assert.equal(out.result.nested[0].Token, '***');
    assert.equal(out.result.nested[1].miio_token, '***');
    assert.equal(out.result.model, 'deerma.humidifier.jsq5');
    assert.equal(input.result.token, INFO_TOKEN, 'original object untouched');
    assert.ok(!miio.logJson(input).includes(INFO_TOKEN));
});

test('redactText masks the token in broken JSON (DECODE error message)', () => {
    const broken = `{"id":5,"result":{"model":"x","token":"${INFO_TOKEN}","fw_ver":`;
    const out = miio.redactText(broken);
    assert.ok(!out.includes(INFO_TOKEN));
    assert.ok(out.includes('"token":"***"'));
    assert.throws(
        () => miio.decodePayload(Buffer.from(broken)),
        e => e.code === 'DECODE' && !e.message.includes(INFO_TOKEN),
    );
});

test('client: debug log of miIO.info never contains the token', async () => {
    const { server, port } = await startFakeDevice({ handler: () => ({ result: INFO_REPLY }) });
    const lines = [];
    const log = { debug: m => lines.push(m) };
    const dev = new miio.MiioDevice({ ip: '127.0.0.1', port, token: TOKEN_HEX, timeout: 300, log });
    try {
        const info = await dev.send('miIO.info', []);
        assert.equal(info.model, 'deerma.humidifier.jsq5');
        const reply = lines.find(l => l.startsWith('miIO <<'));
        assert.ok(reply, 'reply was logged');
        assert.ok(reply.includes('"token":"***"'), reply);
        for (const line of lines) {
            assert.ok(!line.includes(INFO_TOKEN), `token leaked: ${line}`);
            assert.ok(!line.includes(TOKEN_HEX), `configured token leaked: ${line}`);
        }
    } finally {
        dev.close();
        server.close();
    }
});
