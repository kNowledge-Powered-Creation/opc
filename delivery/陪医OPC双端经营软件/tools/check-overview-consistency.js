'use strict';
/**
 * 验收（十五）：经营总览五处同值对拍（总览 / 数据统计 / 结算台 / 订单台 / 小程序摘要）。
 *
 * 一个数字出现在五个地方，就必须只有一套算法。本脚本把五处数字分别从接口取回来逐项比对，
 * 任何一处口径漂移即失败，并打印差异来源。判据（全部落在接口返回值上）：
 *   X1 经营总览与数据统计逐指标同值，且两侧指标条数一致
 *   X2 总览收款类指标与结算台同值；对平明细逐行相同
 *   X3 对平明细合计 = 应收 / 实收卡片；实收 − 陪诊员应结 = 经营者净入（分位比较）
 *   X4 订单台期内下单数 = 新增订单数；状态五档加总 = 期内新增单；漏斗无「下级大于上级」
 *   X5 小程序（经营者摘要）= 后台总览同值；陪诊员/客户读取被拒（不出现经营汇总）
 *   X6 切换统计期（7d / 30d / 90d / 自定义起止）后三处仍同值，且窄区间不宽于宽区间
 *   X7 空库与有数据：0 单的日子指标给 0 而不是缺字段
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');

const PORT = 49000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-consist-'));

const T = {
  opc: issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc', displayName: '经营者' }, 3600),
  E01: issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort', displayName: '王丽' }, 3600),
  C01: issueToken(DEFAULT_SECRET, { userId: 'C01', role: 'customer', displayName: '张桂兰' }, 3600),
};

let seq = 0;
async function call(method, p, { token, body } = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: Object.assign({ Connection: 'close' }, token ? { Authorization: `Bearer ${token}` } : {}, body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch (e) { json = text; }
  return { status: r.status, body: json, text };
}

const act = (token, action, orderId, payload) => call('POST', '/api/actions', {
  token,
  body: Object.assign({ actionId: `X-${++seq}-${Date.now().toString(36)}`, action }, orderId ? { orderId } : {}, payload ? { payload } : {}),
});

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write(`  ✔ ${name}\n`);
  } catch (e) {
    results.push({ name, ok: false, err: e.message });
    process.stdout.write(`  ✘ ${name}\n    ${e.stack.split('\n').slice(0, 4).join('\n    ')}\n`);
    process.stdout.write(`\n校验项 ${results.length} 个，失败 ${results.filter((r) => !r.ok).length}\n`);
    try { srv.server.close(); } catch (e2) { /* 已关闭 */ }
    process.exit(1);
  }
}

const find = (list, id) => (list || []).find((m) => m.id === id) || null;
const cents = (v) => Math.round(Number(v || 0) * 100);

(async () => {
  let srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => srv.server.once('listening', r));

  await step('X0 空库：0 单的日子指标给 0，不出现缺字段', async () => {
    const r = await call('GET', '/api/overview?period=30d', { token: T.opc });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    assert.equal(r.body.metrics.length, 21);
    for (const id of ['order.created', 'order.effective', 'order.inService', 'order.awaitSettle', 'money.receivable', 'money.received', 'money.diff', 'money.diffOrders']) {
      const m = find(r.body.metrics, id);
      assert.ok(m, `缺指标 ${id}`);
      assert.equal(m.value, 0, `${id} 空库应为 0，实为 ${JSON.stringify(m.value)}`);
    }
    assert.equal(r.body.balance.balanced, true, '空库账目应对平');
  });

  // 造数据：两单（一单结清、一单差额未平）+ 一条线索 + 一条推广活动
  await step('X1 造样本：两单两种账目状态 + 线索 + 推广活动', async () => {
    const lead = await call('POST', '/api/leads', { token: T.opc, body: { payload: { name: '社区登记', phone: '13700003333', channel: '社区推广', intent: '陪诊咨询' } } });
    assert.equal(lead.status, 201, lead.text);
    const made = await act(T.C01, 'dispatch', null, {
      customerName: '张桂兰', customerPhone: '13500000086', appointmentAt: new Date(Date.now() + 3600_000).toISOString(),
      hospital: '市第一人民医院', items: [{ code: 'HALF_DAY', qty: 1 }, { code: 'COMM_RECORD', qty: 1 }], channel: '社区推广',
    });
    assert.equal(made.status, 201, made.text);
    const id = made.body.order.id;
    assert.equal((await act(T.opc, 'dispatch', id, { escortId: 'E01' })).status, 200);
    assert.equal((await act(T.E01, 'accept', id)).status, 200);
    assert.equal((await act(T.E01, 'start', id, { location: { latitude: 31.23, longitude: 121.47 } })).status, 200);
    assert.equal((await act(T.E01, 'complete', id, { summary: '完成抽血与B超，医嘱两周复查' })).status, 200);
    const settled = await act(T.opc, 'settle', id, { paidAmount: 342, payMethod: '微信' });
    assert.equal(settled.body.order.status, 'SETTLED', settled.text);

    const made2 = await act(T.C01, 'dispatch', null, {
      customerName: '张桂兰', customerPhone: '13500000086', appointmentAt: new Date(Date.now() + 7200_000).toISOString(),
      hospital: '市第二人民医院', items: [{ code: 'PICKUP', qty: 1 }], channel: '线上留资',
    });
    const id2 = made2.body.order.id;
    assert.equal((await act(T.opc, 'dispatch', id2, { escortId: 'E01' })).status, 200);
    assert.equal((await act(T.E01, 'accept', id2)).status, 200);
    assert.equal((await act(T.E01, 'start', id2, { location: { latitude: 31.24, longitude: 121.48 } })).status, 200);
    assert.equal((await act(T.E01, 'complete', id2, { summary: '代取报告已交付' })).status, 200);
    // 只收一部分：订单停在已完成，账目留差额
    const partial = await act(T.opc, 'settle', id2, { paidAmount: 50, payMethod: '现金' });
    assert.equal(partial.status, 200, partial.text);
    assert.equal(partial.body.order.status, 'COMPLETED');
  });

  await step('X2 经营总览与数据统计逐指标同值（含对象型取值）', async () => {
    const ov = await call('GET', '/api/overview?period=30d', { token: T.opc });
    const st = await call('GET', '/api/stats?period=30d', { token: T.opc });
    assert.equal(ov.status, 200, ov.text.slice(0, 200));
    assert.equal(st.status, 200, st.text.slice(0, 200));
    assert.equal(st.body.stats.metrics.length, ov.body.metrics.length);
    for (const m of ov.body.metrics) {
      const s = find(st.body.stats.metrics, m.id);
      assert.ok(s, `统计侧缺指标 ${m.id}`);
      assert.equal(JSON.stringify(s.value), JSON.stringify(m.value), `指标 ${m.id} 两处必须同值：${JSON.stringify(m.value)} vs ${JSON.stringify(s.value)}`);
    }
  });

  await step('X3 收款类指标与结算台同值，对平明细逐行相同', async () => {
    const ov = (await call('GET', '/api/overview?period=30d', { token: T.opc })).body;
    const se = (await call('GET', '/api/settlement/orders?ledger=ALL', { token: T.opc })).body;
    const mine = (se.rows || []).filter((r) => r.receivableYuan !== undefined);
    assert.ok(mine.length >= 2, '结算台应有两单');
    const sumReceivable = mine.reduce((s, r) => s + cents(r.receivableYuan), 0);
    const sumPaid = mine.reduce((s, r) => s + cents(r.paidYuan), 0);
    assert.equal(mine.filter((r) => r.ledgerState === 'DIFF').length, find(ov.metrics, 'money.diffOrders').value, '结算台差额单数 = 总览差额订单数');
    assert.equal(sumReceivable, cents(find(ov.metrics, 'money.receivable').value), '结算台应收合计 = 总览应收');
    assert.equal(sumPaid, cents(find(ov.metrics, 'money.received').value), '结算台实收合计 = 总览实收');
    // 订单台（逐单视图）与结算台同一批单
    const orders = (await call('GET', '/api/orders', { token: T.opc })).body.orders;
    const settledOrders = orders.filter((o) => o.settlement && o.settlement.ledgerState !== 'NA');
    // 订单视图的 settlement 金额单位是分（与收费单一致），结算台是元：统一折算到分再比
    const orderSum = settledOrders.reduce((s, o) => s + Math.round(Number(o.settlement.receivable || 0)), 0);
    assert.equal(orderSum, sumReceivable, `订单台应收合计 ${orderSum} = 结算台 ${sumReceivable}`);
  });

  await step('X4 对平明细与卡片闭合；实收 − 陪诊员应结 = 经营者净入', async () => {
    const ov = (await call('GET', '/api/overview?period=30d', { token: T.opc })).body;
    const rows = ov.reconcile.rows;
    assert.equal(rows.length, 2);
    const sumR = rows.reduce((s, r) => s + cents(r.receivable), 0);
    const sumP = rows.reduce((s, r) => s + cents(r.paid), 0);
    assert.equal(sumR, cents(find(ov.metrics, 'money.receivable').value));
    assert.equal(sumP, cents(find(ov.metrics, 'money.received').value));
    const rec = cents(find(ov.metrics, 'money.received').value);
    const com = cents(find(ov.metrics, 'money.commission').value);
    const net = cents(find(ov.metrics, 'money.netIn').value);
    assert.equal(rec - com, net, `实收 ${rec} − 应结 ${com} 应等于净入 ${net}`);
    assert.equal(find(ov.metrics, 'money.diffOrders').value, 1, '一单差额未平');
    assert.equal(ov.reconcile.unbalanced.length, 1);
  });

  await step('X5 订单台期内下单数 = 新增订单数；状态五档加总 = 期内新增单；漏斗不下级超上级', async () => {
    const ov = (await call('GET', '/api/overview?period=30d', { token: T.opc })).body;
    const orders = (await call('GET', '/api/orders', { token: T.opc })).body.orders;
    assert.equal(orders.length, find(ov.metrics, 'order.created').value, '订单台条数 = 新增订单数');
    assert.equal(ov.status.stages.reduce((s, x) => s + x.count, 0), ov.status.total);
    assert.equal(ov.status.total, find(ov.metrics, 'order.created').value);
    assert.equal(ov.funnel.filter((f) => f.overflow).length, 0, '漏斗不得出现下级大于上级');
  });

  await step('X6 小程序摘要：经营者可取且与后台同值；陪诊员与客户读取被拒', async () => {
    const ov = (await call('GET', '/api/overview?period=30d', { token: T.opc })).body;
    const mini = await call('GET', '/api/stats/mini?period=30d', { token: T.opc });
    assert.equal(mini.status, 200, mini.text);
    assert.equal(String(mini.body.summary.orderCount), String(find(ov.metrics, 'order.created').value));
    assert.equal(cents(mini.body.summary.paid), cents(find(ov.metrics, 'money.received').value));
    assert.equal(mini.body.summary.unbalanced, find(ov.metrics, 'money.diffOrders').value);
    const e = await call('GET', '/api/stats/mini?period=30d', { token: T.E01 });
    const c = await call('GET', '/api/stats/mini?period=30d', { token: T.C01 });
    assert.equal(e.status, 403, '陪诊员不得读取经营摘要');
    assert.equal(c.status, 403, '客户不得读取经营摘要');
  });

  await step('X7 切换统计期后三处仍同值，且窄区间不宽于宽区间', async () => {
    const pick = async (q) => {
      const ov = (await call('GET', `/api/overview?period=${q}`, { token: T.opc })).body;
      const stRaw = (await call('GET', `/api/stats?period=${q}`, { token: T.opc })).body;
      return { ov, st: stRaw.stats };
    };
    const a = await pick('7d');
    const b = await pick('30d');
    const c = await pick('90d');
    for (const [tag, pack] of Object.entries({ '7d': a, '30d': b, '90d': c })) {
      for (const m of pack.ov.metrics) {
        const s = find(pack.st.metrics, m.id);
        assert.equal(JSON.stringify(s.value), JSON.stringify(m.value), `${tag} 指标 ${m.id} 两处必须同值`);
      }
    }
    const n7 = find(a.ov.metrics, 'order.created').value;
    const n30 = find(b.ov.metrics, 'order.created').value;
    const n90 = find(c.ov.metrics, 'order.created').value;
    assert.ok(n7 <= n30 && n30 <= n90, `窄区间不得多于宽区间：7d=${n7} 30d=${n30} 90d=${n90}`);
    assert.equal(n30, 2);
  });

  await step('X8 统计页读取的两处接口：总览与明细同范围同值', async () => {
    const day = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const from = `${day.getFullYear()}-${p2(day.getMonth() + 1)}-01`;
    const to = `${day.getFullYear()}-${p2(day.getMonth() + 1)}-${p2(day.getDate())}`;
    const ov = await call('GET', `/api/overview?from=${from}&to=${to}`, { token: T.opc });
    const det = await call('GET', `/api/stats/detail?from=${from}&to=${to}`, { token: T.opc });
    assert.equal(det.status, 200, det.text.slice(0, 200));
    // 明细接口沿用统计页的日期写法（YYYY-MM-DD），总览用业务日（YYYYMMDD）：换算后必须一致
    assert.equal(String(det.body.range.from).replace(/-/g, ''), ov.body.range.from);
    assert.equal(det.body.check && det.body.check.stages.length > 0, true, '明细必须带口径自检');
    const daily = det.body.daily || [];
    assert.ok(daily.length >= 1, '逐日切片必须有行');
    const sumIncome = daily.reduce((s, d) => s + Number(d.income || 0), 0);
    assert.equal(sumIncome, cents(find(ov.body.metrics, 'money.received').value), '逐日实收合计 = 总览实收');
  });

  await step('X9 自定义起止与非法统计期', async () => {
    const day = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const from = `${day.getFullYear()}-${p2(day.getMonth() + 1)}-01`;
    const to = `${day.getFullYear()}-${p2(day.getMonth() + 1)}-${p2(day.getDate())}`;
    const ov = await call('GET', `/api/overview?from=${from}&to=${to}`, { token: T.opc });
    assert.equal(ov.status, 200, ov.text.slice(0, 200));
    assert.ok(ov.body.range.days >= 1);
    assert.equal(find(ov.body.metrics, 'order.created').value, 2, '本月内两单');
    const bad = await call('GET', '/api/overview?from=2026-13-01&to=2026-12-01', { token: T.opc });
    assert.equal(bad.status, 400, '非法起止必须 400');
  });

  try { srv.server.close(); } catch (e) { /* 已关闭 */ }
  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n五处同值对拍验收项 ${results.length} 个，失败 ${failed.length}\n`);
  process.exit(failed.length ? 1 : 0);
})();