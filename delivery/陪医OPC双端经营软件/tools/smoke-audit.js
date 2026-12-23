'use strict';
/**
 * 账目审计与对平验收。
 * 运行：node tools/smoke-audit.js
 *
 * 覆盖：五组勾稽（订单账/流水账/对账结果/经营统计/销售纪实/会计科目）→ 六条校验 →
 *       差异定位到具体单据 → 科目余额表借贷平衡 → 经营成果简表 → 差异调整后审计自动转平 →
 *       权限门禁 → 参数校验 → 导出清单 → 重启后审计结果可重现。
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');
const S = require('../backend/src/settlement');
const A = require('../backend/src/ledger-audit');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-audit-'));
const PORT = 58000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;

const TOKENS = {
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
        let json = null;
        try { json = JSON.parse(b); } catch (e) { json = { raw: b }; }
        resolve({ status: res.statusCode, body: json, text: b });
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

/** 动作回执里的订单是统一视图（entity/id/version/state/data），本脚本按订单原始字段取用 */
function bare(view) {
  if (!view) return view;
  const o = server && view.id ? (server.repos.orders.get(view.id) || null) : null;
  return o || (view.data ? { ...view.data, id: view.id, status: view.state, version: view.version } : view);
}

let seq = 0;
const act = (action, extra = {}) => ({ actionId: `A-${Date.now()}-${++seq}`, action, ...extra });

async function createOrder({ customerName = '张桂兰', customerId = 'C01', items = [{ code: 'HALF_DAY', qty: 1 }, { code: 'COMM_RECORD', qty: 1 }] } = {}) {
  const r = await rest('POST', '/api/actions', {
    token: TOKENS.opc,
    body: act('dispatch', {
      payload: {
        customerName, customerPhone: '13500000086', customerId,
        appointmentAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
        hospital: '市第一人民医院', items, channel: '社区渠道',
      },
    }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return bare(r.body.order);
}

/** 走到「已完成」：优先走真实动作链路，遇当日双派限制则在仓库层推进时间线（与既有验收相同的取舍） */
async function runToCompleted(orderId) {
  const dis = await rest('POST', '/api/actions', { token: TOKENS.opc, body: act('dispatch', { orderId, payload: { escortId: 'E01' } }) });
  if (dis.status === 409) {
    const o = server.repos.orders.get(orderId);
    const at = (ms) => new Date(Date.now() + ms).toISOString();
    const mark = (status, action, label, ms) => ({ seq: 0, version: 0, status, action, label, by: 'opc', byUid: 'opc_demo', at: at(ms) });
    const timeline = o.timeline.concat([
      mark('ACCEPTED', 'accept', '确认接单', 1000),
      mark('IN_SERVICE', 'start', '到院签到·开始陪诊', 2000),
      mark('COMPLETED', 'complete', '结束陪诊', 3000),
    ]).map((t, i) => ({ ...t, seq: i + 1, version: i + 1 }));
    const next = { ...o, status: 'COMPLETED', version: timeline.length, updatedAt: at(3000), checkoutAt: at(3000), summary: '陪同抽血与 B 超，医嘱两周后复查', timeline };
    server.repos.orders.put(next);
    return bare(next);
  }
  assert.equal(dis.status, 200, JSON.stringify(dis.body));
  const acc = await rest('POST', '/api/actions', { token: TOKENS.E01, body: act('accept', { orderId }) });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  const st = await rest('POST', '/api/actions', { token: TOKENS.E01, body: act('start', { orderId, payload: { location: { latitude: 31.23, longitude: 121.47 } } }) });
  assert.equal(st.status, 200, JSON.stringify(st.body));
  const cp = await rest('POST', '/api/actions', { token: TOKENS.E01, body: act('complete', { orderId, payload: { summary: '陪同抽血与 B 超，医嘱两周后复查' } }) });
  assert.equal(cp.status, 200, JSON.stringify(cp.body));
  return bare(cp.body.order);
}

const settle = (orderId, paidAmount, payMethod = '微信') => rest('POST', '/api/actions', {
  token: TOKENS.opc, body: act('settle', { orderId, payload: { paidAmount, payMethod } }),
});

const audit = async () => {
  const r = await rest('GET', '/api/audit/ledger', { token: TOKENS.opc });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};

const pairOf = (report, key) => report.pairs.filter((p) => p.key === key);
const checkOf = (report, key) => report.checks.find((c) => c.key === key);

let bigOrder;
let shortOrder;

(async () => {
  global.server = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => setTimeout(r, 250));

  await step('A1 权限：客户与陪诊员访问账目审计一律 403，且不返回任何金额', async () => {
    const c = await rest('GET', '/api/audit/ledger', { token: TOKENS.C01 });
    const e = await rest('GET', '/api/audit/ledger', { token: TOKENS.E01 });
    const x = await rest('GET', '/api/audit/export.csv', { token: TOKENS.C01 });
    assert.equal(c.status, 403);
    assert.equal(e.status, 403);
    assert.equal(x.status, 403);
    assert.equal(JSON.stringify(c.body).includes('receivable'), false);
  });

  await step('A2 空账：无任何订单时五组勾稽全部相等、六条校验全部通过', async () => {
    const rep = await audit();
    assert.equal(rep.state, 'BALANCED', JSON.stringify(rep.differences));
    assert.equal(rep.pairs.every((p) => p.equal), true, JSON.stringify(rep.pairs.filter((p) => !p.equal)));
    assert.equal(rep.checks.every((c) => c.passed), true);
    assert.equal(rep.trial.debitSum, 0);
    assert.equal(rep.trial.creditSum, 0);
  });

  await step('A3 凭据齐全时账目对平：三单服务（342/342/680）收款 1022 元，账本三方同值', async () => {
    bigOrder = await createOrder({ items: [{ code: 'REMOTE_CITY', qty: 1 }] });
    assert.equal(bigOrder.charges.subtotal, 70200, '异地陪同 680 + 交通通讯 22 = 702 元');
    await runToCompleted(bigOrder.id);
    const o1 = await createOrder({});
    await runToCompleted(o1.id);
    const o2 = await createOrder({ customerName: '李建国', customerId: 'C02' });
    await runToCompleted(o2.id);
    const p1 = await settle(bigOrder.id, 702);
    const p2 = await settle(o1.id, 342);
    const p3 = await settle(o2.id, 342);
    for (const p of [p1, p2, p3]) assert.equal(p.body.order.state, 'SETTLED', JSON.stringify(p.body.notice));

    // 先执行一次对账，让对账结果账有快照
    const rec = await rest('POST', '/api/settlement/reconcile', { token: TOKENS.opc, body: { period: S.currentPeriod() } });
    assert.equal(rec.status, 200);

    const rep = await audit();
    assert.equal(rep.books.ORD.receivable, 138600);
    assert.equal(rep.books.RCPT.paid, 138600);
    assert.equal(rep.books.ORD.receivable, rep.books.RCPT.paid);
    assert.equal(rep.books.RECON.paid, 138600);
    assert.equal(rep.books.STAT.income, 138600);
    assert.equal(rep.state, 'BALANCED', JSON.stringify({ d: rep.differences, c: rep.checks.filter((x) => !x.passed) }));
    assert.equal(rep.differences.length, 0);
    assert.equal(rep.checks.every((c) => c.passed), true, JSON.stringify(rep.checks.filter((c) => !c.passed)));
    assert.equal(rep.summary.ordersChecked, 3);
    assert.equal(rep.summary.receiptsChecked, 3);
  });

  await step('A4 科目余额表借贷平衡：借方 = 贷方，应收账款余额归零', async () => {
    const r = await rest('GET', '/api/audit/trial-balance', { token: TOKENS.opc });
    assert.equal(r.status, 200);
    const { trial } = r.body;
    assert.ok(trial.debitSum > 0);
    assert.equal(trial.debitSum, trial.creditSum);
    assert.equal(trial.diff, 0);
    const ar = trial.rows.find((x) => x.code === '1122');
    assert.equal(ar.balance, 0, '收款已全部核销应收账款');
    const cash = trial.rows.find((x) => x.code === '1002');
    assert.equal(cash.balance, 138600, '银行存款余额 = 有效收款');
    const rev = trial.rows.find((x) => x.code === '6001');
    const tax = trial.rows.find((x) => x.code === '2221');
    assert.equal(rev.balance + tax.balance, 138600, '收入 + 税额 = 收款');
    const taxByOrder = server.repos.orders.list()
      .filter((o) => o.status === 'SETTLED')
      .reduce((sum, o) => sum + A.splitTax(o.charges.subtotal, true), 0);
    assert.ok(tax.balance > 0);
    assert.equal(tax.balance, taxByOrder, '税额按单笔收款拆分，逐单之和 = 合计');
  });

  await step('A5 经营成果简表：收入 1372.27 + 税 13.73 = 1386.00，成本按 60% 计提 831.60，利润 = 收入 − 成本', async () => {
    const r = await rest('GET', '/api/audit/statement', { token: TOKENS.opc });
    assert.equal(r.status, 200);
    const st = r.body.statement;
    assert.equal(st.revenue + st.tax, 138600);
    assert.equal(st.revenue, 138600 - st.tax);
    assert.equal(st.tax, A.splitTax(70200, true) + A.splitTax(34200, true) * 2, '逐笔四舍五入后合计');
    assert.equal(st.revenue, 137227);
    assert.equal(st.tax, 1373);
    assert.equal(st.cost, Math.round((34200 * 0.6)) * 2 + Math.round((70200 * 0.6)));
    assert.equal(st.profit, st.revenue - st.cost);
    assert.equal(st.costBasis.defaultCostOrders, 3);
    assert.equal(st.costBasis.agreedOrders, 0);
    assert.ok(st.profitMargin > 0 && st.profitMargin < 1);
  });

  await step('A6 逐单重算：每单收费单 = 目录价 × 数量 + 交通通讯，C2 通过且明细逐行可核', async () => {
    const rep = await audit();
    assert.equal(checkOf(rep, 'C2').passed, true, checkOf(rep, 'C2').detail);
    assert.ok(checkOf(rep, 'C2').detail.includes('3 单逐单重算一致'));
  });

  await step('B1 实收不足：登记 200 元 → B1 差额 142 元可定位到单据，C6 给出该单结论', async () => {
    shortOrder = await createOrder({});
    await runToCompleted(shortOrder.id);
    const r = await settle(shortOrder.id, 200);
    assert.equal(r.body.notice.tone, 'warning');
    const rep = await audit();
    assert.equal(rep.state, 'DEFECT');
    const b1 = pairOf(rep, 'B1').find((p) => p.label.includes('订单账应收 ⇄ 收款流水账实收'));
    assert.equal(b1.diff, 14200, JSON.stringify(b1));
    assert.equal(b1.diffYuan, '142.00');
    const diff = rep.differences.find((d) => d.key === 'B1');
    assert.ok(diff, '差额要作为差异项列出');
    assert.ok(diff.rule.includes('收费单合计'));
    assert.equal(checkOf(rep, 'C6').passed, true, '差额已由单笔对平给出结论，C6 不算失败');
  });

  await step('B2 对账结果账与流水账同值：执行对账后 B2 三行全部相等', async () => {
    const rec = await rest('POST', '/api/settlement/reconcile', { token: TOKENS.opc, body: { period: S.currentPeriod() } });
    assert.equal(rec.status, 200);
    const rep = await audit();
    const b2 = pairOf(rep, 'B2');
    assert.equal(b2.length, 3);
    assert.ok(b2.every((p) => p.equal), JSON.stringify(b2));
  });

  await step('B3 经营统计账同源：B3 三项（应收/实收/差额）与对账结果逐项相等', async () => {
    const rep = await audit();
    const b3 = pairOf(rep, 'B3');
    assert.equal(b3.length, 3);
    assert.ok(b3.every((p) => p.equal), JSON.stringify(b3));
    assert.equal(rep.books.STAT.receivable, rep.books.RECON.receivable);
    assert.equal(rep.books.STAT.income, rep.books.RCPT.paid);
  });

  await step('B4 销售纪实账：每单登记收款字段与流水一致，B4 不一致条数为 0', async () => {
    const rep = await audit();
    const b4 = pairOf(rep, 'B4')[0];
    assert.equal(b4.left, 0);
    assert.equal(b4.right, 0);
    assert.equal(rep.books.SALES.mismatches, 0);
  });

  await step('B5 篡改检出：手工改动订单收款字段（销售纪实账失真）→ B4 指名到单据与字段', async () => {
    const o = server.repos.orders.get(bigOrder.id);
    server.repos.orders.put({ ...o, payment: { ...o.payment, paid: 100 } });
    const rep = await audit();
    const b4 = pairOf(rep, 'B4')[0];
    assert.equal(b4.equal, false);
    assert.equal(b4.diff, -1);
    const row = rep.books.SALES.rows.find((x) => x.orderNo === o.orderNo);
    assert.ok(row, JSON.stringify(rep.books.SALES.rows));
    assert.equal(row.field, 'payment.paid');
    assert.equal(row.stored, 100);
    assert.equal(row.expected, 70200);
    server.repos.orders.put(o);
    const again = await audit();
    assert.equal(pairOf(again, 'B4')[0].equal, true, '恢复纪实字段后重新对平');
  });

  await step('C3 凭据缺失检出：抹掉流水经办人 → C3 未通过并列出流水号', async () => {
    const target = server.repos.ledger.listReceipts((r) => r.orderId === bigOrder.id)[0];
    server.repos.ledger.putReceipt({ ...target, by: null });
    const rep = await audit();
    const c3 = checkOf(rep, 'C3');
    assert.equal(c3.passed, false);
    assert.ok(c3.detail.includes(target.id), c3.detail);
    assert.equal(rep.state, 'DEFECT');
    server.repos.ledger.putReceipt(target);
    assert.equal(checkOf(await audit(), 'C3').passed, true);
  });

  await step('C4 无主流水检出 + 金额不参与收入：删除订单后流水成为孤儿，B1 立即不平', async () => {
    const victim = server.repos.orders.get(shortOrder.id);
    server.repos.orders.map.delete(shortOrder.id);
    const rep = await audit();
    const c4 = checkOf(rep, 'C4');
    assert.equal(c4.passed, false);
    assert.ok(/无主流水 1 笔/.test(c4.detail), c4.detail);
    const b1 = pairOf(rep, 'B1')[0];
    assert.equal(b1.equal, false);
    server.repos.orders.put(victim);
    assert.equal(checkOf(await audit(), 'C4').passed, true);
  });

  await step('C5 重复收款检出：同渠道同额 5 秒内两笔 → C5 列出应冲正的流水并单列重复金额', async () => {
    const o = await createOrder({ customerName: '王秀英', customerId: 'C02' });
    await runToCompleted(o.id);
    const r1 = await rest('POST', '/api/settlement/receipts', { token: TOKENS.opc, body: { orderId: o.id, amount: 342, payMethod: '微信', reason: '客户现场支付' } });
    const r2 = await rest('POST', '/api/settlement/receipts', { token: TOKENS.opc, body: { orderId: o.id, amount: 342, payMethod: '微信', reason: '客户现场支付（重复录入）' } });
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    const rep = await audit();
    const c5 = checkOf(rep, 'C5');
    assert.equal(c5.passed, false);
    assert.ok(c5.detail.includes(r2.body.receipt.id), c5.detail);
    const dup = pairOf(rep, 'B1').find((p) => p.label.includes('重复收款'));
    assert.ok(dup, JSON.stringify(pairOf(rep, 'B1')));
    assert.equal(dup.left, rep.books.ORD.receivable, '左侧仍是应收');
    assert.equal(dup.right, rep.books.RCPT.paid - 34200, '把重复的一笔从实收中剔除后与应收比较');
    assert.equal(dup.diff, dup.left - dup.right);
    // 冲正重复流水即恢复对平
    const rev = await rest('POST', `/api/settlement/receipt/${r2.body.receipt.id}/reverse`, { token: TOKENS.opc, body: { reason: '重复录入，冲正' } });
    assert.equal(rev.status, 200, JSON.stringify(rev.body));
    const after = await audit();
    assert.equal(checkOf(after, 'C5').passed, true);
  });

  await step('D1 差异定位：实收不足单在差异清单中给出金额、方位与判据，供逐笔核销', async () => {
    const rep = await audit();
    const short = rep.pairs.find((p) => p.key === 'B1' && p.label.includes('订单账应收'));
    assert.equal(short.diff, 14200);
    assert.equal(short.rightYuan, rep.books.RCPT.paidYuan);
    assert.equal(short.diff, rep.books.ORD.receivable - rep.books.RCPT.paid);
    // 全局差额 = 各单对平差额之和（两条口径互相印证，可用于逐笔核销）
    const oracle = S.reconcileAll({
      orders: server.repos.orders.list(), receipts: server.repos.ledger.listReceipts(),
    });
    const single = oracle.differences.find((d) => d.orderId === shortOrder.id);
    assert.ok(single, '单笔对平同样给出该单差异');
    assert.equal(single.type, 'SHORT_PAYMENT');
    assert.equal(single.amount, 14200);
    assert.equal(short.diff, oracle.stat.diff, '全局差额等于单笔差异之和');
    assert.equal(rep.summary.orphanReceipts, 0, '被删订单的流水已随订单复原，当前无无主流水');
    assert.equal(rep.books.RCPT.servicePaid, rep.books.RCPT.paid, '全部实收均挂在有效订单上');
  });

  await step('E1 补收差额后审计自动转平：差分归零、差异项清空、订单结清', async () => {
    const more = await settle(shortOrder.id, 142);
    assert.equal(more.body.order.state, 'SETTLED', JSON.stringify(more.body.notice));
    await rest('POST', '/api/settlement/reconcile', { token: TOKENS.opc, body: { period: S.currentPeriod() } });
    const rep = await audit();
    assert.equal(rep.books.ORD.receivable, rep.books.RCPT.paid, '补收后订单账与流水账相等');
    assert.equal(rep.books.STAT.diff, 0, '经营统计差额归零');
    assert.equal(rep.trial.diff, 0, '科目借贷平衡');
    assert.equal(rep.differences.length, 0);
    assert.equal(rep.checks.every((c) => c.passed), true, JSON.stringify(rep.checks.filter((c) => !c.passed)));
    assert.equal(rep.state, 'BALANCED');
  });

  await step('F1 定价被绕过检出：收费单合计被改写 → C2 未通过并指向该单', async () => {
    const o = server.repos.orders.get(bigOrder.id);
    const tampered = { ...o, charges: { ...o.charges, subtotal: Number(o.charges.subtotal) + 1000 } };
    server.repos.orders.put(tampered);
    const rep = await audit();
    const c2 = checkOf(rep, 'C2');
    assert.equal(c2.passed, false);
    assert.ok(c2.detail.includes(o.orderNo), c2.detail);
    server.repos.orders.put(o);
    assert.equal(checkOf(await audit(), 'C2').passed, true);
  });

  await step('G1 编号唯一：C1 记录订单总数且无重复', async () => {
    const rep = await audit();
    const c1 = checkOf(rep, 'C1');
    assert.equal(c1.passed, true);
    assert.equal(c1.detail, `共 ${server.repos.orders.list().length} 单编号无重复`);
  });

  await step('H1 参数校验：日期格式非法 400，起止颠倒 400，账期非法 400', async () => {
    const a = await rest('GET', '/api/audit/ledger?from=2026-12', { token: TOKENS.opc });
    assert.equal(a.status, 400);
    const b = await rest('GET', '/api/audit/ledger?from=2026-12-31&to=2026-12-01', { token: TOKENS.opc });
    assert.equal(b.status, 400);
    const c = await rest('GET', '/api/audit/ledger?period=2026-13', { token: TOKENS.opc });
    assert.equal(c.status, 400);
    const d = await rest('GET', '/api/audit/nope', { token: TOKENS.opc });
    assert.equal(d.status, 404);
  });

  await step('I1 导出清单：含勾稽差异、校验、科目余额三段，邮件归档可直接打开', async () => {
    const r = await rest('GET', `/api/audit/export.csv?period=${S.currentPeriod()}`, { token: TOKENS.opc });
    assert.equal(r.status, 200);
    assert.ok(r.text.startsWith('\ufeff'), 'UTF-8 BOM 便于 Excel 识别');
    assert.ok(r.text.includes('一、勾稽差异'));
    assert.ok(r.text.includes('二、校验'));
    assert.ok(r.text.includes('三、科目余额（元）'));
    assert.ok(r.text.includes('1122,应收账款'));
  });

  await step('J1 口径说明：每一条勾稽与校验都有判据原文，科目与税率可查', async () => {
    const r = await rest('GET', '/api/audit/meta', { token: TOKENS.opc });
    assert.equal(r.status, 200);
    for (const k of ['B1', 'B2', 'B3', 'B4', 'B5', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6']) {
      assert.ok(r.body.rules[k] && r.body.rules[k].length > 10, k);
    }
    assert.equal(r.body.accounts.CASH.code, '1002');
    assert.equal(r.body.vat.rateBp, A.VAT_RATE_BP);
  });

  await step('K1 重启后审计可重现：流水、科目余额、校验结论逐项一致', async () => {
    // 只取「已收款/已结清」这一确定性截面：它们在重启前后的对账口径完全一致
    const before = await audit();
    // 落盘基线：内存里被冲正/改写的流水先写回快照，重启后读到的才是同一条账
    const materialized = [...server.repos.ledger.receiptMap.values()].map((r) => { const c = { ...r }; delete c.$loaded; return c; });
    server.repos.ledger.receipts.writeSnapshot(materialized);
    server.repos.orders.flush();
    const snapshot = {
      paid: before.books.RCPT.paid,
      paidReceipts: server.repos.ledger.listReceipts((r) => r.reversed !== true && r.kind !== 'REFUND').length,
      trial: before.trial.rows.map((x) => [x.code, x.debit, x.credit, x.balance]),
      checks: before.checks.map((c) => [c.key, c.passed]),
      state: before.state,
      differenceKeys: before.differences.map((d) => d.key + ':' + d.diff),
    };
    assert.equal(snapshot.checks.length, 6);
    server.transport.close();
    await new Promise((resolve) => { server.server.close(resolve); server.repos.orders.flush(); server.repos.actions.close(); server.repos.audit.close(); });
    server = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
    await new Promise((r) => setTimeout(r, 300));
    const after = await audit();
    assert.equal(after.books.RCPT.paid, snapshot.paid, '重启后流水合计不变');
    assert.equal(server.repos.ledger.listReceipts((r) => r.reversed !== true && r.kind !== 'REFUND').length, snapshot.paidReceipts);
    assert.deepEqual(after.trial.rows.map((x) => [x.code, x.debit, x.credit, x.balance]), snapshot.trial, '科目余额逐科目一致');
    assert.deepEqual(after.checks.map((c) => [c.key, c.passed]), snapshot.checks, '六条校验结论一致');
    assert.deepEqual(after.differences.map((d) => d.key + ':' + d.diff), snapshot.differenceKeys, '差异项与金额一致');
    assert.equal(after.state, snapshot.state);
    server.transport.close();
    await new Promise((resolve) => server.server.close(resolve));
    server.repos.actions.close(); server.repos.audit.close();
  });

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  process.stdout.write(`\n账目审计验收项 ${results.length} 个，通过 ${pass}，失败 ${fail}\n`);
  for (const f of results.filter((r) => !r.ok)) process.stdout.write(`  失败：${f.name} → ${f.error}\n`);
  process.exit(fail ? 1 : 0);
})();
