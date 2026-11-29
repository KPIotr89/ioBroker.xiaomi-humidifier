'use strict';

/**
 * Minimal miIO (Xiaomi LAN) protocol client: UDP 54321, AES-128-CBC.
 * Dependency-free - only dgram + crypto from Node core.
 *
 * Packet layout (32-byte header, big endian):
 *   0-1   magic 0x2131
 *   2-3   total length (header + encrypted payload)
 *   4-7   unknown, 0x00000000 (0xffffffff in hello)
 *   8-11  device ID
 *   12-15 stamp (device uptime-ish seconds)
 *   16-31 checksum = MD5(header[0..15] + token + encrypted payload)
 *         (in a hello reply the device puts its token or 0xff.. here)
 *
 * The token is never logged - not even at debug level.
 */

const dgram = require('dgram');
const crypto = require('crypto');

const PORT = 54321;
const MAGIC = 0x2131;
const HEADER_LEN = 32;
const HELLO = Buffer.from(`21310020${'ff'.repeat(28)}`, 'hex');
const HANDSHAKE_MAX_AGE = 60000; // re-hello when the last one is older than this

/** code: TIMEOUT | DEVICE | TOKEN | DECODE | NET | ARG */
class MiioError extends Error {
    constructor(message, code, deviceCode) {
        super(message);
        this.name = 'MiioError';
        this.code = code;
        if (deviceCode !== undefined) {
            this.deviceCode = deviceCode;
        }
    }
}

// ----------------------------------------------------------------- crypto

function md5(...parts) {
    const hash = crypto.createHash('md5');
    for (const part of parts) {
        hash.update(part);
    }
    return hash.digest();
}

function isValidToken(token) {
    return typeof token === 'string' && /^[0-9a-fA-F]{32}$/.test(token.trim());
}

/** @param {string|Buffer} token 32 hex chars or 16 bytes */
function tokenToBuffer(token) {
    if (Buffer.isBuffer(token)) {
        if (token.length !== 16) {
            throw new MiioError('token must be 16 bytes', 'ARG');
        }
        return token;
    }
    if (!isValidToken(token)) {
        throw new MiioError('token must be 32 hex characters', 'ARG');
    }
    return Buffer.from(token.trim(), 'hex');
}

function keyIv(token) {
    const key = md5(token);
    const iv = md5(key, token);
    return { key, iv };
}

function encrypt(plain, token) {
    const { key, iv } = keyIv(token);
    const cipher = crypto.createCipheriv('aes-128-cbc', key, iv); // PKCS#7 padding by default
    return Buffer.concat([ cipher.update(plain), cipher.final() ]);
}

function decrypt(data, token) {
    const { key, iv } = keyIv(token);
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
    return Buffer.concat([ decipher.update(data), decipher.final() ]);
}

// ----------------------------------------------------------------- log masking

const MASK = '***';
const SECRET_KEY = /token/i; // miIO.info returns the device token in plain text

/** Deep copy with every value under a key containing "token" replaced by ***. */
function redact(value) {
    if (Array.isArray(value)) {
        return value.map(redact);
    }
    if (value && typeof value === 'object') {
        const out = {};
        for (const [ key, val ] of Object.entries(value)) {
            out[key] = SECRET_KEY.test(key) ? MASK : redact(val);
        }
        return out;
    }
    return value;
}

/** Same for raw (possibly broken) JSON text, e.g. in a DECODE error message. */
function redactText(text) {
    return String(text).replace(/("[^"]*token[^"]*"\s*:\s*)("(?:[^"\\]|\\.)*"|[^,}\]]*)/gi, `$1"${MASK}"`);
}

/** JSON for log lines - always masked. */
function logJson(value) {
    return JSON.stringify(redact(value));
}

// ----------------------------------------------------------------- packets

/**
 * Build a request packet.
 * @param {{token: Buffer, deviceId: number, stamp: number, payload: object|Buffer}} p
 *   payload: object (serialised as JSON + NUL, like python-miio) or ready plaintext bytes
 */
function buildPacket({ token, deviceId, stamp, payload }) {
    const plain = Buffer.isBuffer(payload)
        ? payload
        : Buffer.concat([ Buffer.from(JSON.stringify(payload), 'utf8'), Buffer.from([ 0 ]) ]);
    const data = encrypt(plain, token);

    const header = Buffer.alloc(HEADER_LEN);
    header.writeUInt16BE(MAGIC, 0);
    header.writeUInt16BE(HEADER_LEN + data.length, 2);
    header.writeUInt32BE(0, 4);
    header.writeUInt32BE(deviceId >>> 0, 8);
    header.writeUInt32BE(stamp >>> 0, 12);
    // checksum over header with the token in the checksum field, plus payload
    token.copy(header, 16);
    md5(header, data).copy(header, 16);

    return Buffer.concat([ header, data ]);
}

/** Parse just the header - used for hello replies (no payload). */
function parseHeader(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < HEADER_LEN || buf.readUInt16BE(0) !== MAGIC) {
        throw new MiioError('not a miIO packet', 'DECODE');
    }
    return {
        length: buf.readUInt16BE(2),
        unknown: buf.readUInt32BE(4),
        deviceId: buf.readUInt32BE(8),
        stamp: buf.readUInt32BE(12),
        checksum: buf.subarray(16, 32),
    };
}

/**
 * Parse and decrypt a reply. Throws TOKEN when the checksum does not match
 * (wrong token) and DECODE when the payload is not JSON.
 */
function parsePacket(buf, token) {
    const header = parseHeader(buf);
    const data = buf.subarray(HEADER_LEN, header.length);
    if (!data.length) {
        return { ...header, payload: null };
    }
    const check = Buffer.from(buf.subarray(0, HEADER_LEN));
    token.copy(check, 16);
    if (!md5(check, data).equals(header.checksum)) {
        throw new MiioError('checksum mismatch - wrong token?', 'TOKEN');
    }
    let plain;
    try {
        plain = decrypt(data, token);
    } catch (e) {
        throw new MiioError('payload cannot be decrypted - wrong token?', 'TOKEN');
    }
    return { ...header, payload: decodePayload(plain) };
}

function decodePayload(plain) {
    let text = plain.toString('utf8');
    const nul = text.indexOf('\u0000');
    if (nul >= 0) {
        text = text.slice(0, nul);
    }
    try {
        return JSON.parse(text);
    } catch (e) {
        // known firmware quirk: a doubled comma in otherwise valid JSON
        try {
            return JSON.parse(text.replace(/,,+/g, ','));
        } catch (e2) {
            throw new MiioError(`reply is not JSON: ${redactText(text).slice(0, 120)}`, 'DECODE');
        }
    }
}

// ----------------------------------------------------------------- client

class MiioDevice {
    /**
     * @param {{ip: string, token: string, timeout?: number, retries?: number, port?: number, log?: object}} options
     */
    constructor(options) {
        this.ip = options.ip;
        this.port = options.port || PORT;
        this.timeout = options.timeout || 5000;
        this.retries = options.retries === undefined ? 2 : options.retries;
        this.log = options.log || { debug() {} };
        this._token = tokenToBuffer(options.token);

        this._id = Math.floor(Math.random() * 1000) + 1;
        this._handshake = null; // { deviceId, stamp, at }
        this._socket = null;
        this._waiter = null;
        this._chain = Promise.resolve();
        this._closed = false;
    }

    get deviceId() {
        return this._handshake ? this._handshake.deviceId : null;
    }

    close() {
        this._closed = true;
        if (this._waiter) {
            this._waiter.reject(new MiioError('client closed', 'NET'));
        }
        if (this._socket) {
            try {
                this._socket.close();
            } catch (e) {
                // already closed
            }
            this._socket = null;
        }
    }

    /** Send a command, serialised with every other call. Resolves with payload.result. */
    send(method, params = []) {
        const run = () => this._sendWithRetry(method, params);
        const result = this._chain.then(run, run);
        this._chain = result.catch(() => undefined);
        return result;
    }

    async _sendWithRetry(method, params) {
        let lastError;
        for (let attempt = 0; attempt <= this.retries; attempt++) {
            if (this._closed) {
                throw new MiioError('client closed', 'NET');
            }
            try {
                if (!this._handshake || Date.now() - this._handshake.at > HANDSHAKE_MAX_AGE) {
                    await this.hello();
                }
                return await this._request(method, params);
            } catch (e) {
                lastError = e;
                // An error answered by the device itself will not change on retry,
                // neither will a wrong token.
                if (e.code === 'DEVICE' || e.code === 'TOKEN' || e.code === 'ARG') {
                    throw e;
                }
                this.log.debug(`miIO ${method} attempt ${attempt + 1} failed: ${e.message}`);
                this._handshake = null; // force a new hello
                this._id += 100; // python-miio does the same to skip ids the device may have seen
            }
        }
        throw lastError;
    }

    /** Handshake: learn device ID and stamp. */
    async hello() {
        const reply = await this._exchange(HELLO, buf => buf.length === HEADER_LEN);
        const header = parseHeader(reply);
        this._handshake = { deviceId: header.deviceId, stamp: header.stamp, at: Date.now() };
        this.log.debug(`miIO hello: device ${header.deviceId.toString(16)}, stamp ${header.stamp}`);
        return { deviceId: header.deviceId, stamp: header.stamp };
    }

    _nextStamp() {
        const hs = this._handshake;
        return hs.stamp + Math.floor((Date.now() - hs.at) / 1000) + 1;
    }

    async _request(method, params) {
        this._id = this._id >= 0x7fffff00 ? 1 : this._id + 1;
        const id = this._id;
        const payload = { id, method, params };
        const packet = buildPacket({
            token: this._token,
            deviceId: this._handshake.deviceId,
            stamp: this._nextStamp(),
            payload,
        });
        this.log.debug(`miIO >> ${logJson(payload)}`);

        let reply;
        const raw = await this._exchange(packet, buf => {
            if (buf.length <= HEADER_LEN) {
                return false; // late hello reply
            }
            const parsed = parsePacket(buf, this._token);
            if (parsed.payload && parsed.payload.id !== undefined && parsed.payload.id !== id) {
                this.log.debug(`miIO ignoring stale reply id ${parsed.payload.id} (want ${id})`);
                return false;
            }
            reply = parsed;
            return true;
        });
        if (!reply) {
            reply = parsePacket(raw, this._token);
        }
        // keep the device clock in sync
        this._handshake.stamp = reply.stamp;
        this._handshake.at = Date.now();

        const body = reply.payload;
        this.log.debug(`miIO << ${logJson(body)}`);
        if (!body) {
            throw new MiioError(`empty reply to ${method}`, 'DECODE');
        }
        if (body.error) {
            const code = body.error.code;
            const msg = body.error.message || logJson(body.error);
            throw new MiioError(`device rejected ${method}: ${msg} (code ${code})`, 'DEVICE', code);
        }
        return body.result !== undefined ? body.result : body;
    }

    _ensureSocket() {
        if (this._socket) {
            return this._socket;
        }
        const socket = dgram.createSocket('udp4');
        socket.on('message', (msg, rinfo) => {
            if (rinfo.address !== this.ip || !this._waiter) {
                return;
            }
            const waiter = this._waiter;
            try {
                if (waiter.accept(msg)) {
                    waiter.resolve(msg);
                }
            } catch (e) {
                waiter.reject(e);
            }
        });
        socket.on('error', err => {
            if (this._waiter) {
                this._waiter.reject(new MiioError(`socket error: ${err.message}`, 'NET'));
            }
            try {
                socket.close();
            } catch (e) {
                // ignore
            }
            if (this._socket === socket) {
                this._socket = null;
            }
        });
        socket.unref();
        this._socket = socket;
        return socket;
    }

    /** Send one datagram and wait for the first reply accepted by `accept`. */
    _exchange(packet, accept) {
        return new Promise((resolve, reject) => {
            const socket = this._ensureSocket();
            const timer = setTimeout(() => {
                done();
                reject(new MiioError(`no reply from ${this.ip} within ${this.timeout} ms`, 'TIMEOUT'));
            }, this.timeout);
            const done = () => {
                clearTimeout(timer);
                this._waiter = null;
            };
            this._waiter = {
                accept,
                resolve: msg => {
                    done();
                    resolve(msg);
                },
                reject: err => {
                    done();
                    reject(err);
                },
            };
            socket.send(packet, this.port, this.ip, err => {
                if (err && this._waiter) {
                    this._waiter.reject(new MiioError(`send failed: ${err.message}`, 'NET'));
                }
            });
        });
    }
}

module.exports = {
    MiioDevice,
    MiioError,
    HELLO,
    PORT,
    isValidToken,
    tokenToBuffer,
    keyIv,
    encrypt,
    decrypt,
    buildPacket,
    parseHeader,
    parsePacket,
    decodePayload,
    redact,
    redactText,
    logJson,
};
