// WebSocket client over a named pipe or TCP, text messages only.
//
// The handshake is not hand-written: http.request({ socketPath | host+port })
// emits 'upgrade' on 101, which hands back the raw socket. Only RFC 6455 frame
// framing is implemented here, plus ping/pong and close.
//
// The connection token travels in the upgrade query string (?tkn=), which the
// live host requires; no other presentation is accepted (verified 2026-11-28).
// Errors are built from codes only — a Node message could carry the request
// path, and the request path carries the token.

import http from 'node:http';
import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

class FrameReader {
  #buf = Buffer.alloc(0);
  #fragOpcode = null;
  #fragParts = [];
  #fragBytes = 0;

  push(chunk) {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    const frames = [];
    for (;;) {
      if (this.#buf.length < 2) break;
      const b0 = this.#buf[0];
      const b1 = this.#buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.#buf.length < 4) break;
        len = this.#buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.#buf.length < 10) break;
        const big = this.#buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE_BYTES)) throw new Error('websocket frame exceeds message cap');
        len = Number(big);
        offset = 10;
      }
      let maskKey = null;
      if (masked) {
        if (this.#buf.length < offset + 4) break;
        maskKey = this.#buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.#buf.length < offset + len) break;
      let payload = this.#buf.subarray(offset, offset + len);
      if (masked) {
        const unmasked = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ maskKey[i & 3];
        payload = unmasked;
      }
      this.#buf = this.#buf.subarray(offset + len);
      frames.push({ fin, opcode, payload });
    }
    return frames;
  }
}

function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const mask = crypto.randomBytes(4);
  let header;
  if (body.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | body.length;
  } else if (body.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  header[0] = 0x80 | opcode;
  const masked = Buffer.alloc(body.length);
  for (let i = 0; i < body.length; i += 1) masked[i] = body[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

export class WsSocket {
  #socket;
  #reader = new FrameReader();
  #fragment = null;
  #fragmentBytes = 0;
  #closed = false;

  onText = () => {};
  onClose = () => {};

  constructor(socket, head) {
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.#ingest(chunk));
    socket.on('close', () => this.#markClosed('socket closed'));
    socket.on('error', (e) => this.#markClosed(e.code || 'socket error'));
    if (head && head.length) this.#ingest(head);
  }

  get closed() {
    return this.#closed;
  }

  #markClosed(reason) {
    if (this.#closed) return;
    this.#closed = true;
    this.onClose(reason);
  }

  #ingest(chunk) {
    let frames;
    try {
      frames = this.#reader.push(chunk);
    } catch (e) {
      this.#markClosed('frame error: ' + e.message);
      this.#socket.destroy();
      return;
    }
    for (const frame of frames) {
      if (frame.opcode === 0x8) {
        this.#markClosed('peer close');
        this.#socket.end();
        return;
      }
      if (frame.opcode === 0x9) {
        this.#write(encodeFrame(0xa, frame.payload));
        continue;
      }
      if (frame.opcode === 0xa) continue;
      if (frame.opcode === 0x1 || frame.opcode === 0x2 || frame.opcode === 0x0) {
        if (frame.opcode !== 0x0) {
          this.#fragment = { opcode: frame.opcode, parts: [] };
          this.#fragmentBytes = 0;
        }
        if (!this.#fragment) {
          this.#markClosed('continuation frame without a start frame');
          this.#socket.destroy();
          return;
        }
        this.#fragmentBytes += frame.payload.length;
        if (this.#fragmentBytes > MAX_MESSAGE_BYTES) {
          this.#markClosed('websocket message exceeds cap');
          this.#socket.destroy();
          return;
        }
        this.#fragment.parts.push(frame.payload);
        if (frame.fin) {
          const complete = Buffer.concat(this.#fragment.parts).toString('utf8');
          const opcode = this.#fragment.opcode;
          this.#fragment = null;
          this.#fragmentBytes = 0;
          if (opcode === 0x1) this.onText(complete);
        }
        continue;
      }
      this.#markClosed(`unsupported opcode 0x${frame.opcode.toString(16)}`);
      this.#socket.destroy();
      return;
    }
  }

  #write(buffer) {
    if (this.#closed) return;
    this.#socket.write(buffer);
  }

  sendText(text) {
    if (this.#closed) throw new Error('AHP connection is closed');
    this.#write(encodeFrame(0x1, text));
  }

  close() {
    if (this.#closed) {
      this.#socket.destroy();
      return;
    }
    this.#closed = true;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(1000, 0);
    try {
      this.#socket.write(encodeFrame(0x8, body));
      this.#socket.end();
    } catch {
      /* peer already gone */
    }
    const timer = setTimeout(() => this.#socket.destroy(), 250);
    timer.unref?.();
  }
}

export function openSocket({ transport, token, timeoutMs = 2000 }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expected = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const requestPath = '/?tkn=' + encodeURIComponent(token);
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
    };

    const options =
      transport.kind === 'pipe'
        ? { socketPath: transport.path, path: requestPath, method: 'GET', agent: false, headers }
        : { host: transport.host, port: transport.port, path: requestPath, method: 'GET', agent: false, headers };

    const req = http.request(options);
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      req.destroy();
      finish(reject, new Error(`websocket upgrade timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    req.on('upgrade', (res, socket, head) => {
      if (res.headers['sec-websocket-accept'] !== expected) {
        socket.destroy();
        finish(reject, new Error('websocket upgrade returned a mismatched Sec-WebSocket-Accept'));
        return;
      }
      finish(resolve, new WsSocket(socket, head));
    });

    req.on('response', (res) => {
      res.resume();
      finish(reject, new Error(`websocket upgrade refused: HTTP ${res.statusCode}`));
    });

    req.on('error', (e) => {
      finish(reject, new Error(`websocket upgrade failed: ${e.code || 'socket error'}`));
    });

    req.end();
  });
}
