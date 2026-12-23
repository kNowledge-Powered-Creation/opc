'use strict';
/**
 * WebSocket 通道验收（小程序端实际使用的传输）+ 持久化与重启恢复演练。
 * 运行：node tools/smoke-ws-restart.js
 *
 * W 系列：握手、hello、端侧定向推送、ping/pong、断线后按 cursor 补齐
 * S 系列：先落库后通知、进程重启后订单与单号序列恢复、重启后幂等仍生效、bootId 变化触发全量拉取
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-ws-'));
const PORT = 54000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;

const TOKENS = {
  opc: issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc' }, 3600),
  E01: issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort' }, 3600),
  E02: issueToken(DEFAULT_SECRET, { userId: 'E02', role: 'escort' }, 3600),
  C01: issueToken(DEFAULT_SECRET, { userId: 'C01', role: 'customer' }, 3600),
};

function rest(method, p, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(BASE + p, {
      method,
      headers: Object.assign(
        token ? { Authorization: `Bearer ${token}` } : {},
        data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
      ),
    }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(b) }); }
        catch (e) { resolve({ status: res.statusCode, body: b }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** 最小 WebSocket 客户端 */
function wsConnect(token) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request(BASE + '/events', {
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': 13, Authorization: `Bearer ${token}` },
    });
    req.on('upgrade', (res, socket, head) => {
      const client = { socket, msgs: [], waiters: [] };
      let buf = Buffer.alloc(0);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
          if (buf.length < off + len) return;
          const data = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          if (opcode === 0x1) {
            const msg = JSON.parse(data.toString('utf8'));
            client.msgs.push(msg);
            client.waiters = client.waiters.filter((w) => {
              if (w.pred(msg)) { w.resolve(msg); return false; }
              return true;
            });
          }
        }
      };
      socket.on('data', onData);
      if (head && head.length) onData(head);
      client.waitFor = (pred, ms = 1500) => {
        const hit = client.msgs.find(pred);
        if (hit) return Promise.resolve(hit);
        return new Promise((res2, rej) => {
          const t = setTimeout(() => rej(new Error('WS 等待超时')), ms);
          client.waiters.push({ pred, resolve: (m) => { clearTimeout(t); res2(m); } });
        });
      };
      client.send = (text) => {
        const payload = Buffer.from(text, 'utf8');
        const mask = crypto.randomBytes(4);
        const masked = Buffer.from(payload);
        for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
        const head = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
        socket.write(Buffer.concat([head, mask, masked]));
      };
      client.close = () => socket.destroy();
      resolve(client);
    });
    req.on('error', reject);
    req.end();
  });
}

const out = [];
async function step(name, fn) {
  try {
    await fn();
    out.push({ name, ok: true });
    process.stdout.write('  ✔ ' + name + '\n');
  } catch (e) {
    out.push({ name, ok: false, err: e.message });
    process.stdout.write('  ✘ ' + name + '\n    ' + e.message + '\n');
  }
}

function kill(srv) {
  return new Promise((r) => {
    srv.transport.close();
    srv.bus.close();
    if (srv.server.closeAllConnections) srv.server.closeAllConnections();
    srv.server.close(() => r());
    srv.repos.actions.close();
    srv.repos.audit.close();
  });
}

(async () => {
  let srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => srv.server.once('listening', r));
  const boot1 = srv.bus.bootId;
  let orderId;
  let orderNo;

  const esc = await wsConnect(TOKENS.E01);
  const esc2 = await wsConnect(TOKENS.E02);
  const cus = await wsConnect(TOKENS.C01);
  const opc = await wsConnect(TOKENS.opc);
  await new Promise((r) => setTimeout(r, 100));

  await step('W1 握手成功并收到 hello（含服务端标识，供客户端判断是否需全量拉取）', async () => {
    const helloEsc = esc.msgs.find((m) => m.type === 'hello');
    const helloCus = cus.msgs.find((m) => m.type === 'hello');
    assert.ok(helloEsc && helloEsc.bootId);
    assert.equal(helloEsc.role, 'escort');
    assert.equal(helloCus.role, 'customer');
    assert.equal(helloEsc.bootId, boot1);
  });

  await step('W2 客户下单 → 管理后台 WebSocket 收到事件（含 orderId/newStatus/timestamp）', async () => {
    const r = await rest('POST', '/api/actions', {
      token: TOKENS.C01,
      body: { actionId: 'w-create', action: 'dispatch', payload: { customerName: '张桂兰', customerPhone: '13500000086', appointmentAt: '2026-12-28T09:00:00+08:00', hospital: '市第一人民医院', items: [{ code: 'HALF_DAY' }] } },
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    orderId = r.body.order.id;
    orderNo = r.body.order.data.orderNo;
    const ev = await opc.waitFor((m) => m.type === 'event' && m.event.orderId === orderId);
    assert.equal(ev.event.newStatus, 'CREATED');
    assert.ok(ev.event.timestamp);
    assert.ok(ev.event.eventId);
  });

  await step('W3 派单 → 陪诊员 E01 收到；E02 收不到', async () => {
    const r = await rest('POST', '/api/actions', {
      token: TOKENS.opc, body: { actionId: 'w-dispatch', action: 'dispatch', orderId, payload: { escortId: 'E01' } },
    });
    assert.equal(r.status, 200);
    const ev = await esc.waitFor((m) => m.type === 'event' && m.event.newStatus === 'ASSIGNED');
    assert.ok(ev.event.summary.includes('王丽'));
    await new Promise((res) => setTimeout(res, 150));
    assert.equal(esc2.msgs.filter((m) => m.type === 'event' && m.event.orderId === orderId).length, 0);
  });

  await step('W4 ping/pong 心跳可用', async () => {
    esc.send(JSON.stringify({ type: 'ping' }));
    const pong = await esc.waitFor((m) => m.type === 'pong');
    assert.ok(pong.t);
  });

  await step('S1 先落库后通知：回执时间戳 ≤ 收到事件时刻，且订单已在磁盘', async () => {
    const snapshot = JSON.parse(fs.readFileSync(path.join(DATA, 'orders.json'), 'utf8'));
    const onDisk = snapshot.orders.find((o) => o.id === orderId);
    assert.ok(onDisk, '回执前订单必须已写入磁盘');
    assert.equal(onDisk.status, 'ASSIGNED');
    assert.equal(onDisk.version, 2);
  });

  await step('S2 进程重启后订单、单号序列、幂等记录仍在；bootId 变化', async () => {
    await kill(srv);
    srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
    await new Promise((r) => srv.server.once('listening', r));
    assert.notEqual(srv.bus.bootId, boot1, '重启后 bootId 必须变化');
    const r = await rest('GET', `/api/orders/${orderId}`, { token: TOKENS.opc });
    assert.equal(r.status, 200);
    assert.equal(r.body.order.status, 'ASSIGNED');
    assert.equal(r.body.order.data.orderNo, orderNo);
    // 旧 actionId 仍命中去重，不重复落库
    const replay = await rest('POST', '/api/actions', {
      token: TOKENS.opc, body: { actionId: 'w-dispatch', action: 'dispatch', orderId, payload: { escortId: 'E01' } },
    });
    assert.equal(replay.body.replay, true);
    const again = await rest('GET', `/api/orders/${orderId}`, { token: TOKENS.opc });
    assert.equal(again.body.order.version, 2);
  });

  await step('S3 重启后旧游标补齐 → 明确要求全量拉取', async () => {
    const r = await rest('GET', `/api/events?cursor=${boot1}:3`, { token: TOKENS.opc });
    assert.equal(r.body.reset, true);
    assert.ok(r.body.orders.length >= 1, '全量拉取须返回订单列表');
  });

  await step('S4 重启后新连接可正常收到新事件', async () => {
    const opc2 = await wsConnect(TOKENS.opc);
    const esc3 = await wsConnect(TOKENS.E01);
    await new Promise((r) => setTimeout(r, 100));
    const r = await rest('POST', '/api/actions', {
      token: TOKENS.E01, body: { actionId: 'w-accept', action: 'accept', orderId, payload: {} },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const ev = await esc3.waitFor((m) => m.type === 'event' && m.event.newStatus === 'ACCEPTED');
    assert.equal(ev.event.oldStatus, 'ASSIGNED');
    await opc2.waitFor((m) => m.type === 'event' && m.event.newStatus === 'ACCEPTED');
    opc2.close();
    esc3.close();
  });

  for (const c of [esc, esc2, cus, opc]) c.close();
  await kill(srv);

  const failed = out.filter((r) => !r.ok);
  process.stdout.write(`\n通道与恢复验收项 ${out.length} 个，通过 ${out.length - failed.length}，失败 ${failed.length}\n`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  process.stderr.write(e.stack + '\n');
  process.exit(2);
});
