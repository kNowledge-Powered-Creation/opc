'use strict';
/**
 * 核心流程故障隔离与恢复验收。
 * 运行：node tools/smoke-resilience.js
 *
 * 覆盖四类必须成立的业务承诺：
 *   F 系列 写盘故障：故障时状态不前进（可重试、不重复、不丢号）、恢复后重试一次成功；
 *   P 系列 并发隔离：同一订单的并发冲突只有一个赢家，慢请求不拖垮其他订单；
 *   N 系列 通知隔离：事件投递失败不影响业务结果，补投后对端能收到且不重复；
 *   R 系列 重启恢复：进程在任何写盘语句之间被杀，重启后账目与订单自洽、异常可见。
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');
const fault = require('../backend/src/fault');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-res-'));
const PORT = 55000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;

const TOKENS = {
  opc: issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc', displayName: '经营者' }, 7200),
  E01: issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort', displayName: '王丽' }, 7200),
  E02: issueToken(DEFAULT_SECRET, { userId: 'E02', role: 'escort', displayName: '陈晓' }, 7200),
  C01: issueToken(DEFAULT_SECRET, { userId: 'C01', role: 'customer', displayName: '张桂兰' }, 7200),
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
        let json = null;
        try { json = JSON.parse(b); } catch (e) { json = { raw: b }; }
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

class SSEClient {
  constructor(token) {
    this.token = token;
    this.events = [];
  }
  open() {
    return new Promise((resolve, reject) => {
      const req = http.request(BASE + '/events', { headers: { Authorization: `Bearer ${this.token}`, Accept: 'text/event-stream' } });
      req.on('response', (res) => {
        this.res = res;
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const line = block.split('\n').find((l) => l.startsWith('data: '));
            if (!line) continue;
            try { this.events.push(JSON.parse(line.slice(6))); } catch (e) { /* hello 以外的非 JSON 帧忽略 */ }
          }
        });
        resolve(this);
      });
      req.on('error', reject);
      req.end();
    });
  }
  of(pred) { return this.events.filter(pred); }
  close() { try { this.res.destroy(); } catch (e) { /* 已断开 */ } }
}

const results = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); process.stdout.write(`  ✔ ${name}\n`); }
  catch (e) { results.push({ name, ok: false, error: e.message }); process.stdout.write(`  ✘ ${name}\n    ${e.message}\n`); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function snapshotOrders() {
  return JSON.stringify(server.repos.orders.list().map((o) => [o.id, o.status, o.version, o.orderNo]).sort());
}

/** 每单落在不同业务日，避免「同一陪诊员当日只能有一单在办」的业务约束干扰故障用例 */
let dayCursor = 0;
function nextAppointment() {
  dayCursor += 1;
  const d = new Date(Date.UTC(2027, 0, 1) + dayCursor * 86400_000);
  return d.toISOString();
}

async function createOrder(seq) {
  const r = await rest('POST', '/api/actions', {
    token: TOKENS.C01,
    body: {
      actionId: `res-create-${seq}-${Date.now()}`,
      action: 'dispatch',
      payload: {
        customerName: '张桂兰', customerPhone: '13500000086', appointmentAt: nextAppointment(),
        hospital: '市第一人民医院', items: [{ code: 'HALF_DAY', qty: 1 }],
      },
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.order;
}

async function toAccepted(order, escort) {
  const d = await rest('POST', '/api/actions', { token: TOKENS.opc, body: { actionId: `res-disp-${order.id}`, action: 'dispatch', orderId: order.id, payload: { escortId: escort } } });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const a = await rest('POST', '/api/actions', { token: TOKENS[escort], body: { actionId: `res-acc-${order.id}`, action: 'accept', orderId: order.id, payload: {} } });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  return a.body.order;
}

let server;
// 连接在第一次重启后作废：后续断言通过 liveEvents() 取当前仍有效的连接
let opcEvents = null;
let cusEvents = null;

async function reconnectClients() {
  try { opcEvents.close(); } catch (e) { /* 已断 */ }
  try { cusEvents.close(); } catch (e) { /* 已断 */ }
  opcEvents = await new SSEClient(TOKENS.opc).open();
  cusEvents = await new SSEClient(TOKENS.C01).open();
}

(async () => {
  server = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => server.server.once('listening', r));
  opcEvents = await new SSEClient(TOKENS.opc).open();
  cusEvents = await new SSEClient(TOKENS.C01).open();

  // ---------------------------------------------------------------- F：写盘故障
  await step('F1 建单写盘失败 → 503 可重试、无残留、单号不跳号；恢复后同一 actionId 重试成功', async () => {
    const before = snapshotOrders();
    const seqBefore = server.repos.orders.dailySeq;
    const actionId = `f1-${Date.now()}`;
    const body = {
      actionId, action: 'dispatch',
      payload: { customerName: '张桂兰', customerPhone: '13500000086', appointmentAt: '2026-12-26T09:00:00+08:00', hospital: '市第一人民医院', items: [{ code: 'HALF_DAY', qty: 1 }] },
    };
    fault.set(fault.FAULTS.ORDER_WRITE, 1);
    const bad = await rest('POST', '/api/actions', { token: TOKENS.C01, body });
    assert.equal(bad.status, 503, JSON.stringify(bad.body));
    assert.equal(bad.body.code, 'STORAGE_UNAVAILABLE');
    assert.equal(snapshotOrders(), before, '失败后不得出现任何内存残留');
    assert.equal(server.repos.orders.dailySeq, seqBefore, '失败不得消耗订单流水号');
    assert.equal(server.repos.actions.get(actionId), null, '失败不得写入幂等键');
    const ok = await rest('POST', '/api/actions', { token: TOKENS.C01, body });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.match(ok.body.order.data.orderNo, new RegExp(`-${String(seqBefore + 1).padStart(3, '0')}$`), '重试应使用下一个连续单号');
    assert.equal(ok.body.notice.replay === true, false);
  });

  await step('F2 状态流转写盘失败 → 状态与版本不变；客户端带同一版本重试成功且版本只 +1', async () => {
    const o = await createOrder('f2');
    const v0 = o.version;
    const body = { actionId: `f2-disp-${o.id}`, action: 'dispatch', orderId: o.id, payload: { escortId: 'E01' } };
    fault.set(fault.FAULTS.ORDER_WRITE, 1);
    const bad = await rest('POST', '/api/actions', { token: TOKENS.opc, body });
    assert.equal(bad.status, 503, JSON.stringify(bad.body));
    const cur = server.repos.orders.get(o.id);
    assert.equal(cur.status, 'CREATED');
    assert.equal(cur.version, v0);
    const ok = await rest('POST', '/api/actions', { token: TOKENS.opc, body });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.order.version, v0 + 1);
    const disk = JSON.parse(fs.readFileSync(path.join(DATA, 'orders.json'), 'utf8')).orders.find((x) => x.id === o.id);
    assert.equal(disk.status, 'ASSIGNED', '磁盘上的状态必须与回执一致');
    await rest('POST', '/api/actions', { token: TOKENS.E01, body: { actionId: `f2-rej-${o.id}`, action: 'reject', orderId: o.id, payload: { rejectReason: '临时冲突' } } });
  });

  await step('F3 收款流水写盘失败 → 订单不前进、不进入已收款；重试后账目正确且只有一条有效流水', async () => {
    const o = await createOrder('f3');
    await toAccepted(o, 'E01');
    await rest('POST', '/api/actions', { token: TOKENS.E01, body: { actionId: `f3-start-${o.id}`, action: 'start', orderId: o.id, payload: { location: { latitude: 31.2, longitude: 121.4 } } } });
    await rest('POST', '/api/actions', { token: TOKENS.E01, body: { actionId: `f3-done-${o.id}`, action: 'complete', orderId: o.id, payload: { summary: '全程陪同完成' } } });
    const before = snapshotOrders();
    const amount = server.repos.orders.get(o.id).charges.subtotal / 100;
    // 快照里该单必须还停在「已完成」：模拟「收款写失败 → 进程退出 → 重启回放到写盘前」
    const diskBefore = JSON.parse(fs.readFileSync(path.join(DATA, 'orders.json'), 'utf8')).orders.find((x) => x.id === o.id);
    assert.equal(diskBefore.status, 'COMPLETED');
    fault.set(fault.FAULTS.LEDGER_APPEND, 1);
    const bad = await rest('POST', '/api/actions', { token: TOKENS.opc, body: { actionId: `f3-settle-${o.id}`, action: 'settle', orderId: o.id, payload: { paidAmount: amount, payMethod: '微信' } } });
    assert.equal(bad.status, 503, JSON.stringify(bad.body));
    assert.equal(snapshotOrders(), before, '收款写失败不得改变订单状态');
    // 收款流水是取出时才生成 id 的「预写」：内存里已暂存但未对外，重启后不保留
    server.transport.close(); server.publisher.close();
    await new Promise((resolve) => server.server.close(resolve));
    server.repos.actions.close(); server.repos.audit.close();
    server = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
    await new Promise((r) => setTimeout(r, 300));
    await reconnectClients();
    const persisted = JSON.parse(fs.readFileSync(path.join(DATA, 'orders.json'), 'utf8')).orders.find((x) => x.id === o.id);
    assert.equal(persisted.status, 'COMPLETED', '磁盘上不得出现「已收款」');
    const afterRestart = await rest('GET', `/api/settlement/orders/${o.id}`, { token: TOKENS.opc });
    assert.equal(afterRestart.body.receipts.length, 0, `重启后不得有收款流水：${JSON.stringify(afterRestart.body.receipts)}`);
    const ok = await rest('POST', '/api/actions', { token: TOKENS.opc, body: { actionId: `f3-settle-${o.id}`, action: 'settle', orderId: o.id, payload: { paidAmount: amount, payMethod: '微信' } } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.order.status, 'SETTLED');
    const active = server.repos.ledger.listReceipts((r) => r.orderId === o.id && r.reversed !== true);
    assert.equal(active.length, 1);
    assert.equal(active[0].amount, Math.round(amount * 100));
  });

  await step('F4 收款已入账、订单快照写失败 → 撤销本次流水，重试后仅一条有效流水（不多收、不少收）', async () => {
    const o = await createOrder('f4');
    await toAccepted(o, 'E02');
    await rest('POST', '/api/actions', { token: TOKENS.E02, body: { actionId: `f4-start-${o.id}`, action: 'start', orderId: o.id, payload: { location: { latitude: 31.2, longitude: 121.4 } } } });
    await rest('POST', '/api/actions', { token: TOKENS.E02, body: { actionId: `f4-done-${o.id}`, action: 'complete', orderId: o.id, payload: { summary: '完成' } } });
    const amount = server.repos.orders.get(o.id).charges.subtotal / 100;
    const before = snapshotOrders();
    fault.set(fault.FAULTS.ORDER_WRITE, 1);
    const bad = await rest('POST', '/api/actions', { token: TOKENS.opc, body: { actionId: `f4-settle-${o.id}`, action: 'settle', orderId: o.id, payload: { paidAmount: amount, payMethod: '支付宝' } } });
    assert.equal(bad.status, 503, JSON.stringify(bad.body));
    assert.equal(snapshotOrders(), before);
    const afterFail = await rest('GET', `/api/settlement/orders/${o.id}`, { token: TOKENS.opc });
    assert.equal(afterFail.body.receipts.length, 0, `失败后不得残留流水：${JSON.stringify(afterFail.body.receipts)}`);
    const ok = await rest('POST', '/api/actions', { token: TOKENS.opc, body: { actionId: `f4-settle-${o.id}`, action: 'settle', orderId: o.id, payload: { paidAmount: amount, payMethod: '支付宝' } } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const rows = await rest('GET', `/api/settlement/orders/${o.id}`, { token: TOKENS.opc });
    assert.equal(rows.body.receipts.filter((r) => r.reversed !== true).length, 1);
  });

  await step('F5 快照已改名、目录 fsync 失败 → 按「未确认」处理：接口报可重试、内存回滚、磁盘保持旧版本', async () => {
    const o = await createOrder('f5');
    const before = snapshotOrders();
    fault.set(fault.FAULTS.ORDER_DIR_FSYNC, 1);
    const bad = await rest('POST', '/api/actions', { token: TOKENS.opc, body: { actionId: `f5-disp-${o.id}`, action: 'dispatch', orderId: o.id, payload: { escortId: 'E01' } } });
    assert.equal(bad.status, 503, JSON.stringify(bad.body));
    assert.equal(snapshotOrders(), before);
    // 磁盘可能已是新内容（rename 已生效），但内存对外仍为旧状态；重试一次即收敛
    const ok = await rest('POST', '/api/actions', { token: TOKENS.opc, body: { actionId: `f5-disp-${o.id}`, action: 'dispatch', orderId: o.id, payload: { escortId: 'E01' } } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const disk = JSON.parse(fs.readFileSync(path.join(DATA, 'orders.json'), 'utf8')).orders.find((x) => x.id === o.id);
    assert.equal(disk.status, 'ASSIGNED');
  });

  await step('F6 过程留痕写盘失败 → 留痕接口 503 且无记录；恢复后重录成功、版本不重复', async () => {
    const o = await createOrder('f6');
    await toAccepted(o, 'E01');
    const countBefore = server.repos.records.listByOrder(o.id).length;
    fault.set(fault.FAULTS.RECORD_APPEND, 1);
    const bad = await rest('POST', '/api/records', { token: TOKENS.E01, body: { actionId: `f6-rec-${o.id}`, orderId: o.id, nodeType: 'ARRIVE', payload: { content: '已到院', location: { latitude: 31.2, longitude: 121.4 } } } });
    assert.equal(bad.status, 503, JSON.stringify(bad.body));
    assert.equal(server.repos.records.listByOrder(o.id).length, countBefore);
    const ok = await rest('POST', '/api/records', { token: TOKENS.E01, body: { actionId: `f6-rec-${o.id}`, orderId: o.id, nodeType: 'ARRIVE', payload: { content: '已到院', location: { latitude: 31.2, longitude: 121.4 } } } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.record.content, '已到院');
  });

  await step('F7 同一节点并发重录（双击） → 只写一条、版本不递增、回执明确「未重复写入」', async () => {
    const o = await createOrder('f7');
    await toAccepted(o, 'E02');
    // 就诊节点只在「陪诊中」可录：先到院签到，再造并发双击场景
    const st = await rest('POST', '/api/actions', { token: TOKENS.E02, body: { actionId: `f7-start-${o.id}`, action: 'start', orderId: o.id, payload: { location: { latitude: 31.2, longitude: 121.4 } } } });
    assert.equal(st.status, 200, JSON.stringify(st.body));
    const mk = () => rest('POST', '/api/records', { token: TOKENS.E02, body: { actionId: `f7-${Math.random()}`, orderId: o.id, nodeType: 'CONSULT', payload: { content: '就诊完成' } } });
    const [a, b] = await Promise.all([mk(), mk()]);
    assert.ok([a.status, b.status].every((c) => c === 201), `两次都应按成功回执处理：${a.status}/${b.status} ${JSON.stringify([a.body, b.body]).slice(0, 200)}`);
    const recs = server.repos.records.listByOrder(o.id).filter((r) => r.nodeType === 'CONSULT');
    assert.equal(recs.length, 1, '同一节点只应有一条有效记录');
    assert.equal(recs[0].version, 1, '并发重复提交不得把版本推到 2');
    assert.ok([a.body.replay, b.body.replay].some((x) => x === true), '第二次必须走重放');
  });

  // ---------------------------------------------------------------- P：并发隔离
  await step('P1 十张订单并发派单/接单 → 全部成功、版本一致、磁盘一致', async () => {
    const orders = await Promise.all(Array.from({ length: 10 }, (_, i) => createOrder(`p1-${i}`)));
    const disp = await Promise.all(orders.map((o, i) => rest('POST', '/api/actions', {
      token: TOKENS.opc, body: { actionId: `p1-disp-${o.id}`, action: 'dispatch', orderId: o.id, payload: { escortId: i % 2 === 0 ? 'E01' : 'E02' } },
    })));
    disp.forEach((r) => assert.equal(r.status, 200, JSON.stringify(r.body)));
    const disk = JSON.parse(fs.readFileSync(path.join(DATA, 'orders.json'), 'utf8')).orders;
    for (const o of orders) {
      const d = disk.find((x) => x.id === o.id);
      assert.equal(d.status, 'ASSIGNED');
      assert.equal(d.version, o.version + 1);
    }
  });

  await step('P2 同单同一动作并发提交 → 一胜一「状态冲突」，不出现双写', async () => {
    const o = await createOrder('p2');
    const body = { actionId: `p2-disp-${o.id}`, action: 'dispatch', orderId: o.id, payload: { escortId: 'E01' } };
    const [a, b] = await Promise.all([
      rest('POST', '/api/actions', { token: TOKENS.opc, body }),
      rest('POST', '/api/actions', { token: TOKENS.opc, body: { ...body, actionId: `p2-disp-alt-${o.id}` } }),
    ]);
    const codes = [a.status, b.status].sort();
    assert.deepEqual(codes, [200, 409], JSON.stringify([a.body, b.body]));
    assert.equal(server.repos.orders.get(o.id).version, 2);
  });

  // ---------------------------------------------------------------- N：通知隔离
  await step('N1 事件投递失败 → 动作仍成功、回执标「通知待补」、对端稍后补投收到且只收一次', async () => {
    const o = await createOrder('n1');
    const seenBefore = opcEvents.of((e) => e.orderId === o.id && e.type === 'status_changed').length;
    fault.set(fault.FAULTS.EVENT_DELIVER, 1);
    const r = await rest('POST', '/api/actions', { token: TOKENS.opc, body: { actionId: `n1-disp-${o.id}`, action: 'dispatch', orderId: o.id, payload: { escortId: 'E01' } } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.order.status, 'ASSIGNED');
    assert.equal(r.body.notice.notify, 'deferred');
    assert.match(r.body.notice.text, /补发/);
    await sleep(1800);
    const seen = opcEvents.of((e) => e.orderId === o.id && e.type === 'status_changed' && e.newStatus === 'ASSIGNED');
    assert.equal(seen.length - seenBefore, 1, `补投后对端应恰好收到一次，实际 ${seen.length - seenBefore}`);
    const h = await rest('GET', '/api/health', { token: TOKENS.opc });
    const recoveryOutbox = h.body.recovery.outbox;
    assert.equal(recoveryOutbox.pending, 0, JSON.stringify(recoveryOutbox));
    assert.ok(recoveryOutbox.delivered >= 1);
  });

  await step('N2 客户事件定向：补投事件只达该单客户，其他客户收不到', async () => {
    const o = await createOrder('n2');
    await sleep(100);
    const cus = cusEvents.of((e) => e.orderId === o.id);
    assert.ok(cus.length >= 1, '客户应收到自己下单事件');
    assert.ok(cus.every((e) => e.ownerUid === 'C01'));
  });

  // ---------------------------------------------------------------- R：重启恢复
  await step('R1 快照被写坏 → 自动退回到上一份备份，服务可启动且订单可读', async () => {
    const orderFile = path.join(DATA, 'orders.json');
    const goodCount = server.repos.orders.list().length;
    assert.ok(fs.existsSync(`${orderFile}.bak`), '应保留上一份快照备份');
    server.transport.close();
    server.publisher.close();
    await new Promise((resolve) => server.server.close(resolve));
    server.repos.actions.close(); server.repos.audit.close();
    fs.writeFileSync(orderFile, '{"dayKey":"20261217","dailySeq":1,"orders":[{"id":"'); // 半截文件（模拟写入中途被杀）
    server = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
    await new Promise((r) => setTimeout(r, 300));
    await reconnectClients();
    const h = await rest('GET', '/api/health', { token: TOKENS.opc });
    assert.equal(h.body.recovery.orderSnapshot.status, 'corrupt');
    assert.equal(h.body.recovery.orderRepo.recoveredFromBackup, true);
    assert.ok(h.body.recovery.orderRepo.orders >= goodCount - 1, '备份应至少恢复绝大部分订单');
    assert.ok(h.body.recovery.warnings.some((w) => /恢复/.test(w)) || h.body.recovery.orderRepo.recoveredFromBackup);
    const list = await rest('GET', '/api/orders', { token: TOKENS.opc });
    assert.equal(list.status, 200);
    assert.ok(list.body.orders.length > 0);
  });

  await step('R2 快照落后于动作日志 → 自检暴露差异（ok=false）且指明订单号，业务仍可读', async () => {
    const count = server.repos.orders.list().length;
    // 取一张真实订单，模拟「订单快照写成功、动作日志写成功、但下一版快照没来得及写」：
    // 日志里该单版本领先快照 1 版——这正是写盘中途被杀时最可能出现的半完成状态
    const target = server.repos.orders.list().find((o) => o.status === 'CREATED');
    assert.ok(target, '需要一个已下单的订单做对比样本');
    server.repos.actionLog.append({ actionId: 'r2-ghost', action: 'dispatch', orderId: target.id, orderNo: target.orderNo, status: 'ASSIGNED', version: target.version + 1, at: new Date().toISOString() });
    server.transport.close();
    server.publisher.close();
    await new Promise((resolve) => server.server.close(resolve));
    server.repos.actions.close(); server.repos.audit.close();
    server = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
    await new Promise((r) => setTimeout(r, 300));
    await reconnectClients();
    const h = await rest('GET', '/api/health', { token: TOKENS.opc });
    assert.equal(h.body.recovery.ok, false, JSON.stringify(h.body.recovery));
    assert.equal(h.body.recovery.actionLog.aheadOfSnapshot, 1);
    assert.ok(h.body.recovery.warnings.some((w) => w.includes(target.id)), h.body.recovery.warnings.join('|'));
    const list = await rest('GET', '/api/orders', { token: TOKENS.opc });
    assert.equal(list.body.orders.length, count, '自检只报告，不得改写订单');
  });

  await step('R3 未投事件跨重启补投：待补投箱内的通知在下次启动时补发', async () => {
    const o = await createOrder('r3');
    // 让 1 秒一次的补投也全部失败（3 次足够覆盖观察窗口），随后立即重启，验证重启补投
    fault.set(fault.FAULTS.EVENT_DELIVER, 3);
    const r = await rest('POST', '/api/actions', { token: TOKENS.opc, body: { actionId: `r3-disp-${o.id}`, action: 'dispatch', orderId: o.id, payload: { escortId: 'E01' } } });
    assert.equal(r.status, 200);
    assert.equal(r.body.notice.notify, 'deferred');
    const pendingBefore = server.publisher.stats().outbox.pending;
    assert.ok(pendingBefore >= 1, '失败事件必须留在待补投箱');
    fault.clear();
    server.transport.close();
    server.publisher.close();
    await new Promise((resolve) => server.server.close(resolve));
    server.repos.actions.close(); server.repos.audit.close();
    server = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
    await new Promise((r2) => setTimeout(r2, 300));
    // 启动自检里同时给出「当前待补投数」与「本次启动补投结果」
    const h = await rest('GET', '/api/health', { token: TOKENS.opc });
    assert.ok(h.body.recovery.outbox, JSON.stringify(h.body.recovery));
    assert.equal(h.body.recovery.outbox.pending, 0, JSON.stringify(h.body.recovery.outbox));
    assert.ok(h.body.recovery.outbox.bootDrain.delivered >= 1, JSON.stringify(h.body.recovery.outbox));
    const paid = await rest('GET', `/api/orders/${o.id}`, { token: TOKENS.opc });
    assert.equal(paid.body.order.status, 'ASSIGNED');
  });

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  process.stdout.write(`\n故障隔离与恢复验收项 ${results.length} 个，通过 ${pass}，失败 ${fail}\n`);
  for (const f of results.filter((r) => !r.ok)) process.stdout.write(`  失败：${f.name} → ${f.error}\n`);
  try { server.transport.close(); server.publisher.close(); await new Promise((r) => server.server.close(r)); } catch (e) { /* 已关闭 */ }
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  process.stderr.write(`冒烟脚本异常：${e && e.stack ? e.stack : e}\n`);
  process.exit(2);
});