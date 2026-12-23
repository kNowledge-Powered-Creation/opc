'use strict';
/**
 * 事件投递层：把事件总线的 status_changed 事件转成两种传输。
 *   - SSE（Web 管理后台，浏览器原生 EventSource 语义）
 *   - WebSocket（小程序端 wx.connectSocket）
 * 两者共用同一份端侧过滤、同一份游标补齐、同一份去重依据（eventId）。
 *
 * 心跳 15s 防代理断连；断连后按 cursor 补齐；服务端重启下发 reset 让客户端全量拉取。
 */
const { createHash } = require('crypto');
const { EVENT_TYPES, visibleTo } = require('./event-bus');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const HEARTBEAT_MS = 15000;
const MAX_BUFFER_BYTES = 256 * 1024;

function wsFrame(text) {
  const body = Buffer.from(text, 'utf8');
  const len = body.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, body]);
}

function wsReader(onMessage, onClose) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const data = buf.subarray(off + maskLen, off + maskLen + len);
      if (masked) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buf = buf.subarray(off + maskLen + len);
      if (opcode === 0x8) { onClose(); return; }
      if (opcode === 0x9) continue;
      if (opcode === 0x1) onMessage(data.toString('utf8'));
    }
  };
}

class Conn {
  constructor(sock, kind, actor) {
    this.sock = sock;
    this.kind = kind; // 'sse' | 'ws'
    this.actor = actor;
    this.alive = true;
    this.seq = null;
    sock.on('error', () => this.close());
    sock.on('close', () => this.close());
  }

  get pendingBytes() {
    return (this.sock && this.sock.writableLength) || 0;
  }

  writeSSE(event) {
    this.sock.write(`id: ${event.seq}\nevent: order.status\ndata: ${JSON.stringify(event)}\n\n`);
    this.seq = event.seq;
  }

  writeWS(obj) {
    this.sock.write(wsFrame(JSON.stringify(obj)));
  }

  close() {
    if (!this.alive) return;
    this.alive = false;
    try { this.sock.destroy(); } catch (e) { /* 已断开 */ }
  }
}

class EventTransport {
  /**
   * @param {import('./event-bus').EventBus} bus
   */
  constructor(bus, options) {
    const o = options || {};
    this.bus = bus;
    this.conns = new Set();
    this.heartbeatMs = o.heartbeatMs || HEARTBEAT_MS;
    this.maxBufferBytes = o.maxBufferBytes || MAX_BUFFER_BYTES;
    // 订阅总线：投递前按端侧可见性过滤
    this.sub = bus.on(EVENT_TYPES.STATUS_CHANGED, (ev) => this.broadcast(ev));
    this.subSettlement = bus.on(EVENT_TYPES.SETTLEMENT_CHANGED, (ev) => this.broadcast(ev));
    this.subVisit = bus.on(EVENT_TYPES.VISIT_RECORDED, (ev) => this.broadcast(ev));
    this.ticker = setInterval(() => this.heartbeat(), this.heartbeatMs);
    this.ticker.unref();
  }

  broadcast(ev) {
    for (const c of [...this.conns]) {
      if (!visibleTo(ev, c.actor)) continue;
      try {
        if (c.kind === 'sse') c.writeSSE(ev);
        else c.writeWS({ type: 'event', event: ev });
      } catch (e) {
        c.close();
        this.conns.delete(c);
        continue;
      }
      if (c.pendingBytes > this.maxBufferBytes) {
        // 慢客户端：断开让其走补齐路径，不拖慢主流程
        c.close();
        this.conns.delete(c);
      }
    }
  }

  attachSSE(req, res, actor, cursor) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const conn = new Conn(res, 'sse', actor);
    this.conns.add(conn);
    res.write(`event: hello\ndata: ${JSON.stringify({ bootId: this.bus.bootId, role: actor.role, cursor: null })}\n\n`);
    const replayed = this.bus.replayAfter(cursor || req.headers['last-event-id']);
    if (replayed.reset) res.write('event: reset\ndata: {"reason":"server-restarted"}\n\n');
    for (const e of replayed.events || []) {
      if (visibleTo(e, actor)) conn.writeSSE(e);
    }
    req.on('close', () => { conn.close(); this.conns.delete(conn); });
    return conn;
  }

  attachWS(req, socket, head, actor) {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const conn = new Conn(socket, 'ws', actor);
    this.conns.add(conn);
    conn.writeWS({ type: 'hello', bootId: this.bus.bootId, role: actor.role });
    const read = wsReader(
      (text) => {
        try {
          const msg = JSON.parse(text);
          if (msg.type === 'ping') conn.writeWS({ type: 'pong', t: Date.now() });
        } catch (e) { /* 忽略乱码帧 */ }
      },
      () => { conn.close(); this.conns.delete(conn); },
    );
    socket.on('data', read);
    if (head && head.length) read(head);
  }

  heartbeat() {
    for (const c of [...this.conns]) {
      try {
        if (c.kind === 'sse') c.sock.write(': ping\n\n');
        else c.sock.write(Buffer.from([0x89, 0x00]));
      } catch (e) {
        c.close();
        this.conns.delete(c);
      }
    }
  }

  stats() {
    const bySide = {};
    for (const c of this.conns) bySide[c.actor.role] = (bySide[c.actor.role] || 0) + 1;
    return { connections: this.conns.size, byRole: bySide, bus: this.bus.stats() };
  }

  close() {
    clearInterval(this.ticker);
    this.bus.off(this.sub);
    this.bus.off(this.subSettlement);
    this.bus.off(this.subVisit);
    for (const c of this.conns) c.close();
    this.conns.clear();
  }
}

module.exports = { EventTransport, wsFrame, wsReader, HEARTBEAT_MS };
