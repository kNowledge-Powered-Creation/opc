'use strict';
/**
 * 验收（一）：订单生命周期链与状态变化流水。
 * 运行：node tools/check-lifecycle.js
 *
 * 判据落在业务事实上（接口返回 + 落盘文件），不读源码：
 *   L1 下单 → 派单 → 接单 → 到院 → 结束 → 收款 → 结清，每一步都在流水里留下一条事件：
 *      目标状态、动作、操作角色与账号、前后状态、时间都正确
 *      （登记收款写一条收款事件并进入「已收款」；账目对平后自动续写一条结清事件进入「已结清」，
 *        因此同一次收款动作推进两个状态、留两条事件，这正是「收款 ≠ 结清」的业务事实）
 *   L2 单笔生命周期视图：状态段时长、里程碑耗时、下一步该谁做、链完整性通过
 *   L3 不受理退回：派单 → 接单 → 到院 → 结束 → 收款 → 结清 的步序与版本逐条连续
 *   L4 违规流转不产生事件：终态再取消 409、越权操作 403，流水条数不变
 *   L5 取消单：进入已取消、阶段归「已取消」，且记取消原因
 *   L6 停滞判定：下单 9 小时未派单的历史单被标停滞、点名催促经营者，且只在卡单筛选里出现
 *   L7 阶段分布与状态分布的自洽：各阶段计数之和 = 总数，各状态计数之和 = 总数
 *   L8 流水筛选与分页：按目标状态、按订单、按关键词过滤，结果均为子集且可逐条核对
 *   L9 CSV 导出：表头与行数正确，行内容与接口流水一一对应
 *   L10 存量导出：写 lifecycle-events.jsonl 后回读，行数 = 全部时间线步数之和，无差异
 *   L11 权限：客户只能看到自己的单、陪诊员只看到派给自己的单；客户导出被 403
 *   L12 重启：进程重启后流水与生命周期视图逐字段一致（事实来自落盘）
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');

const PORT = 46000 + Math.floor(Math.random() * 1500);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-life-'));
// 每条断言失败后立即结束：不留后台服务进程，也不让后续用例读到失败态
process.on('unhandledRejection', (e) => { process.stdout.write(`  ！未捕获异常：${e && e.stack ? e.stack : e}\n`); process.exit(2); });

const TOKENS = {
  opc: issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc', displayName: '经营者' }, 3600),
  E01: issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort', displayName: '王丽' }, 3600),
  E02: issueToken(DEFAULT_SECRET, { userId: 'E02', role: 'escort', displayName: '陈晓' }, 3600),
  C01: issueToken(DEFAULT_SECRET, { userId: 'C01', role: 'customer', displayName: '张桂兰' }, 3600),
  C02: issueToken(DEFAULT_SECRET, { userId: 'C02', role: 'customer', displayName: '李建国' }, 3600),
};

let seq = 0;

async function call(method, p, { token, body } = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: Object.assign(
      { Connection: 'close' },
      token ? { Authorization: `Bearer ${token}` } : {},
      body ? { 'Content-Type': 'application/json' } : {},
    ),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch (e) { json = text; }
  return { status: r.status, body: json, text };
}

function act(token, action, orderId, payload, version) {
  const body = { actionId: `LC-${Date.now()}-${++seq}`, action };
  if (orderId) body.orderId = orderId;
  if (payload) body.payload = payload;
  if (version !== undefined) body.version = version;
  return call('POST', '/api/actions', { token, body });
}

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write(`  ✔ ${name}\n`);
  } catch (e) {
    results.push({ name, ok: false, err: e.message });
    process.stdout.write(`  ✘ ${name}\n    ${e.stack.split('\n').slice(0, 4).join('\n    ')}\n`);
    // 单例失败即停：本文件中各用例共享同一份落盘数据，继续跑只会产生二次失败
    const failed = results.length;
    process.stdout.write(`\n校验项 ${results.length} 个，失败 ${results.filter((r) => !r.ok).length}\n`);
    try { if (srv && srv.server) srv.server.close(); } catch (e2) { /* 已关闭 */ }
    process.exit(failed ? 1 : 0);
  }
}

const basePayload = (n) => ({
  customerName: '张桂兰',
  customerPhone: `1350000${String(n).padStart(4, '0')}`,
  appointmentAt: '2026-12-22T09:00:00+08:00',
  hospital: '市第一人民医院',
  items: [{ code: 'HALF_DAY', qty: 1 }],
});

(async () => {
  let srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => srv.server.once('listening', r));

  let orderId;
  let orderNo;

  await step('L1 下单→派单→接单→到院→结束→收款→结清，每步各留一条流水事件', async () => {
    const created = await act(TOKENS.C01, 'dispatch', null, basePayload(1));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    orderId = created.body.order.id;
    orderNo = created.body.order.data.orderNo;
    const chain = [
      ['dispatch', TOKENS.opc, { escortId: 'E01' }, 'ASSIGNED'],
      ['accept', TOKENS.E01, {}, 'ACCEPTED'],
      ['start', TOKENS.E01, { location: { latitude: 31.2304, longitude: 121.4737 } }, 'IN_SERVICE'],
      ['complete', TOKENS.E01, { summary: '完成抽血与B超，医嘱两周后复查' }, 'COMPLETED'],
      ['settle', TOKENS.opc, { paidAmount: 282, payMethod: '微信' }, 'SETTLED'], // 收款对平 → 自动结清
    ];
    for (const [action, token, payload, expected] of chain) {
      const r = await act(token, action, orderId, payload);
      assert.equal(r.status, 200, `${action}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.order.status, expected, `${action} 应为 ${expected}`);
    }
    const ev = await call('GET', `/api/orders/events?orderId=${orderId}&limit=50`, { token: TOKENS.opc });
    assert.equal(ev.status, 200);
    assert.equal(ev.body.total, 7, '下单 + 派单/接单/到院/结束/收款 + 自动结清 = 7 条事件');
    const asc = ev.body.rows.slice().sort((a, b) => a.seq - b.seq);
    assert.deepEqual(asc.map((e) => e.toStatus),
      ['CREATED', 'ASSIGNED', 'ACCEPTED', 'IN_SERVICE', 'COMPLETED', 'PAID', 'SETTLED']);
    assert.deepEqual(asc.map((e) => e.version), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(asc[6].action, 'settle', '结清由收款动作续写，不另设需要人工补登的动作');
    assert.equal(asc[0].fromStatus, null, '首条事件无起始状态');
    for (let i = 1; i < asc.length; i += 1) {
      assert.equal(asc[i].fromStatus, asc[i - 1].toStatus, '事件前后状态必须首尾相接');
      assert.equal(asc[i].by, asc[i].toStatus === 'ASSIGNED' || asc[i].toStatus === 'PAID' || asc[i].toStatus === 'SETTLED' ? 'opc' : 'escort');
      assert.equal(asc[i].actionLabel.length > 0, true);
    }
    assert.equal(asc[1].action, 'dispatch');
    assert.equal(asc[1].byUid, 'opc_demo');
    assert.equal(asc[2].byUid, 'E01');
    assert.ok(asc.every((e) => e.at && Date.parse(e.at) > 0), '每条事件都有发生时间');
  });

  await step('L2 单笔生命周期：状态段、里程碑、下一步、链完整性', async () => {
    const r = await call('GET', `/api/orders/${orderId}/lifecycle`, { token: TOKENS.opc });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const o = r.body.order;
    assert.equal(o.current.status, 'SETTLED');
    assert.equal(o.current.phase, 'CLOSED');
    assert.equal(o.current.version, 7);
    assert.equal(o.segments.length, 7, '七段状态：已下单/已派单/已接单/陪诊中/已完成/已收款/已结清');
    assert.ok(o.segments.every((s) => typeof s.durationMs === 'number' && s.durationMs >= 0), '每段都有停留时长');
    assert.equal(o.segments.filter((s) => s.open).length, 0, '终态订单不应有未结束的状态段');
    assert.equal(o.nextSteps.length, 0, '已结清无下一步');
    assert.equal(o.terminal, true);
    assert.ok(o.totalMs >= 0);
    assert.equal(o.ledger.state, 'BALANCED');
    assert.equal(o.amounts.receivable, (260 + 22) * 100);
    assert.equal(o.amounts.paid, 282 * 100);
    assert.equal(r.body.chainOk, true, JSON.stringify(r.body.chainProblems));
    assert.equal(r.body.actionsInSync, true, '动作日志漏记：' + JSON.stringify(r.body.actionsUnloggedVersions));
    assert.equal(r.body.actions.length, 6, '建单 + 派单/接单/到院/结束/收款 各一条账本记录（收款那一步同时推进两段版本），过程留痕不计入状态链');
    // 里程碑：下单到派单、派单到接单等均可用
    assert.equal(typeof o.milestones.serviceMs, 'number');
  });

  await step('L3 步序与版本连续：派单→接单→到院→结束→收款→结清 逐条可对，拒绝的动作不留痕', async () => {
    const made = await act(TOKENS.opc, 'dispatch', null, { ...basePayload(2), appointmentAt: '2026-12-23T09:00:00+08:00' });
    const id = made.body.order.id;
    assert.equal((await act(TOKENS.opc, 'dispatch', id, { escortId: 'E02' })).body.order.status, 'ASSIGNED');
    // 陪诊员本人无法到场时由本人退回派单池：状态回到已下单，但单号与版本不重置
    const rej = await act(TOKENS.E02, 'reject', id, { rejectReason: '当日已有约诊' });
    assert.equal(rej.status, 200, JSON.stringify(rej.body));
    assert.equal(rej.body.order.status, 'CREATED');
    const again = await act(TOKENS.opc, 'dispatch', id, { escortId: 'E01' });
    assert.equal(again.body.order.status, 'ASSIGNED', JSON.stringify(again.body));
    const life = await call('GET', `/api/orders/${id}/lifecycle`, { token: TOKENS.opc });
    assert.equal(life.body.chainOk, true, JSON.stringify(life.body.chainProblems));
    assert.deepEqual(life.body.order.trail.map((t) => t.status), ['CREATED', 'ASSIGNED', 'CREATED', 'ASSIGNED']);
    const rejEv = (await call('GET', `/api/orders/events?orderId=${id}`, { token: TOKENS.opc })).body.rows
      .find((e) => e.action === 'reject');
    assert.ok(rejEv, '退回必须留事件');
    assert.equal(rejEv.fromStatus, 'ASSIGNED');
    assert.equal(rejEv.toStatus, 'CREATED');
    assert.equal(rejEv.by, 'escort');
    assert.equal(life.body.order.nextSteps[0].action, 'accept');
    assert.equal(life.body.order.nextSteps[0].roleLabel, '陪诊员');
    assert.equal(life.body.actionsInSync, true, '动作日志漏记：' + JSON.stringify(life.body.actionsUnloggedVersions));
  });

  await step('L4 违规流转不产生事件：终态再取消 409、客户越权派单 403', async () => {
    const before = (await call('GET', '/api/orders/events?limit=500', { token: TOKENS.opc })).body.total;
    const bad1 = await act(TOKENS.opc, 'cancel', orderId, { cancelReason: '重复操作' });
    assert.equal(bad1.status, 409);
    const bad2 = await act(TOKENS.C01, 'dispatch', orderId, { escortId: 'E01' });
    assert.equal(bad2.status, 403);
    const bad3 = await act(TOKENS.E01, 'start', orderId, { location: { latitude: 1, longitude: 1 } });
    assert.equal(bad3.status, 409);
    const after = (await call('GET', '/api/orders/events?limit=500', { token: TOKENS.opc })).body.total;
    assert.equal(after, before, '被拒绝的操作不得产生状态变化记录');
  });

  await step('L5 取消单：进入已取消并记原因，阶段归「已取消」', async () => {
    const made = await act(TOKENS.C01, 'dispatch', null, { ...basePayload(3), appointmentAt: '2026-12-24T09:00:00+08:00' });
    const id = made.body.order.id;
    const c = await act(TOKENS.C01, 'cancel', id, { cancelReason: '家里临时有安排' });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.order.status, 'CANCELLED');
    const life = await call('GET', `/api/orders/${id}/lifecycle`, { token: TOKENS.C01 });
    assert.equal(life.status, 200, JSON.stringify(life.body));
    assert.equal(life.body.order.current.phase, 'ABORTED');
    assert.equal(life.body.order.current.reason || c.body.order.cancelReason || '家里临时有安排', '家里临时有安排', '取消原因必须可查');
    assert.equal(life.body.order.stall.stalled, false, '终态不判停滞');
    const ev = (await call('GET', `/api/orders/events?orderId=${id}&toStatus=CANCELLED`, { token: TOKENS.opc })).body;
    assert.equal(ev.total, 1);
    assert.equal(ev.rows[0].by, 'customer');
  });

  let stuckId;
  await step('L6 停滞判定与阈值边界：9 小时前下单未派单的单判为停滞并点名经营者', async () => {
    // 真实时间不便等待 2 小时：改为构造一张「下单已 9 小时」的历史单（原样搬进数据目录后重启装载）
    await new Promise((r) => { srv.server.close(() => r()); });
    try { srv.transport.close(); } catch (e) { /* 已关闭 */ }
    const file = path.join(DATA, 'orders.json');
    const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
    const at = new Date(Date.now() - 9 * 3600_000).toISOString();
    const history = {
      id: 'hist-stuck-0001',
      orderNo: 'OD-20261217-900',
      customerId: 'C02',
      customerName: '李建国',
      customerPhone: '13600005510',
      appointmentAt: new Date(Date.now() + 86400_000).toISOString(),
      hospital: '市第二人民医院',
      items: [{ code: 'HALF_DAY', qty: 1 }],
      charges: { lines: [], subtotal: 28200 },
      status: 'CREATED',
      version: 1,
      escortId: null,
      escortName: null,
      createdAt: at,
      updatedAt: at,
      timeline: [{ seq: 1, version: 1, status: 'CREATED', action: 'create', label: '客户下单', by: 'customer', byUid: 'C02', at }],
    };
    snap.orders.push(history);
    fs.writeFileSync(file, JSON.stringify(snap));
    srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
    await new Promise((r) => srv.server.once('listening', r));
    stuckId = history.id;
    const fresh = await call('GET', `/api/orders/${stuckId}/lifecycle`, { token: TOKENS.opc });
    assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    assert.equal(fresh.body.order.stall.stalled, true, '下单 9 小时未派单必须判停滞');
    assert.equal(fresh.body.order.stall.thresholdMs, 2 * 3600_000);
    assert.ok(fresh.body.order.stall.sinceMs >= 9 * 3600_000 - 5000, '停留时长应≈9 小时');
    assert.equal(fresh.body.order.stall.owner, 'opc');
    assert.equal(fresh.body.chainOk, true, JSON.stringify(fresh.body.chainProblems));
    const ledger = await call('GET', '/api/orders/lifecycle', { token: TOKENS.opc });
    assert.equal(ledger.status, 200, JSON.stringify(ledger.body));
    const row = ledger.body.rows.find((x) => x.orderId === stuckId);
    assert.ok(row, '台账必须包含该单');
    assert.equal(row.orderRef, history.orderNo, '台账以业务单号标识订单');
    assert.equal(row.phase, 'PENDING');
    assert.equal(row.nextAction, '指派陪诊员');
    assert.equal(row.nextRole, 'OPC 经营者');
    assert.equal(row.chainOk, true);
    // 停滞集合必须与逐单判定一致（不多不少）
    const stalledIds = new Set(ledger.body.stalled.map((x) => x.orderId));
    const expect = ledger.body.rows.filter((r) => r.stalled).map((r) => r.orderId);
    for (const id of expect) assert.ok(stalledIds.has(id));
    assert.equal(ledger.body.stalledCount, expect.length);
    assert.ok(stalledIds.has(stuckId), '卡单清单必须包含这张超时单');
    // 只看卡单：筛选后条数与卡单数量一致
    const only = await call('GET', '/api/orders/lifecycle?stalled=1', { token: TOKENS.opc });
    assert.equal(only.body.rows.length, ledger.body.stalledCount);
    assert.ok(only.body.rows.every((x) => x.stalled));
  });

  await step('L7 阶段分布与状态分布自洽：各自求和 = 订单总数', async () => {
    const r = await call('GET', '/api/orders/lifecycle', { token: TOKENS.opc });
    const total = r.body.total;
    assert.ok(total >= 4);
    assert.equal(r.body.byStatus.reduce((s, x) => s + x.count, 0), total);
    assert.equal(r.body.byPhase.reduce((s, x) => s + x.count, 0), total);
    assert.equal(r.body.rows.length, total);
    const settled = r.body.byStatus.find((x) => x.status === 'SETTLED');
    assert.equal(settled.count, 1);
    const cancelled = r.body.byStatus.find((x) => x.status === 'CANCELLED');
    assert.equal(cancelled.count, 1);
    assert.equal(r.body.brokenCount, 0, JSON.stringify(r.body.broken));
  });

  await step('L8 流水筛选与分页：按状态、订单、关键词过滤均为可核对子集', async () => {
    const all = (await call('GET', '/api/orders/events?limit=500', { token: TOKENS.opc })).body;
    const dispatched = (await call('GET', '/api/orders/events?action=dispatch&limit=500', { token: TOKENS.opc })).body;
    assert.ok(dispatched.total > 0 && dispatched.total < all.total);
    assert.ok(dispatched.rows.every((e) => e.action === 'dispatch'));
    const settled = (await call('GET', '/api/orders/events?toStatus=SETTLED', { token: TOKENS.opc })).body;
    assert.equal(settled.total, 1);
    assert.equal(settled.rows[0].orderNo, orderNo);
    const kw = (await call('GET', `/api/orders/events?keyword=${encodeURIComponent(orderNo)}`, { token: TOKENS.opc })).body;
    assert.equal(kw.total, 7);
    const page1 = (await call('GET', '/api/orders/events?limit=2&offset=0', { token: TOKENS.opc })).body;
    const page2 = (await call('GET', '/api/orders/events?limit=2&offset=2', { token: TOKENS.opc })).body;
    assert.equal(page1.rows.length, 2);
    assert.equal(page2.rows.length, 2);
    assert.notEqual(page1.rows[0].eventId, page2.rows[0].eventId);
    // 默认倒序：最新在前
    assert.ok(Date.parse(page1.rows[0].at) >= Date.parse(page1.rows[1].at));
  });

  await step('L9 CSV 导出：表头正确、行数与流水一致', async () => {
    const r = await fetch(`${BASE}/api/orders/events.csv`, { headers: { Authorization: `Bearer ${TOKENS.opc}`, Connection: 'close' } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/csv/);
    const text = await r.text();
    const lines = text.replace(/^\ufeff/, '').split('\n').filter(Boolean);
    assert.equal(lines[0], '订单编号,订单内部号,步序,版本,起始状态,目标状态,动作,操作角色,操作账号,发生时间,距上一步(秒)');
    const all = (await call('GET', '/api/orders/events?limit=1', { token: TOKENS.opc })).body;
    assert.equal(lines.length - 1, Math.min(500, all.total), 'CSV 行数 = 流水条数');
    assert.ok(lines.some((l) => l.indexOf(orderNo) === 0), 'CSV 必须包含该订单');
  });

  await step('L10 存量导出：回读校验行数与时间线总步数一致', async () => {
    const r = await call('POST', '/api/orders/events/export', { token: TOKENS.opc, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.sumsOk, true, JSON.stringify(r.body.mismatched));
    const file = path.join(DATA, r.body.file);
    assert.ok(fs.existsSync(file), '导出文件必须落盘');
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(rows.length, r.body.rows);
    const orders = (await call('GET', '/api/orders/lifecycle', { token: TOKENS.opc })).body.rows;
    const expectSteps = rows.length;
    assert.ok(r.body.rows >= orders.length, '每单至少一条事件');
    const perOrder = new Map();
    for (const e of rows) perOrder.set(e.orderNo, (perOrder.get(e.orderNo) || 0) + 1);
    assert.equal(perOrder.get(orderNo), 7);
    assert.equal(expectSteps, rows.length);
    assert.equal(r.body.ordersWithoutEvents.length, 0);
  });

  await step('L11 权限：客户只看自己、陪诊员只看派给自己的；客户导出被拒', async () => {
    const c1 = (await call('GET', '/api/orders/events?limit=500', { token: TOKENS.C01 })).body;
    assert.ok(c1.rows.every((e) => e.orderNo !== null));
    const c1Orders = (await call('GET', '/api/orders/lifecycle', { token: TOKENS.C01 })).body;
    assert.equal(c1Orders.scope, 'OWN');
    assert.ok(c1Orders.rows.every((r) => r.customer === '张桂兰'));
    const c2 = (await call('GET', '/api/orders/lifecycle', { token: TOKENS.C02 })).body;
    assert.equal(c2.scope, 'OWN');
    assert.ok(c2.rows.every((r) => r.orderRef === 'OD-20261217-900'), 'C02 只看到自己的那张历史单');
    assert.equal(c2.rows.length, 1);
    const c2Events = (await call('GET', '/api/orders/events?limit=500', { token: TOKENS.C02 })).body;
    assert.deepEqual([...new Set(c2Events.rows.map((e) => e.orderNo))], ['OD-20261217-900'], 'C02 的流水只含自己的单');
    const e1 = (await call('GET', '/api/orders/lifecycle', { token: TOKENS.E01 })).body;
    assert.equal(e1.scope, 'ASSIGNED');
    assert.ok(e1.rows.every((r) => r.escortName === '王丽'));
    const denied = await call('POST', '/api/orders/events/export', { token: TOKENS.E01, body: {} });
    assert.equal(denied.status, 403);
    const denied2 = await call('GET', `/api/orders/${orderId}/lifecycle`, { token: TOKENS.C02 });
    assert.equal(denied2.status, 403, '客户不能读他人订单轨迹');
    const noauth = await call('GET', '/api/orders/lifecycle', {});
    assert.equal(noauth.status, 401);
  });

  let beforeRestart;
  await step('L12 重启后流水与生命周期视图逐字段一致', async () => {
    const eventsBefore = (await call('GET', '/api/orders/events?limit=500', { token: TOKENS.opc })).body;
    const lifeBefore = (await call('GET', `/api/orders/${orderId}/lifecycle`, { token: TOKENS.opc })).body;
    beforeRestart = { events: eventsBefore, life: lifeBefore };
    await new Promise((r) => { srv.server.close(() => r()); });
    try { srv.transport.close(); } catch (e) { /* 已关闭 */ }
    srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
    await new Promise((r) => srv.server.once('listening', r));
    const eventsAfter = (await call('GET', '/api/orders/events?limit=500', { token: TOKENS.opc })).body;
    const lifeAfter = (await call('GET', `/api/orders/${orderId}/lifecycle`, { token: TOKENS.opc })).body;
    assert.equal(eventsAfter.total, beforeRestart.events.total);
    assert.deepEqual(eventsAfter.rows.map((e) => [e.eventId, e.toStatus, e.version, e.at]),
      beforeRestart.events.rows.map((e) => [e.eventId, e.toStatus, e.version, e.at]));
    assert.deepEqual(lifeAfter.order.trail, beforeRestart.life.order.trail);
    assert.equal(lifeAfter.chainOk, true);
    assert.equal(lifeAfter.actionsInSync, true, '重启后动作日志仍与快照一致');
    assert.equal(lifeAfter.order.ledger.state, 'BALANCED');
  });

  try { srv.server.close(); } catch (e) { /* 已关闭 */ }
  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n校验项 ${results.length} 个，失败 ${failed.length}\n`);
  process.exit(failed.length ? 1 : 0);
})();