'use strict';
/**
 * 费用计算与收款记录验收（结算收费模块的计算层）。
 * 运行：node tools/smoke-pricing.js
 *
 * 覆盖：
 *   K1 价目与建单同源：收费单 = 建单时算出的应收（分），交通通讯必收
 *   K2 数量与多品项：单价 × 数量，小时累加
 *   K3 加时：按小时计价，越界拒绝
 *   K4 耗材加项：定额；代购垫付：按实报，不填金额拒绝
 *   K5 优惠：元进分出、逐行负数入账，超过应收费/超过 50% 拒绝
 *   K6 交通减免：指定减免后应收相应下降
 *   K7 试算接口：与建单结果逐分一致，非法参数 400，非法角色 403
 *   K8 收费单回显：明细分类齐全（服务/交通/加项/优惠），合计 = 各项之和
 *   K9 收款记录：金额与渠道入账，应收差额按对平口径即时给出
 *   K10 订单视图带账目状态：已收款订单的结算摘要与收费单同值
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-price-'));
const PORT = 51000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;

const T = {
  opc: issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc' }, 7200),
  E01: issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort' }, 7200),
  C01: issueToken(DEFAULT_SECRET, { userId: 'C01', role: 'customer' }, 7200),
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

const results = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); process.stdout.write(`  ✔ ${name}\n`); }
  catch (e) { results.push({ name, ok: false, error: e.message }); process.stdout.write(`  ✖ ${name}\n    ${e.message}\n`); }
}

let seq = 0;
const act = (action, extra = {}) => ({ actionId: `P-${Date.now()}-${++seq}`, action, ...extra });

async function create(payload, token = T.opc) {
  return rest('POST', '/api/actions', {
    token,
    body: act('dispatch', {
      payload: Object.assign({
        customerName: '张桂兰', customerPhone: '13500000086',
        appointmentAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
        hospital: '市第一人民医院', channel: '社区推广',
      }, payload),
    }),
  });
}

(async () => {
  const server = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => setTimeout(r, 250));

  let orderA;
  let orderB;

  await step('K1 价目与建单同源：收费单 = 建单应收，交通通讯必收', async () => {
    const r = await create({ items: [{ code: 'HALF_DAY', qty: 1 }, { code: 'COMM_RECORD', qty: 1 }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    orderA = r.body.order;
    assert.equal(orderA.data.charges.subtotal, 34200, '260 + 60 + 22 = 342 元');
    const sheet = await rest('GET', `/api/settlement/orders/${orderA.id}`, { token: T.opc });
    assert.equal(sheet.status, 200);
    assert.equal(sheet.body.chargeSheet.total, orderA.data.charges.subtotal);
    assert.equal(sheet.body.chargeSheet.transportFee, 2200);
    assert.equal(sheet.body.chargeSheet.transportFeeYuan, '22.00');
  });

  await step('K2 数量与多品项：单价 × 数量，标准时长累加', async () => {
    const r = await create({ items: [{ code: 'EXAM_ESCORT', qty: 2 }, { code: 'PICKUP', qty: 1 }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    orderB = r.body.order;
    const c = orderB.data.charges;
    assert.equal(c.serviceTotal, 27000, '100×2 + 70 = 270 元');
    assert.equal(c.subtotal, 29200, '270 + 22 = 292 元');
    assert.equal(c.hours, 4, '1.5×2 + 1.0 = 4 小时');
    const q = await rest('GET', '/api/settlement/charge?items=EXAM_ESCORT:2,PICKUP:1', { token: T.opc });
    assert.equal(q.body.quote.total, c.subtotal, '试算与建单逐分一致');
  });

  await step('K3 加时：按小时计价，越界拒绝', async () => {
    const r = await create({ items: [{ code: 'HALF_DAY', qty: 1 }], extraHours: 1.5 });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.order.data.charges.addonTotal, 9750, '65 × 1.5 = 97.50 元');
    assert.equal(r.body.order.data.charges.subtotal, 37950, '260 + 22 + 97.5 = 379.5 元');
    const bad = await create({ items: [{ code: 'HALF_DAY', qty: 1 }], extraHours: 20 });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'BAD_EXTRA_HOURS');
  });

  await step('K4 加项：耗材定额，代购垫付按实报且必须填金额', async () => {
    const r = await create({ items: [{ code: 'HALF_DAY', qty: 1 }], addons: [{ code: 'SUPPLY', qty: 2 }, { code: 'MED_ADVANCE', price: 136.5, note: '代购降压药' }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const c = r.body.order.data.charges;
    assert.equal(c.addonTotal, 19650, '30×2 + 136.5 = 196.5 元');
    assert.equal(c.subtotal, 47850, '260 + 22 + 196.5 = 478.5 元');
    const noPrice = await create({ items: [{ code: 'HALF_DAY', qty: 1 }], addons: [{ code: 'MED_ADVANCE' }] });
    assert.equal(noPrice.status, 400);
    assert.equal(noPrice.body.code, 'BAD_ADDON');
    const unknown = await create({ items: [{ code: 'HALF_DAY', qty: 1 }], addons: [{ code: 'MAGIC' }] });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.code, 'BAD_ADDON');
  });

  await step('K5 优惠：元进分出、逐行负数入账，越界拒绝', async () => {
    const r = await create({ items: [{ code: 'HALF_DAY', qty: 1 }], discount: 30 });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const c = r.body.order.data.charges;
    assert.equal(c.discount, 3000);
    assert.equal(c.subtotal, 25200, '260 + 22 − 30 = 252 元');
    const line = c.lines.find((l) => l.kind === 'discount');
    assert.equal(line.amount, -3000);
    const over = await create({ items: [{ code: 'HALF_DAY', qty: 1 }], discount: 999 });
    assert.equal(over.status, 400);
    assert.equal(over.body.code, 'BAD_DISCOUNT');
    const tooDeep = await create({ items: [{ code: 'FULL_DAY', qty: 1 }], discount: 300 });
    assert.equal(tooDeep.status, 400, '优惠上限为应收费的 50%');
    assert.ok(/优惠不得超过/.test(tooDeep.body.error), tooDeep.body.error);
  });

  await step('K6 交通减免：减免后应收相应下降，逐行仍可读', async () => {
    const r = await create({ items: [{ code: 'HALF_DAY', qty: 1 }], freeTransport: true });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.order.data.charges.transportFee, 0);
    assert.equal(r.body.order.data.charges.subtotal, 26000);
    assert.equal(r.body.order.data.charges.freeTransport, true);
  });

  await step('K7 试算接口：与建单逐分一致，非法参数 400，非法角色 403', async () => {
    const q = await rest('GET', '/api/settlement/charge?items=HALF_DAY:1,COMM_RECORD:1&extraHours=1&discount=20', { token: T.opc });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    const created = await create({ items: [{ code: 'HALF_DAY', qty: 1 }, { code: 'COMM_RECORD', qty: 1 }], extraHours: 1, discount: 20 });
    assert.equal(created.status, 201);
    assert.equal(q.body.quote.total, created.body.order.data.charges.subtotal);
    assert.equal(q.body.quote.totalYuan, '387.00');
    const bad = await rest('GET', '/api/settlement/charge?items=NOPE:1', { token: T.opc });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'BAD_ITEM');
    const deny = await rest('GET', '/api/settlement/charge?items=HALF_DAY:1', { token: T.C01 });
    assert.equal(deny.status, 403);
    const meta = await rest('GET', '/api/settlement/meta', { token: T.opc });
    assert.equal(meta.body.addons.length, 3);
    assert.equal(meta.body.maxDiscountPct, 0.5);
  });

  await step('K8 收费单回显：明细分类齐全，合计 = 各项之和', async () => {
    const r = await create({ items: [{ code: 'HALF_DAY', qty: 1 }], extraHours: 2, addons: [{ code: 'SUPPLY', qty: 1 }], discount: 40 });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const sheet = await rest('GET', `/api/settlement/orders/${r.body.order.id}`, { token: T.opc });
    assert.equal(sheet.status, 200, JSON.stringify(sheet.body));
    const sh = sheet.body.chargeSheet;
    assert.equal(sh.items.length, 1);
    assert.equal(sh.fees.length, 1);
    assert.equal(sh.addons.length, 3, '加时 + 耗材 + 优惠');
    assert.equal(sh.discount, 4000);
    const sum = sh.items.concat(sh.fees, sh.addons).reduce((s, l) => s + l.amount, 0);
    assert.equal(sum, sh.total, '合计必须等于逐行金额之和（含优惠负数行）');
    assert.equal(sh.total, 26000 + 2200 + 13000 + 3000 - 4000);
    assert.equal(sh.serviceTotalYuan, '260.00');
    assert.equal(sh.grossYuan, '442.00');
    assert.equal(sh.totalYuan, '402.00');
  });

  await step('K9 收款记录：金额与渠道入账，差额按对平口径即时给出', async () => {
    const o = (await create({ items: [{ code: 'HALF_DAY', qty: 1 }] })).body.order;
    const rec = await rest('POST', '/api/settlement/receipts', { token: T.opc, body: { orderId: o.id, amount: 100, payMethod: '现金', reason: '客户先付一半' } });
    assert.equal(rec.status, 201, JSON.stringify(rec.body));
    assert.equal(rec.body.receipt.amount, 10000);
    assert.equal(rec.body.receipt.payMethod, '现金');
    assert.equal(rec.body.receipt.note, '客户先付一半');
    const d = await rest('GET', `/api/settlement/orders/${o.id}`, { token: T.opc });
    assert.equal(d.body.reconcile.receivable, 28200);
    assert.equal(d.body.reconcile.paid, 10000);
    assert.equal(d.body.reconcile.diff, 18200);
    assert.equal(d.body.reconcile.balanced, false);
  });

  await step('K10 订单视图带账目状态：结算摘要与收费单同值', async () => {
    const o = orderB;
    // K2 已给该单登记过收款流水（部分支付），本次补齐差额
    // 该单仍在派单池（未进入服务），按业务口径不产生应收：先经接单→签到→结束推进到已完成
    const dis = await rest('POST', '/api/actions', { token: T.opc, body: act('dispatch', { orderId: o.id, payload: { escortId: 'E01' } }) });
    assert.equal(dis.status, 200, JSON.stringify(dis.body));
    for (const [a, payload] of [['accept', undefined], ['start', { location: { latitude: 31.23, longitude: 121.47 } }], ['complete', { summary: '陪同检查，医嘱一周后复诊' }]]) {
      const r = await rest('POST', '/api/actions', { token: T.E01, body: act(a, payload ? { orderId: o.id, payload } : { orderId: o.id }) });
      assert.equal(r.status, 200, `${a}: ${JSON.stringify(r.body.notice || r.body)}`);
    }
    const d1 = await rest('GET', `/api/settlement/orders/${o.id}`, { token: T.opc });
    const missing = (d1.body.reconcile.receivable - d1.body.reconcile.paid) / 100;
    const rec = await rest('POST', '/api/settlement/receipts', { token: T.opc, body: { orderId: o.id, amount: missing, payMethod: '微信', reason: '客户结清' } });
    assert.equal(rec.status, 201, JSON.stringify(rec.body));
    const detail = await rest('GET', `/api/orders/${o.id}`, { token: T.opc });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.order.settlement.receivable, 29200);
    assert.equal(detail.body.order.settlement.paid, 29200);
    assert.equal(detail.body.order.settlement.ledgerState, 'BALANCED');
    const sheet = (await rest('GET', `/api/settlement/orders/${o.id}`, { token: T.opc })).body.chargeSheet;
    assert.equal(sheet.total, detail.body.order.settlement.receivable);
  });

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  process.stdout.write(`\n费用计算与收款验收项 ${results.length} 个，通过 ${pass}，失败 ${fail}\n`);
  for (const f of results.filter((r) => !r.ok)) process.stdout.write(`  失败：${f.name} → ${f.error}\n`);
  server.transport.close();
  await new Promise((resolve) => server.server.close(resolve));
  server.repos.actions.close();
  server.repos.audit.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
