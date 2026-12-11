'use strict';

// Loopback miIO simulator shared by the tests. Listens on 127.0.0.1 only and
// never talks to a real device. The token is a dummy test value.

const dgram = require('dgram');
const miio = require('../lib/miio');

const TOKEN_HEX = '00112233445566778899aabbccddeeff';
const TOKEN = Buffer.from(TOKEN_HEX, 'hex');

/**
 * @param {object} opts
 * @param {number} [opts.deviceId]
 * @param {number} [opts.dropFirst] drop this many requests (packet loss)
 * @param {(payload: object) => object | null} opts.handler reply body ({result} or {error});
 *        return null to send nothing (device offline / packet lost)
 */
function startFakeDevice({ deviceId = 0x01020304, dropFirst = 0, handler }) {
    return new Promise(resolve => {
        const server = dgram.createSocket('udp4');
        const seen = { hello: 0, requests: [] };
        const state = { offline: false };
        let toDrop = dropFirst;
        server.on('message', (msg, rinfo) => {
            if (state.offline) {
                return; // unplugged: no hello, no reply
            }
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
            const answer = handler(req.payload);
            if (answer === null) {
                return;
            }
            const body = { id: req.payload.id, ...answer };
            const out = miio.buildPacket({ token: TOKEN, deviceId, stamp: 1001, payload: body });
            server.send(out, rinfo.port, rinfo.address);
        });
        server.bind(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen, state }));
    });
}

module.exports = { TOKEN_HEX, TOKEN, startFakeDevice };
