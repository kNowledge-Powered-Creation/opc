'use strict';
/**
 * 陪诊过程留痕验收：过程记录回传、按订单聚合、订单归属一致性、双端可见性、幂等与重录。
 * 运行：node tools/smoke-records.js
 *
 * 覆盖：
 *   R1 到院签到自动留痕（订单流转 → 过程记录 + visit_recorded 事件同时到达三端）
 *   R2 检查/取药/医嘱节点手工留痕，过程完成度递增至 100%
 *   R3 无订单归属的记录不落库（不存在订单 → 404 且零写入）
 *   R4 越权（未派给该陪诊员 / 客户录入）→ 403 且零写入
 *   R5 非必录节点与必填留痕缺失 → 400
 *   R6 终止状态（已结清）不可再留痕 → 409
 *   R7 重录保留上一版（版本 +1，上一版内容可读）
 *   R8 幂等：同 actionId 重放只回放首次结果，不新增记录、不重复发事件
 *   R9 订单详情过程时间线：节点时间/内容/操作人齐全，未留痕必录节点明确标注
 *   R10 过程汇总：按订单聚合的完成状态计数与节点计数
 *   R11 孤儿一致性：全部记录均可对应到订单，孤儿数为 0
 *   R12 跨角色可见性：客户只看自己单的过程记录，他人订单 403
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-records-'));
const PORT = 52000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;

const TOKENS = {
  opc: issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc', displayName: '经营者' }, 3600),
  E01: issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort', displayName: '王丽' }, 3600),
  E02: issueToken(DEFAULT_SECRET, { userId: 'E02', role: 'escort', displayName: '陈晓' }, 3600),
  C01: issueToken(DEFAULT_SECRET, { userId: 'C01', role: 'customer', displayName: '张桂兰' }, 3600),
  C02: issueToken(DEFAULT_SECRET, { userId: 'C02', role: 'customer', displayName: '李建国' }, 3600),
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

class SSEClient {
  constructor(token) {
    this.token = token;
    this.events = [];
    this.watchers = [];
    this.cursor = null;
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
            const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            let ev;
            try { ev = JSON.parse(dataLine.slice(6)); } catch (e) { continue; }
            if (ev && ev.eventId) {
              this.events.push(ev);
              this.cursor = ev.eventId;
              this.watchers = this.watchers.filter((w) => {
                if (w.pred(ev)) { w.resolve(ev); return false; }
                return true;
              });
            }
          }
        });
        resolve(this);
      });
      req.on('error', reject);
      req.end();
    });
  }
  waitFor(pred, ms = 1500) {
    const existing = this.events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待事件超时（' + ms + 'ms）')), ms);
      this.watchers.push({ pred, resolve: (e) => { clearTimeout(timer); resolve(e); } });
    });
  }
  close() { try { this.res.destroy(); } catch (e) { /* 已断开 */ } }
}

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write(`  ✔ ${name}\n`);
  } catch (e) {
    results.push({ name, ok: false, err: e.message });
    process.stdout.write(`  ✘ ${name}\n    ${e.message}\n`);
  }
}

(async () => {
  const srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => srv.server.once('listening', r));

  const opc = await new SSEClient(TOKENS.opc).open();
  const esc = await new SSEClient(TOKENS.E01).open();
  const cus = await new SSEClient(TOKENS.C01).open();
  const other = await new SSEClient(TOKENS.C02).open();
  const esc2 = await new SSEClient(TOKENS.E02).open();

  let orderId;
  let orderNo;
  let recordId;

  await step('R0 建单 → 派单 → 接单（过程记录前置：订单进入已接单）', async () => {
    const made = await rest('POST', '/api/actions', {
      token: TOKENS.C01,
      body: {
        actionId: 'r-create-1',
        action: 'dispatch',
        payload: { customerName: '张桂兰', customerPhone: '13500000086', appointmentAt: '2026-12-20T09:00:00+08:00', hospital: '市第一人民医院', items: [{ code: 'HALF_DAY' }, { code: 'PICKUP' }] },
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    orderId = made.body.order.id;
    orderNo = made.body.order.data.orderNo;
    const d = await rest('POST', '/api/actions', { token: TOKENS.opc, body: { actionId: 'r-dispatch-1', action: 'dispatch', orderId, payload: { escortId: 'E01' } } });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const a = await rest('POST', '/api/actions', { token: TOKENS.E01, body: { actionId: 'r-accept-1', action: 'accept', orderId } });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const before = await rest('GET', `/api/orders/${orderId}/records`, { token: TOKENS.opc });
    assert.equal(before.status, 200);
    assert.equal(before.body.records.length, 0, '签到前不应有过程记录');
    assert.equal(before.body.progress.state, 'READY');
  });

  await step('R1 到院签到 → 自动生成「到院」过程记录，三端同时收到 leave/arrive 留痕事件', async () => {
    const r = await rest('POST', '/api/actions', {
      token: TOKENS.E01,
      body: { actionId: 'r-start-1', action: 'start', orderId, payload: { location: { latitude: 31.2304, longitude: 121.4737 } } },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.record, '动作回执必须带自动生成的过程记录');
    assert.equal(r.body.record.nodeType, 'ARRIVE');
    recordId = r.body.record.recordId;
    const ev = await opc.waitFor((e) => e.type === 'visit_recorded' && e.orderId === orderId && e.nodeType === 'ARRIVE');
    assert.equal(ev.recordId, recordId);
    assert.ok(ev.timestamp, '事件必须带节点时间');
    const escEv = await esc.waitFor((e) => e.type === 'visit_recorded' && e.nodeType === 'ARRIVE');
    assert.equal(escEv.orderId, orderId);
    const cusEv = await cus.waitFor((e) => e.type === 'visit_recorded' && e.nodeType === 'ARRIVE');
    assert.ok(cusEv.summary.indexOf('到院') !== -1, cusEv.summary);
    const list = await rest('GET', `/api/orders/${orderId}/records`, { token: TOKENS.opc });
    const arrive = list.body.records.find((x) => x.nodeType === 'ARRIVE');
    const arriveRec = list.body.records.find((x) => x.nodeType === 'ARRIVE');
    assert.ok(arriveRec, '到院过程记录必须可查');
    assert.ok(arriveRec.occurredAt, '到院记录必须带节点时间');
    assert.ok(arriveRec.content, '到院记录必须带留痕内容');
    assert.ok(arriveRec.location && arriveRec.location.latitude === 31.2304, '到院记录必须保留签到定位：' + JSON.stringify(arriveRec.location));
    assert.equal(arrive.version, 1);
  });

  await step('R2 检查 / 取药 / 医嘱转述留痕 → 过程完成度 100%', async () => {
    for (const [nodeType, content] of [['EXAM', '已完成抽血（3 管）与腹部 B 超，排队约 40 分钟'], ['PHARMACY', '西药房 5 号窗口取药，共 4 种'], ['CONSULT', '内分泌科王医生：继续原方案，两周后复查'], ['INSTRUCTION', '医嘱：低盐饮食，每日监测血压，12 月 27 日复诊']]) {
      const r = await rest('POST', '/api/records', {
        token: TOKENS.E01,
        body: { actionId: `r-node-${nodeType}`, orderId, nodeType, payload: { content, photos: nodeType === 'PHARMACY' ? ['wxfile://pharmacy-1.jpg'] : [] } },
      });
      assert.equal(r.status, 201, `${nodeType}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.record.content, content);
    }
    const list = await rest('GET', `/api/orders/${orderId}/records`, { token: TOKENS.opc });
    assert.equal(list.body.progress.percent, 100, JSON.stringify(list.body.progress));
    assert.equal(list.body.progress.state, 'DONE');
    assert.equal(list.body.progress.missing.length, 0);
    assert.equal(list.body.records.length, 5);
  });

  await step('R3 无订单归属的记录不落库（订单不存在 → 404 且零写入）', async () => {
    const before = (await rest('GET', '/api/records', { token: TOKENS.opc })).body.totals.records;
    const r = await rest('POST', '/api/records', {
      token: TOKENS.E01,
      body: { actionId: 'r-orphan-1', orderId: 'OD-20261217-999', nodeType: 'CONSULT', payload: { content: '无归属记录' } },
    });
    assert.equal(r.status, 404);
    assert.ok(r.body.error.indexOf('订单不存在') !== -1, r.body.error);
    const r2 = await rest('POST', '/api/records', { token: TOKENS.E01, body: { actionId: 'r-orphan-2', nodeType: 'CONSULT', payload: { content: '缺订单编号' } } });
    assert.equal(r2.status, 400);
    const after = (await rest('GET', '/api/records', { token: TOKENS.opc })).body.totals.records;
    assert.equal(after, before, '拒绝的记录不得写入');
  });

  await step('R4 越权：未派给该陪诊员 / 客户录入 → 403 且零写入', async () => {
    const before = (await rest('GET', '/api/records', { token: TOKENS.opc })).body.totals.records;
    const notMine = await rest('POST', '/api/records', { token: TOKENS.E02, body: { actionId: 'r-bad-1', orderId, nodeType: 'REPORT', payload: { content: '越权' } } });
    assert.equal(notMine.status, 403);
    assert.ok(notMine.body.error.indexOf('未派给你') !== -1, notMine.body.error);
    const cust = await rest('POST', '/api/records', { token: TOKENS.C01, body: { actionId: 'r-bad-2', orderId, nodeType: 'REPORT', payload: { content: '客户不该能录' } } });
    assert.equal(cust.status, 403);
    const after = (await rest('GET', '/api/records', { token: TOKENS.opc })).body.totals.records;
    assert.equal(after, before);
  });

  await step('R5 未知节点 → 400；必填留痕缺失 → 400', async () => {
    const bad = await rest('POST', '/api/records', { token: TOKENS.E01, body: { actionId: 'r-bad-node', orderId, nodeType: 'UNKNOWN', payload: { content: 'x' } } });
    assert.equal(bad.status, 400);
    const empty = await rest('POST', '/api/records', { token: TOKENS.E01, body: { actionId: 'r-bad-empty', orderId, nodeType: 'REPORT', payload: {} } });
    assert.equal(empty.status, 400);
    assert.ok(empty.body.error.indexOf('留痕内容') !== -1, empty.body.error);
  });

  await step('R6 重录保留上一版（版本 +1，上一版内容可读）', async () => {
    const r = await rest('POST', '/api/records', { token: TOKENS.E01, body: { actionId: 'r-redo-1', orderId, nodeType: 'REPORT', payload: { content: '报告已代取，原件交客户' } } });
    assert.equal(r.status, 201);
    assert.equal(r.body.record.version, 1);
    const redo = await rest('POST', '/api/records', { token: TOKENS.E01, body: { actionId: 'r-redo-2', orderId, nodeType: 'REPORT', payload: { content: '报告已代取（补记：含 CT 片 1 张）' } } });
    assert.equal(redo.status, 201);
    assert.equal(redo.body.record.version, 2);
    assert.equal(redo.body.replaced, true);
    assert.equal(redo.body.previousVersion.content, '报告已代取，原件交客户');
  });

  await step('R7 幂等：同 actionId 重放只回放首次结果，不新增记录', async () => {
    const before = (await rest('GET', '/api/orders/' + orderId + '/records', { token: TOKENS.opc })).body.records.length;
    const r = await rest('POST', '/api/records', { token: TOKENS.E01, body: { actionId: 'r-redo-2', orderId, nodeType: 'REPORT', payload: { content: '重复提交' } } });
    assert.equal(r.status, 201);
    assert.equal(r.body.replay, true);
    const after = (await rest('GET', '/api/orders/' + orderId + '/records', { token: TOKENS.opc })).body.records.length;
    assert.equal(after, before, '重放不得新增记录');
  });

  await step('R8 订单详情过程时间线：节点时间/内容/操作人齐全，未留痕必录节点标注待补', async () => {
    const list = await rest('GET', `/api/orders/${orderId}/records`, { token: TOKENS.opc });
    const tl = list.body.timeline;
    const arrive = tl.find((n) => n.node === 'ARRIVE');
    assert.ok(arrive.done && arrive.occurredAt && arrive.content, '到院节点应可回溯（时间 + 留痕内容）');
    assert.equal(arrive.source, 'order-transition', '到院节点由订单流转自动留痕');
    const consult = tl.find((n) => n.node === 'CONSULT');
    assert.ok(consult.content.indexOf('两周后复查') !== -1);
    const leave = tl.find((n) => n.node === 'LEAVE');
    assert.equal(leave.done, false);
    assert.equal(leave.required, false);
    const register = tl.find((n) => n.node === 'REGISTER');
    assert.equal(register.done, false);
    assert.ok(register.hint, '未留痕节点必须给出补录提示');
  });

  await step('R9 过程汇总：按订单聚合的完成状态与节点计数', async () => {
    const r = await rest('GET', '/api/records/summary', { token: TOKENS.opc });
    assert.equal(r.status, 200);
    const dbg = JSON.stringify(r.body.totals);
    assert.equal(r.body.totals.orders, 1, dbg);
    assert.equal(r.body.totals.ordersWithRecords, 1, dbg);
    assert.ok(r.body.totals.records >= 6, 'records=' + dbg + ' status=' + JSON.stringify(r.body.byStatus) + ' nodes=' + JSON.stringify(Object.keys(r.body.byNode || {})));
    assert.equal(r.body.byStatus.DONE, 1, JSON.stringify(r.body.byStatus));
    assert.equal(r.body.byNode.ARRIVE.count, 1);
    assert.equal(r.body.byNode.REPORT.count, 1, '重录只计一条有效记录');
    assert.equal(r.body.totals.integrityOk, true, JSON.stringify(r.body.totals));
    assert.equal(r.body.items[0].orderNo, orderNo);
  });

  await step('R10 孤儿一致性：全部记录均可对应到订单', async () => {
    const r = await rest('GET', '/api/records', { token: TOKENS.opc });
    assert.equal(r.body.orphans.length, 0);
    assert.equal(r.body.unattached.length, 0);
    assert.equal(r.body.totals.orphanRecords, 0);
    const rows = r.body.rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].progress.state, 'DONE');
  });

  await step('R11 跨角色可见性：他人订单过程记录 403；陪诊员仅见自己单', async () => {
    const r = await rest('GET', `/api/orders/${orderId}/records`, { token: TOKENS.C02 });
    assert.equal(r.status, 403);
    const escList = await rest('GET', '/api/records', { token: TOKENS.E02 });
    assert.equal(escList.status, 200);
    assert.equal(escList.body.rows.length, 0, '未派给该陪诊员的订单不出现');
    const cusList = await rest('GET', '/api/records', { token: TOKENS.C01 });
    assert.equal(cusList.body.rows.length, 1);
    assert.equal(cusList.body.rows[0].orderId, orderId);
  });

  await step('R12 结束陪诊 → 过程记录保留并回传；已结清后不可再留痕', async () => {
    const c = await rest('POST', '/api/actions', { token: TOKENS.E01, body: { actionId: 'r-complete-1', action: 'complete', orderId, payload: { summary: '已陪同完成检查与取药，医嘱已转达家属' } } });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const s = await rest('POST', '/api/actions', { token: TOKENS.opc, body: { actionId: 'r-settle-1', action: 'settle', orderId, payload: { paidAmount: 352, payMethod: '微信' } } });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const list = await rest('GET', `/api/orders/${orderId}/records`, { token: TOKENS.opc });
    assert.ok(list.body.records.length >= 6);
    const late = await rest('POST', '/api/records', { token: TOKENS.E01, body: { actionId: 'r-late-1', orderId, nodeType: 'LEAVE', payload: { content: '结清后补录' } } });
    assert.equal(late.status, 409, JSON.stringify(late.body));
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(other.events.every((e) => e.orderId !== orderId), '无关客户不得收到该单过程记录事件');
    void esc2;
  });

  for (const c of [opc, esc, cus, other, esc2]) c.close();
  srv.transport.close();
  srv.bus.close();
  await new Promise((r) => srv.server.close(r));

  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n验收项 ${results.length} 个，通过 ${results.length - failed.length}，失败 ${failed.length}\n`);
  fs.writeFileSync(path.join(DATA, 'smoke-records.json'), JSON.stringify({ results, at: new Date().toISOString() }, null, 2));
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  process.stderr.write(e.stack + '\n');
  process.exit(2);
});
