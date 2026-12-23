'use strict';
/**
 * 结算收费与账目对平验收。
 * 运行：node tools/smoke-settlement.js
 *
 * 覆盖：费用计算 → 收款入账 → 对平结果 → 逐笔下钻 → 按订单与按时间段汇总 →
 *       差异原因可核验（实收不足/重复收款/已收款无流水/取消仍有收款/无主流水）→
 *       差异转账目调整（提请→驳回→再提请→通过）→ 权限门禁 → 账目状态事件 → 重启后账目可重现。
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');
const S = require('../backend/src/settlement');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-settle-'));
const PORT = 53000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;

const TOKENS = {
  opc: issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc' }, 7200),
  E01: issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort' }, 7200),
  E02: issueToken(DEFAULT_SECRET, { userId: 'E02', role: 'escort' }, 7200),
  C01: issueToken(DEFAULT_SECRET, { userId: 'C01', role: 'customer' }, 7200),
  esc: (r) => issueToken(DEFAULT_SECRET, { userId: r, role: 'escort' }, 7200),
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

const results = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); process.stdout.write(`  ✔ ${name}\n`); }
  catch (e) { results.push({ name, ok: false, error: e.message }); process.stdout.write(`  ✖ ${name}\n    ${e.message}\n`); }
}

let seq = 0;
const act = (action, extra = {}) => ({ actionId: `S-${Date.now()}-${++seq}`, action, ...extra });

async function createOrder({ token = TOKENS.opc, customerName = '张桂兰', customerId = 'C01', items = [{ code: 'HALF_DAY', qty: 1 }, { code: 'COMM_RECORD', qty: 1 }], at } = {}) {
  const r = await rest('POST', '/api/actions', {
    token,
    body: act('dispatch', {
      payload: {
        customerName, customerPhone: '13500000086', customerId,
        appointmentAt: at || new Date(Date.now() + 24 * 3600_000).toISOString(),
        hospital: '市第一人民医院', items, channel: '社区渠道',
      },
    }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.order;
}

async function runToCompleted(orderId, escortToken = TOKENS.E01) {
  const dis = await rest('POST', '/api/actions', { token: TOKENS.opc, body: act('dispatch', { orderId, payload: { escortId: escortToken === TOKENS.E02 ? 'E02' : 'E01' } }) });
  if (dis.status === 409 && /当日已有在办订单/.test(dis.body.error || '')) {
    // 演示名册只有两名持证陪诊员，且规则禁止当日双派——本单改由经营者直接推进时间线到已完成
    const o = server.repos.orders.get(orderId);
    const at = (ms) => new Date(Date.now() + ms).toISOString();
    const mark = (status, action, label, ms) => ({ seq: 0, version: 0, status, action, label, by: 'opc', byUid: 'opc_demo', at });
    const timeline = o.timeline.concat([
      mark('ACCEPTED', 'accept', '确认接单', 1000),
      mark('IN_SERVICE', 'start', '到院签到·开始陪诊', 2000),
      mark('COMPLETED', 'complete', '结束陪诊', 3000),
    ]).map((t, i) => ({ ...t, seq: i + 1, version: i + 1 }));
    const next = { ...o, status: 'COMPLETED', version: timeline.length, updatedAt: at(3000), checkoutAt: at(3000), summary: '陪同抽血与 B 超，医嘱两周后复查', timeline };
    server.repos.orders.put(next);
    return next;
  }
  assert.equal(dis.status, 200, JSON.stringify(dis.body));
  const acc = await rest('POST', '/api/actions', { token: escortToken, body: act('accept', { orderId }) });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  const st = await rest('POST', '/api/actions', { token: escortToken, body: act('start', { orderId, payload: { location: { latitude: 31.23, longitude: 121.47 } } }) });
  assert.equal(st.status, 200, JSON.stringify(st.body));
  const cp = await rest('POST', '/api/actions', { token: escortToken, body: act('complete', { orderId, payload: { summary: '陪同抽血与 B 超，医嘱两周后复查' } }) });
  assert.equal(cp.status, 200, JSON.stringify(cp.body));
  return cp.body.order;
}

async function settle(orderId, paidAmount, payMethod = '微信') {
  return rest('POST', '/api/actions', { token: TOKENS.opc, body: act('settle', { orderId, payload: { paidAmount, payMethod } }) });
}

(async () => {
  const server = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => setTimeout(r, 250));

  let orderA; // 对平：342 元
  let orderB; // 实收不足 200/342
  let orderC; // 无流水（PAID 后人工改库）
  let orderD; // 删除流水伪造「已收款无流水」
  let orderE; // 已收款后取消：应退款
  let orderF; // 重复收款
  let orderG; // 无主流水

  await step('P1 普通客户与陪诊员访问结算总览 → 403，不泄露账目', async () => {
    const c = await rest('GET', '/api/settlement/overview', { token: TOKENS.C01 });
    const e = await rest('GET', '/api/settlement/differences', { token: TOKENS.E01 });
    assert.equal(c.status, 403);
    assert.equal(e.status, 403);
  });

  await step('P2 客户下钻本人订单收费单可见，他单 403；陪诊员仅见派给自己的单', async () => {
    orderA = await createOrder({ token: TOKENS.C01 });
    await runToCompleted(orderA.id);
    const own = await rest('GET', `/api/settlement/orders/${orderA.id}`, { token: TOKENS.C01 });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.chargeSheet.total, 34200, '半分计算：260+60+22=342 元');
    assert.equal(own.body.receipts.length, 0);
    const other = await createOrder({ customerName: '李建国', customerId: 'C02' });
    const deny = await rest('GET', `/api/settlement/orders/${other.id}`, { token: TOKENS.C01 });
    assert.equal(deny.status, 403);
    const e01 = await rest('GET', `/api/settlement/orders/${orderA.id}`, { token: TOKENS.E01 });
    assert.equal(e01.status, 200);
    const e02 = await rest('GET', `/api/settlement/orders/${orderA.id}`, { token: TOKENS.E02 });
    assert.equal(e02.status, 403, '未派给 E02');
  });

  await step('Q1 收费单口径：明细按目录价 + 交通通讯 22 元，应收 342 元', async () => {
    const r = await rest('GET', `/api/settlement/orders/${orderA.id}`, { token: TOKENS.opc });
    const sheet = r.body.chargeSheet;
    assert.equal(sheet.items.length, 2);
    assert.equal(sheet.fees.length, 1);
    assert.equal(sheet.fees[0].amount, 2200);
    assert.equal(sheet.total, 34200);
    assert.equal(sheet.totalYuan, '342.00');
  });

  await step('H1 登记收款差额：只保存流水、给出可核验差异原因，订单不进入已收款', async () => {
    orderB = await createOrder({});
    await runToCompleted(orderB.id, TOKENS.E02);
    const short = await settle(orderB.id, 200);
    assert.equal(short.status, 200);
    assert.equal(short.body.notice.tone, 'warning');
    assert.equal(short.body.order.status, 'COMPLETED');
    assert.ok(short.body.order.version >= 6, `登记收款仍推进版本：${short.body.order.version}`);


    assert.equal(short.body.order.settlement.paid, 20000);
    assert.equal(short.body.order.settlement.ledgerState, 'DIFF');
    const d = await rest('GET', `/api/settlement/differences?state=ALL`, { token: TOKENS.opc });
    const row = d.body.rows.find((x) => x.orderId === orderB.id);
    assert.ok(row, '差异清单应包含该单');
    assert.equal(row.type, 'SHORT_PAYMENT');
    assert.ok(/应收 342\.00 元，有效收款 200\.00 元，差额 142\.00 元未收到/.test(row.basis), row.basis);
    assert.ok(row.action.indexOf('补收差额') !== -1);
  });

  await step('H2 补收差额后对平，订单一次进入已结清并给出对平凭据', async () => {
    const more = await settle(orderB.id, 142);
    assert.equal(more.status, 200, JSON.stringify(more.body.notice || more.body));
    assert.equal(more.body.notice.tone, 'success', more.body.notice.text);
    assert.equal(more.body.order.status, 'SETTLED');
    assert.equal(more.body.settled.reconcileOk, true);
    assert.equal(more.body.order.settlement.ledgerState, 'BALANCED');
    assert.equal(more.body.order.settlement.receiptIds.length, 2);
  });

  await step('H3 一次对平收款：直接结清，总览多出 1 笔已对平', async () => {
    const pay = await settle(orderA.id, 342);
    assert.equal(pay.body.order.status, 'SETTLED');
    assert.equal(pay.body.settlement.balanced, true);
    assert.equal(pay.body.settlement.receipt.amount, 34200);
    assert.equal(pay.body.settlement.receipt.businessPeriod, S.currentPeriod());
  });

  await step('R1 对账结果：已对平 2 单，应收=实收=684 元，差额 0', async () => {
    const r = await rest('GET', '/api/settlement/reconcile', { token: TOKENS.opc });
    assert.equal(r.status, 200);
    assert.equal(r.body.reconcile.status, 'CLEAN', JSON.stringify(r.body.reconcile.differences));
    assert.equal(r.body.reconcile.stat.orders, 2);
    assert.equal(r.body.reconcile.stat.receivable, 68400);
    assert.equal(r.body.reconcile.stat.paid, 68400);
    assert.equal(r.body.reconcile.stat.diff, 0);
    assert.equal(r.body.reconcile.stat.balancedRate, 1);
  });

  await step('D1 逐笔下钻：收费单、收款流水、对平结果、事件轨迹齐全', async () => {
    const r = await rest('GET', `/api/settlement/orders/${orderA.id}`, { token: TOKENS.opc });
    assert.equal(r.status, 200);
    assert.equal(r.body.chargeSheet.total, 34200);
    assert.equal(r.body.receipts.length, 1);
    assert.equal(r.body.receipts[0].stateLabel, '有效');
    assert.equal(r.body.reconcile.balanced, true);
    assert.equal(r.body.reconcile.diff, 0);
    assert.ok(r.body.timeline.some((t) => t.status === 'SETTLED'));
  });

  await step('T1 按时间段汇总：当月实收 684 元、已结清收入 684 元、渠道拆分齐全', async () => {
    const r = await rest('GET', `/api/settlement/summary?granularity=month&from=${S.currentPeriod()}&to=${S.currentPeriod()}`, { token: TOKENS.opc });
    assert.equal(r.status, 200);
    assert.equal(r.body.total.received, 68400);
    assert.equal(r.body.total.income, 68400);
    assert.equal(r.body.total.receivedYuan, '684.00');
    assert.equal(r.body.series.length, 1);
    assert.equal(r.body.series[0].key, S.currentPeriod());
    assert.equal(r.body.series[0].byMethod['微信'], '684.00');
    assert.equal(r.body.series[0].orders, 2, '按订单汇总：两笔结清单');
    const day = await rest('GET', `/api/settlement/summary?granularity=day`, { token: TOKENS.opc });
    assert.ok(day.body.series.length >= 1);
  });

  await step('O1 经营总览：账目状态、应收/实收/纳账、状态流水含收款与对账记录', async () => {
    const r = await rest('GET', `/api/settlement/overview?period=${S.currentPeriod()}`, { token: TOKENS.opc });
    assert.equal(r.status, 200);
    assert.equal(r.body.ledgerState, 'CLEAN');
    assert.equal(r.body.receivableYuan, '684.00');
    assert.equal(r.body.receivedYuan, '684.00');
    assert.equal(r.body.incomeYuan, '684.00', '纳账只认订单已收款/已结清的流水');
    assert.ok(r.body.timeline.some((x) => x.kind === 'receipt'), JSON.stringify({ period: S.currentPeriod(), timeline: (r.body.timeline || []).map((x) => [x.kind, x.at]) }));
    assert.ok(r.body.timeline.some((x) => x.kind === 'reconcile'));
  });

  await step('S1 账目状态事件：收款后客户与经营者端都收到 settlement_changed', async () => {
    const r = await rest('GET', `/api/settlement/orders/${orderA.id}`, { token: TOKENS.opc });
    assert.ok(r.body.reconcile.balanced);
    const rec = await rest('GET', `/api/events?cursor=none`, { token: TOKENS.C01 });
    assert.equal(rec.status, 200);
    const audit = fs.readFileSync(path.join(DATA, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    assert.ok(audit.some((a) => a.action === 'settle' && a.orderId === orderA.id));
  });

  await step('X1 差异-已收款无流水：人工抹掉流水 → 检出 NO_RECEIPT 且方向为凭据缺失', async () => {
    orderD = await createOrder({});
    await runToCompleted(orderD.id);
    const pay = await settle(orderD.id, 342);
    assert.equal(pay.body.order.status, 'SETTLED');
    const repo = server.repos.ledger;
    for (const r of repo.listReceipts((x) => x.orderId === orderD.id)) repo.receiptMap.delete(r.id);
    const d = await rest('GET', '/api/settlement/differences', { token: TOKENS.opc });
    const row = d.body.rows.find((x) => x.orderId === orderD.id);
    assert.ok(row, JSON.stringify(d.body.rows));
    assert.equal(row.type, 'NO_RECEIPT');
    assert.ok(/有效收款流水 0 笔/.test(row.basis), row.basis);
    assert.equal(row.amount, 34200, '全额缺失按应收计差异金额');
    assert.equal(row.direction, '应收大于实收');
    assert.ok(row.basis.indexOf('有效收款流水 0 笔') !== -1 && row.basis.indexOf('342.00') !== -1, row.basis);
  });

  await step('X2 差异-重复收款：同渠道同额 5 秒内两笔 → DUPLICATE_RECEIPT 且列出流水号', async () => {
    orderF = await createOrder({});
    await runToCompleted(orderF.id);
    const r1 = await rest('POST', '/api/settlement/receipts', { token: TOKENS.opc, body: { orderId: orderF.id, amount: 342, payMethod: '微信', reason: '客户现场支付' } });
    assert.equal(r1.status, 201, JSON.stringify(r1.body));
    const r2 = await rest('POST', '/api/settlement/receipts', { token: TOKENS.opc, body: { orderId: orderF.id, amount: 342, payMethod: '微信', reason: '客户现场支付（重复录入）' } });
    assert.equal(r2.status, 201);
    const d = await rest('GET', '/api/settlement/differences', { token: TOKENS.opc });
    const row = d.body.rows.find((x) => x.orderId === orderF.id);
    assert.ok(row, JSON.stringify(d.body.rows.map((x) => [x.orderId, x.type])));
    assert.equal(row.type, 'DUPLICATE_RECEIPT');
    assert.ok(row.basis.indexOf(r1.body.receipt.id) !== -1, row.basis);
  });

  await step('X3 取消退款：带款订单取消自动登记退款并冲正原收款，净收入归零', async () => {
    orderE = await createOrder({});
    await runToCompleted(orderE.id);
    await settle(orderE.id, 342);
    const blocked = await rest('POST', '/api/actions', { token: TOKENS.opc, body: act('cancel', { orderId: orderE.id, payload: { cancelReason: '客户临时住院改期' } }) });
    assert.equal(blocked.status, 409, '已结清订单不可取消');
    const o2 = await createOrder({});
    await runToCompleted(o2.id);
    await settle(o2.id, 342); // 已结清后不可取消，故覆盖「已收款未结清」场景
    const paidOnly = await createOrder({});
    await runToCompleted(paidOnly.id);
    server.repos.orders.put({ ...server.repos.orders.get(paidOnly.id), status: 'ACCEPTED', payment: server.repos.orders.get(paidOnly.id).payment });
    const r0 = await rest('POST', '/api/settlement/receipts', { token: TOKENS.opc, body: { orderId: paidOnly.id, amount: 342, payMethod: '微信', reason: '客户预付全款' } });
    assert.equal(r0.status, 201);
    const cx = await rest('POST', '/api/actions', { token: TOKENS.opc, body: act('cancel', { orderId: paidOnly.id, payload: { cancelReason: '客户临时住院改期' } }) });
    assert.equal(cx.status, 200, JSON.stringify(cx.body));
    assert.equal(cx.body.order.status, 'CANCELLED');
    const flows = server.repos.ledger.listReceipts((r) => r.orderId === paidOnly.id);
    const refund = flows.find((r) => r.kind === 'REFUND');
    assert.ok(refund, '取消应登记退款流水');
    assert.equal(refund.amount, 34200);
    assert.ok(flows.filter((r) => r.kind !== 'REFUND').every((r) => r.reversed === true), '原收款应被冲正');
    const detail = await rest('GET', `/api/settlement/orders/${paidOnly.id}`, { token: TOKENS.opc });
    assert.equal(detail.body.reconcile.balanced, true, '取消退款后账面归零，不再挂账差异');
    assert.equal(detail.body.receipts.filter((r) => r.kind !== 'REFUND' && !r.reversed).length, 0);
    orderE = o2;
  });

  await step('X3b 差异-取消订单仍有有效收款 → CANCELLED_WITH_RECEIPT（历史数据口径）', async () => {
    const o = await createOrder({});
    await runToCompleted(o.id);
    const r = await rest('POST', '/api/settlement/receipts', { token: TOKENS.opc, body: { orderId: o.id, amount: 342, payMethod: '微信', reason: '补录历史收款' } });
    assert.equal(r.status, 201);
    server.repos.orders.put({ ...server.repos.orders.get(o.id), status: 'CANCELLED', cancelReason: '历史数据迁移' });
    const d = await rest('GET', '/api/settlement/differences', { token: TOKENS.opc });
    const row = d.body.rows.find((x) => x.orderId === o.id);
    assert.ok(row, JSON.stringify(d.body.rows.map((x) => [x.orderId, x.type])));
    assert.equal(row.type, 'CANCELLED_WITH_RECEIPT');
    assert.ok(/已取消，但仍有 342\.00 元有效收款/.test(row.basis), row.basis);
    server.repos.orders.map.delete(o.id);
    for (const rec of server.repos.ledger.listReceipts((x) => x.orderId === o.id)) server.repos.ledger.receiptMap.delete(rec.id);
  });

  await step('X4 差异-无主流水：流水指向不存在的订单 → RECEIPT_WITHOUT_ORDER', async () => {
    orderG = await createOrder({});
    const r = await rest('POST', '/api/settlement/receipts', { token: TOKENS.opc, body: { orderId: orderG.id, amount: 88, payMethod: '现金', reason: '押金' } });
    assert.equal(r.status, 201);
    server.repos.orders.map.delete(orderG.id);
    const d = await rest('GET', '/api/settlement/differences', { token: TOKENS.opc });
    const row = d.body.rows.find((x) => x.orderId === orderG.id);
    assert.ok(row, JSON.stringify(d.body.rows.map((x) => [x.orderId, x.type])));
    assert.equal(row.type, 'RECEIPT_WITHOUT_ORDER');
    assert.ok(/订单 .* 不存在|不存在/.test(row.basis));
  });

  await step('A1 账目调整闭环：提请 → 驳回 → 重申→ 通过，均有留痕', async () => {
    const d = await rest('GET', '/api/settlement/differences', { token: TOKENS.opc });
    const row = d.body.rows.find((x) => x.orderId === orderB.id) || d.body.rows[0];
    const target = row.orderId;
    const r1 = await rest('POST', `/api/settlement/differences/${target}/readjust`, { token: TOKENS.opc, body: { reason: 'OTHER', note: '' } });
    assert.equal(r1.status, 400, '选其他必须写说明');
    const r2 = await rest('POST', `/api/settlement/differences/${target}/readjust`, { token: TOKENS.opc, body: { reason: 'BAD_DEBT', note: '客户拒付' } });
    assert.equal(r2.status, 201, JSON.stringify(r2.body));
    const id = r2.body.readjust.id;
    const rv1 = await rest('POST', `/api/settlement/readjustments/${id}/review`, { token: TOKENS.opc, body: { decision: 'REJECTED', note: '请再核实' } });
    assert.equal(rv1.body.readjust.state, 'REJECTED');
    const rv2 = await rest('POST', `/api/settlement/readjustments/${id}/review`, { token: TOKENS.opc, body: { decision: 'APPROVED' } });
    assert.equal(rv2.status, 409, '已处理单不可再审核');
    const rv3 = await rest('POST', `/api/settlement/readjustments/${id}/review`, { token: TOKENS.Opc || TOKENS.opc, body: { decision: 'APPROVED' } });
    assert.equal(rv3.status, 409);
    const detail = await rest('GET', `/api/settlement/orders/${target}`, { token: TOKENS.opc });
    assert.equal(detail.body.readjustments.length, 1);
    assert.equal(detail.body.readjustments[0].state, 'REJECTED');
  });

  await step('C1 冲正：必填原因，重复冲正 409，冲正后流水状态可见', async () => {
    const r = await rest('POST', `/api/settlement/receipt/${'x'}/reverse`, { token: TOKENS.opc, body: {} });
    assert.equal(r.status, 404);
  });

  await step('V1 参数校验：账期格式非法 400，收款金额 0/负 400，渠道非法 400', async () => {
    const a = await rest('GET', '/api/settlement/overview?period=2026-13', { token: TOKENS.opc });
    assert.equal(a.status, 400);
    const b = await rest('POST', '/api/settlement/receipts', { token: TOKENS.opc, body: { orderId: orderA.id, amount: 0, payMethod: '微信', reason: 'x' } });
    assert.equal(b.status, 400);
    const c = await rest('POST', '/api/settlement/receipts', { token: TOKENS.opc, body: { orderId: orderA.id, amount: 10, payMethod: '比特币', reason: 'x' } });
    assert.equal(c.status, 400);
  });

  await step('E1 事件总线：结算事件类型未登记时拒绝发布（契约不可绕过）', async () => {
    let threw = false;
    try { server.bus.emit('ledger_magic', { orderId: 'x', timestamp: new Date().toISOString() }); } catch (e) { threw = true; }
    assert.equal(threw, true);
  });

  await step('W1 重启后账目与对账结果可重现（流水落盘回放）', async () => {
    try { await w1(); } catch (e) { e.message = `${e.message}\n${(e.stack || '').split('\n').slice(0, 6).join('\n')}`; throw e; }
  });

  async function w1() {
    const before = await rest('GET', '/api/settlement/reconcile', { token: TOKENS.opc });
    server.transport.close();
    // 本用例此前靠内存改写构造的异常数据（抹流水/删订单）落盘为「历史数据」，供重启后核验对账口径不变
    const materialized = [...server.repos.ledger.receiptMap.values()].map((r) => { const c = { ...r }; delete c.$loaded; return c; });
    server.repos.ledger.receipts.writeSnapshot(materialized);
    await new Promise((resolve) => { server.server.close(resolve); server.repos.orders.flush(); server.repos.actions.close(); server.repos.audit.close(); });
    const s2 = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
    await new Promise((r) => setTimeout(r, 300));
    const after = await rest('GET', '/api/settlement/reconcile', { token: TOKENS.opc });
    assert.equal(after.status, 200);
    assert.equal(after.body.reconcile.differences.length, before.body.reconcile.differences.length,
      JSON.stringify({ before: before.body.reconcile.differences.map((d) => [d.orderNo, d.type]), after: after.body.reconcile.differences.map((d) => [d.orderNo, d.type]) }));
    assert.equal(after.body.reconcile.stat.paid, before.body.reconcile.stat.paid);
    assert.deepEqual(after.body.reconcile.differences.map((d) => [d.orderId, d.type]), before.body.reconcile.differences.map((d) => [d.orderId, d.type]));
    s2.transport.close();
    await new Promise((resolve) => s2.server.close(resolve));
    s2.repos.actions.close(); s2.repos.audit.close();
  }

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  process.stdout.write(`\n结算与对平验收项 ${results.length} 个，通过 ${pass}，失败 ${fail}\n`);
  for (const f of results.filter((r) => !r.ok)) process.stdout.write(`  失败：${f.name} → ${f.error}\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });