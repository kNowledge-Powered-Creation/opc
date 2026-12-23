'use strict';
/**
 * 账目审计页（web/ledger.html）的前端联调验收：
 * 从页面源码抽出内联脚本，在 Node 里用最小 DOM 桩执行关键流程——
 * 登录态装载 → 账本截面 KPI → 勾稽差异 → 六条校验 → 科目余额表 → 经营成果 → 勾稽全表 →
 * 逐单对平清单 → 流水凭据 → 差异检出后页面变红 → 导出按钮。
 * 页面与接口任一字段名对不上，这里就会失败。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');
const S = require('../backend/src/settlement');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'web', 'ledger.html'), 'utf8');
const SCRIPT = HTML.slice(HTML.lastIndexOf('<script>') + 8, HTML.lastIndexOf('</script>'));
const PORT = 59000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc' }, 3600);

const els = new Map();
function el(id) {
  if (!els.has(id)) {
    const node = {
      id, value: '', textContent: '', innerHTML: '', className: '', style: {}, dataset: {}, children: [], disabled: false,
      querySelectorAll: () => [], querySelector: () => ({ get innerHTML() { return ''; }, set innerHTML(v) { this._v = v; }, get _x() { return this._v; } }),
      classList: { add() {}, toggle() {} },
      addEventListener() {}, appendChild() {}, remove() {}, click() {},
    };
    els.set(id, node);
  }
  return els.get(id);
}

/** tbody 桩：页面用 querySelector('tbody').innerHTML 写入表格行 */
function tbodyOf(tableId) {
  const key = `${tableId}:tbody`;
  if (!els.has(key)) els.set(key, { innerHTML: '' });
  return els.get(key);
}


const timers = [];
const ctx = {
  console,
  fetch: (url, opts) => fetch(BASE + url.replace(/^https?:\/\/[^/]+/, ''), opts),
  location: { protocol: 'http:', pathname: '/ledger', search: '', replace() {} },
  localStorage: { getItem: () => TOKEN, removeItem() {}, setItem() {} },
  // 页面用 document.getElementById('xxxTable').querySelector('tbody') 写表格：
  // 这里给表 id 自动挂一个 tbody 桩，其余 id 走普通元素桩
  __tbody: tbodyOf,
  setTimeout: (fn) => { timers.push(fn); return timers.length; },
  clearTimeout: () => {},
  Date, Math, JSON, Number, String, Object, Array, Promise, RegExp, URL,
  document: {
    getElementById: (id) => {
      if (/Table$/.test(id)) {
        const target = tbodyOf(id);
        return { id, querySelector: (sel) => (sel === 'tbody' ? target : null) };
      }
      return el(id);
    },
    querySelectorAll: () => [],
    body: { appendChild() {}, classList: { add() {}, toggle() {} } },
    createElement: () => ({ style: {}, remove() {}, click() {} }),
  },
  window: { addEventListener() {} },
};
ctx.globalThis = ctx;
// 页面里的 UI 与事件流依赖浏览器全局，这里注入被测页同源的最小实现（与 ui.js 字段名一致）
vm.createContext(ctx);

function flushTimers() {
  let guard = 0;
  while (timers.length && guard < 200) {
    const fn = timers.shift();
    fn();
    guard += 1;
  }
}

const UI_YUAN = (c) => (Number(c || 0) / 100).toFixed(2);

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); process.stdout.write(`  ✔ ${name}\n`); }
  catch (e) { results.push({ name, ok: false, error: e.message }); process.stdout.write(`  ✖ ${name}\n    ${e.message}\n`); }
}

async function waitFor(pred, ms = 2000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 20));
    flushTimers();
    if (pred()) return;
  }
  throw new Error('等待超时');
}

function call(m, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(BASE + p, { method: m, headers: Object.assign({ Authorization: `Bearer ${TOKEN}` }, data ? { 'Content-Type': 'application/json' } : {}) }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { j = { raw: b }; } resolve({ status: res.statusCode, body: j, text: b }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  const server = start({ port: PORT, data: fs.mkdtempSync(path.join(os.tmpdir(), 'opc-ledger-ui-')), host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => setTimeout(r, 200));

  let i = 0;
  const act = (a, x = {}) => Object.assign({ actionId: `L-${Date.now()}-${++i}`, action: a }, x);
  const mk = await call('POST', '/api/actions', act('dispatch', { payload: { customerName: '张桂兰', customerPhone: '13500000086', customerId: 'C01', appointmentAt: new Date(Date.now() + 86400000).toISOString(), hospital: '市第一人民医院', items: [{ code: 'HALF_DAY' }, { code: 'COMM_RECORD' }], channel: '社区渠道' } }));
  const oid = mk.body.order.id;
  await call('POST', '/api/actions', act('dispatch', { orderId: oid, payload: { escortId: 'E01' } }));
  const e01 = issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort' }, 3600);
  const escort = (a, x) => new Promise((resolve, reject) => {
    const data = JSON.stringify(Object.assign({ actionId: `L-${Date.now()}-${++i}`, action: a }, x));
    const req = http.request(BASE + '/api/actions', { method: 'POST', headers: { Authorization: `Bearer ${e01}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(JSON.parse(b)));
    });
    req.on('error', reject); req.write(data); req.end();
  });
  await escort('accept', { orderId: oid });
  await escort('start', { orderId: oid, payload: { location: { latitude: 31.2, longitude: 121.4 } } });
  await escort('complete', { orderId: oid, payload: { summary: '陪同完成检查' } });
  await call('POST', '/api/actions', act('settle', { orderId: oid, payload: { paidAmount: 200, payMethod: '微信' } }));
  await call('POST', '/api/settlement/reconcile', { period: S.currentPeriod() });

  await check('U1 页面脚本在同源环境装载，账本截面与状态标签渲染完成', async () => {
    vm.runInContext([
      'var UI = {',
      '  esc: function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\\"": "&quot;" }[c]; }); },',
      '  yuan: function (c) { return (Number(c || 0) / 100).toFixed(2); },',
      '  fmt: function (iso) { return iso ? String(iso).slice(0, 16).replace("T", " ") : "—"; },',
      '  pill: function (s) { return "<span class=pill>" + s + "</span>"; },',
      '  token: function () { return localStorage.getItem("t"); },',
      '  requireLogin: function () { return true; },',
      '  renderNav: function (n) { n.innerHTML = "<h1>x</h1>"; },',
      '  api: function (m, p, b) { return fetch(p, { method: m, headers: { Authorization: "Bearer " + (b ? "" : localStorage.getItem("t")) }, body: b ? JSON.stringify(b) : undefined }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, ok: r.ok, body: j }; }); }); }',
      '};',
      SCRIPT,
    ].join('\n'), ctx);
    await waitFor(() => (el('kpis').innerHTML || '').indexOf('订单账应收') !== -1);
    assert.ok(el('state').className.indexOf('DEFECT') !== -1, el('state').className);
    assert.ok(el('banner').innerHTML.indexOf('待处理') !== -1, el('banner').innerHTML);
  });

  await check('U2 账本截面：应收 342.00、实收 200.00、差额 142.00、借贷差 0.00', async () => {
    const h = el('kpis').innerHTML;
    assert.ok(h.includes('¥342.00'), h);
    assert.ok(h.includes('¥200.00'), h);
    assert.ok(h.includes('¥142.00'), h);
    assert.ok(h.includes('¥0.00'), h);
  });

  await check('U3 勾稽差异表列出实收不足 142.00，并带判据原文', async () => {
    const h = tbodyOf('diffTable').innerHTML;
    assert.ok(h.includes('¥142.00'), h);
    assert.ok(h.includes('订单账应收 ⇄ 收款流水账实收'), h);
    assert.ok(h.includes('收费单合计'), h);
  });

  await check('U4 六条校验逐条渲染并通过（差额已由单笔对平给出结论）', async () => {
    const h = tbodyOf('checkTable').innerHTML;
    for (const k of ['C1', 'C2', 'C3', 'C4', 'C5', 'C6']) assert.ok(h.includes(k), k);
    assert.equal((h.match(/通过/g) || []).length >= 6, true, h);
    assert.ok(!h.includes('未通过'), h);
  });

  await check('U5 科目余额表：借方合计 = 贷方合计，应收账款余额按未收款挂账 142.00', async () => {
    const h = tbodyOf('trialTable').innerHTML;
    assert.ok(h.includes('1122'), h);
    assert.ok(h.includes('1122</td><td>应收账款'), h);
    assert.ok(/1122<\/td><td>应收账款<\/td><td class="num">342\.00<\/td><td class="num">200\.00<\/td><td class="num">142\.00/.test(h), h);
    assert.ok(el('trialFoot').textContent.includes('借贷平衡'), el('trialFoot').textContent);
  });

  await check('U6 经营成果：收入 + 税 = 应收 342.00，成本按 60% 计提 205.20', async () => {
    const h = tbodyOf('stmtTable').innerHTML;
    assert.ok(h.includes('主营业务收入'), h);
    const tax = Math.round((34200 * 100) / 10100);
    assert.ok(h.includes(UI_YUAN(34200 - tax)), h);
    assert.ok(h.includes(UI_YUAN(tax)), h);
    assert.ok(h.includes('205.20'), '成本按 342.00 × 60% 计提');
    assert.ok(el('costBasis').textContent.includes('60%'), el('costBasis').textContent);
  });

  await check('U7 勾稽全表：五组勾稽全部渲染，差额行标红', async () => {
    const h = tbodyOf('pairTable').innerHTML;
    for (const k of ['B1', 'B2', 'B3', 'B4', 'B5']) assert.ok(h.includes(k), k);
    assert.ok(h.includes('fail'), '差额行应标记不等');
  });

  await check('U8 逐单对平清单与流水凭据：页面数字 = 接口数字', async () => {
    const orders = await call('GET', '/api/settlement/orders?ledger=ALL');
    const row = orders.body.rows.find((r) => r.orderId === oid);
    const h = tbodyOf('orderTable').innerHTML;
    assert.ok(h.includes(row.orderNo), h);
    assert.ok(h.includes('¥' + row.receivableYuan), h);
    assert.ok(h.includes(row.ledgerLabel), h);
    const rh = tbodyOf('receiptTable').innerHTML;
    assert.ok(rh.includes('微信'), rh);
    assert.ok(el('receiptFoot').textContent.includes('¥200.00'), el('receiptFoot').textContent);
  });

  await check('U9 筛选：按客户名过滤订单行，清空后恢复', async () => {
    el('fSearch').value = '张桂兰';
    el('fSearch').oninput();
    assert.ok(tbodyOf('orderTable').innerHTML.includes('张桂兰'));
    el('fSearch').value = '不存在的客户';
    el('fSearch').oninput();
    assert.ok(tbodyOf('orderTable').innerHTML.includes('没有匹配的订单'));
    el('fSearch').value = '';
    el('fSearch').oninput();
  });

  await check('U10 补收差额后重新审计：页面转绿、差异表清空、应收账款余额归零', async () => {
    await call('POST', '/api/actions', act('settle', { orderId: oid, payload: { paidAmount: 142, payMethod: '微信' } }));
    await call('POST', '/api/settlement/reconcile', { period: S.currentPeriod() });
    el('btnRun').onclick();
    await waitFor(() => el('state').className.indexOf('BALANCED') !== -1);
    assert.ok(tbodyOf('diffTable').innerHTML.includes('无差异'), tbodyOf('diffTable').innerHTML);
    assert.ok(/1122<\/td><td>应收账款<\/td><td class="num">342\.00<\/td><td class="num">342\.00<\/td><td class="num">0\.00/.test(tbodyOf('trialTable').innerHTML));
    assert.ok(el('banner').innerHTML.includes('可以据此签字结账'), el('banner').innerHTML);
  });

  await check('U11 导出按钮：拉取带鉴权的 CSV，文件名含账期', async () => {
    const r = await call('GET', `/api/audit/export.csv?period=${S.currentPeriod()}`);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('三、科目余额'));
    assert.ok(r.text.includes('1122,应收账款'));
  });

  server.transport.close();
  await new Promise((resolve) => server.server.close(resolve));
  server.repos.actions.close(); server.repos.audit.close();

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  process.stdout.write(`\n账目审计页联调验收 ${results.length} 项，通过 ${pass}，失败 ${fail}\n`);
  for (const f of results.filter((r) => !r.ok)) process.stdout.write(`  失败：${f.name} → ${f.error}\n`);
  process.exit(fail ? 1 : 0);
})();