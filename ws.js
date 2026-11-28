/* 极小 WebSocket 服务端实现（RFC 6455），零第三方依赖。
 * 只实现游戏需要的部分：文本帧、分片、ping/pong、close。
 */
'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONT: 0x0, TEXT: 0x1, BIN: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };
const MAX_FRAME = 1 << 20;      // 单帧上限 1MB
const MAX_BUFFERED = 1 << 21;   // 发送积压上限 2MB

function encode(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeUInt32BE(Math.floor(len / 4294967296), 2);
    head.writeUInt32BE(len >>> 0, 6);
  }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, payload]);
}

class Conn extends EventEmitter {
  constructor(socket, request) {
    super();
    this.socket = socket;
    this.request = request;
    this.buf = Buffer.alloc(0);
    this.fragOp = 0;
    this.frags = [];
    this.alive = true;
    this.closed = false;
    this.remote = (request && request.socket && request.socket.remoteAddress) || '';
    this.setMaxListeners(32);

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 20000);
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._onClose());
    socket.on('error', () => this._onClose());
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;

    for (;;) {
      const n = this.buf.length;
      if (n < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;

      if (len === 126) {
        if (n < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (n < 10) return;
        const hi = this.buf.readUInt32BE(2);
        const lo = this.buf.readUInt32BE(6);
        len = hi * 4294967296 + lo;
        off = 10;
      }
      if (len > MAX_FRAME) { this.close(1009); return; }
      if (!masked) { this.close(1002); return; }   // 客户端必须掩码

      const need = off + 4 + len;
      if (n < need) return;

      const mask = this.buf;
      const payload = Buffer.allocUnsafe(len);
      const start = off + 4;
      for (let i = 0; i < len; i++) payload[i] = this.buf[start + i] ^ mask[off + (i & 3)];
      this.buf = this.buf.subarray(need);

      this._frame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  _frame(fin, opcode, payload) {
    switch (opcode) {
      case OP.CONT:
        if (!this.fragOp) { this.close(1002); return; }
        this.frags.push(payload);
        if (fin) {
          const all = Buffer.concat(this.frags);
          const op = this.fragOp;
          this.frags = [];
          this.fragOp = 0;
          this._dispatch(op, all);
        }
        break;
      case OP.TEXT:
      case OP.BIN:
        if (!fin) {
          this.fragOp = opcode;
          this.frags = [payload];
        } else {
          this._dispatch(opcode, payload);
        }
        break;
      case OP.PING:
        this._raw(encode(OP.PONG, payload));
        break;
      case OP.PONG:
        this.alive = true;
        break;
      case OP.CLOSE:
        this.close(1000);
        break;
      default:
        this.close(1002);
    }
  }

  _dispatch(opcode, buf) {
    if (opcode === OP.TEXT) {
      this.emit('message', buf.toString('utf8'));
    } else {
      this.emit('binary', buf);
    }
  }

  _raw(buf) {
    if (this.closed || !this.socket.writable) return false;
    if (this.socket.writableLength > MAX_BUFFERED) return false;  // 客户端太慢，丢弃帧
    try {
      this.socket.write(buf);
      return true;
    } catch (e) {
      return false;
    }
  }

  send(data) {
    const str = typeof data === 'string' ? data : JSON.stringify(data);
    return this._raw(encode(OP.TEXT, Buffer.from(str, 'utf8')));
  }

  ping() {
    this.alive = false;
    this._raw(encode(OP.PING, Buffer.alloc(0)));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    try {
      const body = Buffer.alloc(2 + Buffer.byteLength(reason));
      body.writeUInt16BE(code, 0);
      body.write(reason, 2);
      this.socket.write(encode(OP.CLOSE, body));
    } catch (e) { /* ignore */ }
    try { this.socket.end(); } catch (e) { /* ignore */ }
    setTimeout(() => { try { this.socket.destroy(); } catch (e) { /* ignore */ } }, 800).unref?.();
    this.emit('close', code);
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', 1006);
  }
}

/* 把 http.Server 升级成 WebSocket 服务
 * onConnection(conn, request) */
function attach(server, onConnection) {
  const conns = new Set();

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (!key || upgrade !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );

    const conn = new Conn(socket, req);
    conns.add(conn);
    conn.on('close', () => conns.delete(conn));
    if (typeof onConnection === 'function') onConnection(conn, req);
  });

  // 心跳：25 秒 ping 一次，连续两轮无 pong 视为断开
  const timer = setInterval(() => {
    for (const c of conns) {
      if (c.closed) { conns.delete(c); continue; }
      if (!c.alive) { c.close(1001); conns.delete(c); continue; }
      c.ping();
    }
  }, 25000);
  timer.unref();

  return {
    conns,
    broadcast(predicate, data) {
      for (const c of conns) if (!predicate || predicate(c)) c.send(data);
    }
  };
}

module.exports = { attach, Conn };
