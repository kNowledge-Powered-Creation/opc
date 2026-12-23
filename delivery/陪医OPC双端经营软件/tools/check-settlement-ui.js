'use strict';
/**
 * 结算收费页（web/settlement.html）的前端联调验收：
 * 从页面源码中抽出同源脚本，在 Node 里用最小 DOM 桩执行关键流程——
 * 登录态加载 → 总览 KPI → 按订单/按时间段汇总 → 差异项 → 下钻明细 → 补录收款 → 执行对账 → 事件刷新。
 * 页面与接口任一处字段名对不上，这里就会失败。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'web', 'settlement.html'), 'utf8');
const SCRIPT = HTML.slice(HTML.lastIndexOf('<script>') + 8, HTML.lastIndexOf('</script>'));
const PORT = 57000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc' }, 3600);

const els = new Map();
function el(id) {
  if (!els.has(id)) {
    const node = {
      id, value: '', textContent: '', innerHTML: '', className: '', style: {}, dataset: {}, children: [], disabled: false,
      querySelectorAll: () => [], classList: { add() {}, toggle() {} },
      addEventListener() {},
    };
    els.set(id, node);
  }
  return els.get(id);
}

const timers = [];
const ctx = {
  console,
  fetch: (url, opts) => fetch(BASE + url.replace(/^https?:\/\/[^/]+/, ''), opts),
  location: { protocol: 'http:' },
  localStorage: { getItem: () => TOKEN },
  setTimeout: (fn) => { timers.push(fn); return timers.length; },
  clearTimeout: () => {},
  Date, Math, JSON, Number, String, Object, Array, Promise, RegExp,
  document: { getElementById: el, querySelectorAll: () => [] },
  window: { addEventListener() {} },
  EventStreamClient: function () { this.open = () => {}; this.attempt = 0; },
};
ctx.globalThis = ctx;
vm.createContext(ctx);

function flushTimers() {
  let guard = 0;
  while (timers.length && guard < 200) {
    const fn = timers.shift();
    try { fn(); } catch (e) { throw e; }
    guard += 1;
  }
}

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); process.stdout.write(`  ✔ ${name}\n`); }
  catch (e) { results.push({ name, ok: false, error: e.message }); process.stdout.write(`  ✖ ${name}\n    ${e.message}\n`); }
}

async function waitFor(pred, ms = 1500) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 20));
    flushTimers();
    if (pred()) return;
  }
  throw new Error('等待超时');
}

(async () => {
  const server = start({ port: PORT, data: fs.mkdtempSync(path.join(os.tmpdir(), 'opc-ui-')), host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => setTimeout(r, 200));

  const call = (m, p, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(BASE + p, { method: m, headers: Object.assign({ Authorization: 'Bearer ' + TOKEN }, data ? { 'Content-Type': 'application/json' } : {}) }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b) }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });

  // 预置一单：已完成、应收 342、实收 200（差异）
  let i = 0;
  const act = (a, x = {}) => Object.assign({ actionId: `U-${Date.now()}-${++i}`, action: a }, x);
  const mk = await call('POST', '/api/actions', act('dispatch', { payload: { customerName: '张桂兰', customerPhone: '13500000086', customerId: 'C01', appointmentAt: new Date(Date.now() + 86400000).toISOString(), hospital: '市第一人民医院', items: [{ code: 'HALF_DAY' }, { code: 'COMM_RECORD' }] } }));
  const oid = mk.body.order.id;
  await call('POST', '/api/actions', act('dispatch', { orderId: oid, payload: { escortId: 'E01' } }));
  const e01 = issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort' }, 3600);
  const escort = (a, x) => new Promise((resolve, reject) => {
    const data = JSON.stringify(Object.assign({ actionId: `U-${Date.now()}-${++i}`, action: a }, x));
    const req = http.request(BASE + '/api/actions', { method: 'POST', headers: { Authorization: 'Bearer ' + e01, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve(JSON.parse(b)));
    });
    req.on('error', reject); req.write(data); req.end();
  });
  await escort('accept', { orderId: oid });
  await escort('start', { orderId: oid, payload: { location: { latitude: 31.2, longitude: 121.4 } } });
  await escort('complete', { orderId: oid, payload: { summary: '陪同完成检查' } });
  await call('POST', '/api/actions', act('settle', { orderId: oid, payload: { paidAmount: 200, payMethod: '微信' } }));

  await check('页面脚本可在同源环境加载并完成首次渲染', async () => {
    vm.runInContext(`${SCRIPT}\n;globalThis.__api = { state, refreshAll, loadMeta, openDetail, openReadjust };`, ctx);
    void ctx.__api;
    await waitFor(() => (el('kpis').innerHTML || '').indexOf('账目状态') !== -1);
    assert.ok(els.get('fMethod').innerHTML.indexOf('微信') !== -1, '收款方式下拉应来自接口');
  });

  await check('经营总览 KPI：应收 342.00、实收 200.00、差额 142.00、未收款 0', async () => {
    const h = el('kpis').innerHTML;
    assert.ok(h.indexOf('¥342.00') !== -1, h);
    assert.ok(h.indexOf('¥200.00') !== -1, h);
    assert.ok(h.indexOf('¥142.00') !== -1, h);
    assert.ok(el('ledgerHint').innerHTML.indexOf('差异 1 项') !== -1, el('ledgerHint').innerHTML);
  });

  await check('按订单表：订单行显示差异状态并可下钻', async () => {
    await waitFor(() => (el('orders').innerHTML || '').indexOf('OD-') !== -1);
    const h = el('orders').innerHTML;
    assert.ok(h.indexOf('实收不足') !== -1, h);
    assert.ok(h.indexOf('data-detail=') !== -1, '应有下钻按钮');
  });

  await check('按时间段汇总：按月实收 200.00、合计行齐全', async () => {
    await waitFor(() => (el('summary') .innerHTML || '').indexOf('¥200.00') !== -1);
    assert.ok(el('summaryFoot').innerHTML.indexOf('¥200.00') !== -1);
  });

  await check('差异项：显示比对依据与处理动作', async () => {
    await waitFor(() => (el('diffs').innerHTML || '').indexOf('实收不足') !== -1);
    const h = el('diffs').innerHTML;
    assert.ok(h.indexOf('差额 142.00 元未收到') !== -1, h);
    assert.ok(h.indexOf('补收差额') !== -1, h);
    assert.ok(h.indexOf('转调整') !== -1, h);
  });

  await check('下钻明细：收费单、收款记录、对平结果渲染到弹窗', async () => {
    await ctx.__api.openDetail(oid);
    const h = el('mBody').innerHTML;
    assert.ok(h.indexOf('收费单') !== -1 && h.indexOf('¥342.00') !== -1, h.slice(0, 400));
    assert.ok(h.indexOf('收款记录') !== -1 && h.indexOf('微信') !== -1);
    assert.ok(h.indexOf('实收不足') !== -1);
  });

  await check('补录收款：表单经页面逻辑提交后账目对平、KPI 更新', async () => {
    const staffToken = TOKEN;
    void staffToken;
    el('fOrder').value = (await call('GET', '/api/settlement/orders?ledger=ALL')).body.rows[0].orderNo;
    el('fAmount').value = '142';
    el('fMethod').value = '微信';
    el('fReason').value = '客户补付尾款';
    await ctx.window.__settlementAdmin.addReceiptFromForm();
    await waitFor(() => el('ledgerHint').innerHTML.indexOf('差异 0 项') !== -1, 3000);
    assert.ok(el('kpis').innerHTML.indexOf('对平') !== -1 || el('kpis').innerHTML.indexOf('已对平') !== -1, el('kpis').innerHTML);
    const after = await call('GET', '/api/settlement/reconcile');
    assert.equal(after.body.reconcile.status, 'CLEAN');
  });

  await check('执行对账按钮：生成批次并回显对平统计', async () => {
    await el('btnReconcile').onclick();
    await new Promise((r) => setTimeout(r, 150));
    flushTimers();
    const n = el('notice').textContent;
    assert.ok(n.indexOf('对账完成') !== -1, n);
  });

  const pass = results.filter((r) => r.ok).length;
  process.stdout.write(`\n结算收费页联调验收 ${results.length} 项，通过 ${pass}，失败 ${results.length - pass}\n`);
  server.transport.close();
  await new Promise((r) => server.server.close(r));
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });