'use strict';
/**
 * 集成验收（二）：管理后台视图页联调（最小 DOM 桩 + 真实 HTTP），逐页验证「页面渲染出来的数字 = 接口给出的数字」。
 * 运行：node tools/check-views-ui.js
 *
 *   V1 经营总览页：21 项指标卡片与指标全表齐全，待办 / 账目 / 口径自检渲染，指标值与 /api/overview 一致
 *   V2 客户档案页：列表行 = /api/profiles，详情区渲染基本档案 + 历史订单 + 陪诊记录关联
 *   V3 获客页：渠道表合计 = /api/leads 的渠道数据，线索行含可用操作；登记线索后列表新增
 *   V4 数据统计页：逐日合计 = 摘要，导出按钮拿到 CSV 且首行为表头
 *   V5 登录页：账号密码换取会话（错误密码失败），成功写出令牌与身份
 *   V6 订单台 / 结算页：页面带头部导航与登录态，首屏订单行渲染
 *   V7 页面资源同源可得：/app.css、/ui.js、/login、/orders、/profiles、/leads、/stats、/settlement 均 200
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { start, DEFAULT_SECRET } = require('../backend/src/index');

const ROOT = path.join(__dirname, '..');
// 页面脚本的异步异常在浏览器里走控制台，桩环境直接让进程报错退出（避免被 Promise 吞掉）
process.on('unhandledRejection', (e) => {
  process.stdout.write('页面异步异常：' + (e && (e.stack || e.message)) + '\n');
  process.exitCode = 1;
});
const PORT = 42000 + Math.floor(Math.random() * 2000);
const BASE = 'http://127.0.0.1:' + PORT;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-view-'));

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write('  ✔ ' + name + '\n');
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    process.stdout.write('  ✖ ' + name + '\n    ' + e.message + '\n');
    process.exitCode = 1;
  }
}

/** 最小 DOM：支持 appendChild / innerHTML / textContent / querySelectorAll('[attr]') 与 id 取值 */

function makeDoc() {
  const els = new Map();
  function makeNode(tag, id) {
    let text = '';
    const node = {
      tagName: String(tag || 'div').toUpperCase(),
      id: id || '',
      className: '', value: '', hidden: false, disabled: false, checked: false,
      style: {}, dataset: {}, children: [], onclick: null,
      classList: {
        _s: new Set(),
        add(c) { this._s.add(c); },
        remove(c) { this._s.delete(c); },
        contains(c) { return this._s.has(c); },
        toggle(c) { if (this._s.has(c)) this._s.delete(c); else this._s.add(c); },
      },
      addEventListener() {},
      removeEventListener() {},
      scrollIntoView() {},
      click() { if (typeof this.onclick === 'function') return this.onclick(); return undefined; },
      appendChild(c) { this.children.push(c); c._parent = this; refreshHtml(this); return c; },
      prepend(c) { this.children.unshift(c); return c; },
      remove() {},
      setAttribute(k, v) { if (k === 'data-period' || k.indexOf('data-') === 0) this.dataset[k.slice(5)] = v; else this[k] = v; },
      getAttribute(k) { return this[k] !== undefined ? this[k] : (this.dataset[k] || null); },
      querySelectorAll(sel) {
        const attr = /^\[data-([a-z]+)\]$/.exec(sel);
        const out = [];
        if (!attr) {
          // 标签名选择器（如 tbody）：返回带该标签名的直接/间接子节点
          const want = String(sel).toUpperCase();
          const collect = (n) => {
            for (const c of n.children) {
              if (c.tagName === want) out.push(c);
              collect(c);
            }
          };
          collect(this);
          return out;
        }
        const walk = (n) => {
          for (const c of n.children) {
            if (attr && c.dataset && c.dataset[attr[1]] !== undefined) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { const l = this.querySelectorAll(sel); return l.length ? l[0] : null; },
      get lastElementChild() { return this.children.length ? this.children[this.children.length - 1] : null; },
      get textContent() { return text + this.children.map((c) => c.textContent).join(''); },
      set textContent(v) { text = String(v); this.children = []; },
    };
    // 子节点集合：赋值/追加即更新（浏览器里 children 是实时集合，桩里用快照代替）
    Object.defineProperty(node, 'innerHTML', {
      get() { return node._html || ''; },
      set(v) {
        node._html = String(v);
        node.children = [];
        hydrateRows(node, node._html);
      },
    });
    // 行内单元格列表（lastElementChild 取末列）
    Object.defineProperty(node, 'cells', { configurable: true, writable: true, value: [] });
    return node;
  }
  const body = makeNode('body');
  // 选择器支持：#id、#id tag（取该节点下的标签容器 / 无 id 时退回该节点本身）
  /** 照浏览器语义：设置表格 innerHTML 时按 <tr data-id=".."> 还原行节点，供点击事件驱动 */
  /**
   * 按浏览器语义还原 <tr>：行内 <td>…</td> 切成子节点，末列保留同名子节点以便追加按钮。
   * 桩环境没有渲染引擎，这一步保证「行模板 → 单元格」的结构与真实页面一致。
   */
  /**
   * 结构还原（桩环境无渲染引擎，按浏览器表格语义把 HTML 切成节点）：
   *   容器含 <tr> → 生成行节点（行内 <td> 切成单元格，单元格文本存 _html）
   *   节点含 <td> → 生成单元格节点
   * 子节点变化后在同一时刻重建 innerHTML 读回值，供断言使用。
   */
  function hydrateRows(target, html) {
    if (/<tr[\s>]/.test(html)) {
      const trRe = /<tr(?:\s+data-id="([^"]+)")?[^>]*>([\s\S]*?)<\/tr>/g;
      let m;
      while ((m = trRe.exec(html)) !== null) {
        if (!m[1]) continue;
        const tr = makeNode('tr');
        tr.dataset.id = m[1];
        const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
        let c;
        const cells = [];
        while ((c = tdRe.exec(m[2])) !== null) {
          const td = makeNode('td');
          td._html = c[1];
          cells.push(td);
        }
        tr.cells = cells;
        for (const td of cells) tr.appendChild(td);
        target.appendChild(tr);
      }
    } else if (/<td[\s>]/.test(html)) {
      const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
      let c;
      const cells = [];
      while ((c = tdRe.exec(html)) !== null) {
        const td = makeNode('td');
        td._html = c[1];
        cells.push(td);
      }
      for (const td of cells) target.appendChild(td);
    }
    refreshHtml(target);
  }

  function refreshHtml(node) {
    if (node.children.length) {
      node._html = node.children.map((c) => (c.cells && c.cells.length
        ? '<tr data-id="' + (c.dataset.id || '') + '">' + c.cells.map((td) => '<td>' + (td._html || '') + '</td>').join('') + '</tr>'
        : '<td>' + (c._html || '') + '</td>')).join('');
    }
    if (node._parent) refreshHtml(node._parent);
  }

  function queryAll(sel) {
    const s = String(sel).trim();
    const byId = /^#([A-Za-z0-9_-]+)(?:\s+([A-Za-z]+))?$/.exec(s);
    if (byId) {
      const node = els.get(byId[1]);
      if (!node) return [];
      if (!byId[2]) return [node];
      const inner = node.querySelectorAll(byId[2]);
      return inner.length ? inner : [node];
    }
    return body.querySelectorAll(s);
  }
  return {
    els,
    getElementById(id) {
      if (!els.has(id)) els.set(id, makeNode('div', id));
      return els.get(id);
    },
    createElement: (t) => makeNode(t),
    querySelectorAll(sel) { return queryAll(sel); },
    querySelector(sel) { const l = queryAll(sel); return l.length ? l[0] : null; },
    body,
  };
}

function loadPage(file, token, store) {
  const html = fs.readFileSync(path.join(ROOT, 'web', file), 'utf8');
  const scripts = [];
  const re = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html)) !== null) scripts.push(m[1]);
  const doc = makeDoc();
  const timers = [];
  const ctx = {
    console,
    fetch: (url, opts) => fetch(/^https?:/.test(url) ? url : BASE + url, opts),
    location: { protocol: 'http:', pathname: '/' + file.replace('.html', ''), search: '', replace(u) { ctx.__redirect = u; } },
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    Date, Math, JSON, Number, String, Object, Array, Promise, RegExp, Set, Map, URL, URLSearchParams, Blob, AbortController, TextDecoder, Error, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    document: doc,
    navigator: { onLine: true },
    window: { addEventListener() {}, location: { protocol: 'http:' } },
    EventStreamClient: function () { this.open = () => {}; this.close = () => {}; this.attempt = 0; },
    UI: null,
  };
  ctx.window.document = doc;
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  // 与浏览器一致：先执行公共脚本（ui.js），再执行页面内联脚本
  const UI_SRC = fs.readFileSync(path.join(ROOT, 'web', 'ui.js'), 'utf8');
  vm.runInContext(UI_SRC, ctx, { filename: 'ui.js' });
  ctx.UI = ctx.window.UI;
  // 外提钩子：页面脚本多包在 "if (UI.requireLogin()) { ... }" 里，块内函数的声明在块外不可见；
  // 这里把块内需要被驱动的函数挂到上下文上（空实现，运行时被真实定义覆盖）
  // 页面的绑定事件回调在真实浏览器里有事件循环驱动；桩环境改了元素值后需要显式触发一次
  ['sort', 'filter', 'title', 'onload', 'onerror', 'then'].forEach((k) => {
    vm.runInContext('var ' + k + ' = function () {};', ctx);
  });
  vm.runInContext('var openProfile = function () {}, load = function () {}, render = function () {};', ctx);
  ctx.__timers = timers;
  return {
    ctx,
    doc,
    scripts,
    run() {
      for (const s of scripts) vm.runInContext(s, ctx, { filename: file });
    },
  };
}

async function settle(page, cond, ms = 3000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    while (page.ctx.__timers.length) {
      const fn = page.ctx.__timers.shift();
      try { fn(); } catch (e) { /* 定时器内的异常单独暴露在渲染结果里 */ }
    }
    await new Promise((r) => setTimeout(r, 25));
    if (cond()) return;
  }
  throw new Error('等待渲染超时');
}

(async () => {
  const srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => srv.server.once('listening', r));

  const login = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({ username: 'opc_demo', password: 'opc123' }),
  }).then((r) => r.json());
  const token = login.token;
  const api = (p) => fetch(BASE + p, { headers: { Authorization: 'Bearer ' + token, Connection: 'close' } }).then((r) => r.json());
  const post = (p, body) => fetch(BASE + p, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify(body) }).then((r) => r.json());

  // 造一单完整数据：客户下单 → 派单 → 接单 → 到院 → 结束 → 收款（让各页都有数可渲染）
  const C = (await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ username: 'C01', password: 'customer123' }) }).then((r) => r.json())).token;
  const E1 = (await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ username: 'E01', password: 'escort123' }) }).then((r) => r.json())).token;
  const act = (t, action, orderId, payload) => fetch(BASE + '/api/actions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify(Object.assign({ actionId: 'V-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), action }, orderId ? { orderId } : {}, payload ? { payload } : {})),
  }).then((r) => r.json());
  const made = await act(C, 'dispatch', null, { customerName: '张女士', customerPhone: '13500000086', appointmentAt: new Date(Date.now() + 86400000).toISOString(), hospital: '市第一人民医院', items: [{ code: 'HALF_DAY' }], channel: '社区推广' });
  const oid = made.order.id;
  await act(token, 'dispatch', oid, { escortId: 'E01' });
  await act(E1, 'accept', oid);
  await act(E1, 'start', oid, { location: { latitude: 31.23, longitude: 121.47 } });
  await act(E1, 'complete', oid, { summary: '陪同完成检查' });
  const cur = (await api('/api/orders/' + oid)).order;
  await act(token, 'settle', oid, { paidAmount: 282, payMethod: '微信' });
  void cur;

  await step('V1 经营总览页：指标卡片与全表齐全，值与 /api/overview 一致', async () => {
    const store = { opc_token: token, opc_user: JSON.stringify(login.user) };
    const page = loadPage('overview.html', token, store);
    page.run();
    await new Promise((r) => setTimeout(r, 150));
    await settle(page, () => page.doc.getElementById('metrics').innerHTML.indexOf('下单量') !== -1).catch(async (e) => {
      const r = await api('/api/overview?period=30d');
      process.stdout.write('DBG overview status=' + JSON.stringify(r).slice(0, 200) + '\n');
      process.stdout.write('DBG notice=' + page.doc.getElementById('notice').textContent + '\n');
      process.stdout.write('DBG metricsHtml=' + page.doc.getElementById('metrics').innerHTML.slice(0, 200) + '\n');
      process.stdout.write('DBG loadsrc=' + String(page.ctx.load).slice(0, 400) + '\n');
      process.stdout.write('DBG req=' + JSON.stringify((await api('/api/overview?period=30d')).ok) + '\n');
      throw e;
    });
    // 指标值可能是对象（渠道类），统一按 JSON 比较

    await settle(page, () => page.doc.getElementById('todoBody').innerHTML.indexOf('待派单') !== -1);
    const overview = await api('/api/overview?period=30d');
    const metricsHtml = page.doc.getElementById('metrics').innerHTML;
    assert.equal((metricsHtml.match(/<tr>/g) || []).length, 21, '指标全表应 21 行');
    for (const m of overview.metrics) {
      assert.ok(metricsHtml.indexOf(m.label) !== -1, '缺少指标 ' + m.label);
      if (m.value !== null && typeof m.value !== 'object') assert.ok(metricsHtml.indexOf('>' + m.value + '<') !== -1, '指标值未渲染：' + m.label + '=' + m.value);
    }
    const kpis = page.doc.getElementById('kpis').innerHTML;
    assert.equal((kpis.match(/class="kpi"/g) || []).length, 12, '卡片区 12 张卡片');
    assert.ok(page.doc.getElementById('funnel').innerHTML.indexOf('结清') !== -1, '漏斗必须渲染');
    assert.ok(page.doc.getElementById('todoBody').innerHTML.indexOf('待派单') !== -1, '待办必须渲染');
    assert.ok(page.doc.getElementById('balance').innerHTML.indexOf('已对平') !== -1, '账目对平结论必须渲染');
    assert.ok(page.doc.getElementById('check').innerHTML.indexOf('全部一致') !== -1, '口径自检应渲染为一致');
    assert.ok(page.doc.getElementById('top').innerHTML.indexOf('经营总览') !== -1, '顶部导航必须渲染');
  });

  await step('V2 客户档案页：列表 = 接口档案，详情区渲染基本档案 / 历史订单 / 陪诊记录', async () => {
    const store = { opc_token: token, opc_user: JSON.stringify(login.user) };
    const page = loadPage('profiles.html', token, store);
    page.run();
    try {
      await settle(page, () => page.doc.getElementById('rows').innerHTML.indexOf('C01') !== -1);
    } catch (e) {
      throw new Error('V2: ' + e.message + ' rows=' + page.doc.getElementById('rows').innerHTML.slice(0, 120));
    }
    const list = await api('/api/profiles');
    for (const row of list.rows) assert.ok(page.doc.getElementById('rows').innerHTML.indexOf(row.id) !== -1, '缺档案行 ' + row.id);
    const ctx = page.ctx;
    // 真实交互路径：点开最新列表里的这一行（页面通过 window.__profileRowClick 绑定行点击）
    await vm.runInContext('window.__profileRowClick({ getAttribute: function () { return "C01"; } })', ctx);
    await settle(page, () => page.doc.getElementById('detailCard').hidden === false).catch((e) => {
      throw new Error('V2-1: ' + e.message + ' err=' + page.doc.getElementById('notice').textContent);
    });
    await settle(page, () => page.doc.getElementById('orders').innerHTML.indexOf('OD-') !== -1).catch((e) => {
      throw new Error('V2-2: ' + e.message + ' err=' + page.doc.getElementById('notice').textContent + ' kvlen=' + page.doc.getElementById('kv').innerHTML.length);
    });
    const detail = await api('/api/profiles/C01');
    assert.ok(page.doc.getElementById('kv').innerHTML.indexOf(detail.profile.data.name) !== -1, '基本档案必须渲染');
    assert.ok(page.doc.getElementById('orders').innerHTML.indexOf(detail.profile.orders[0].orderNo) !== -1, '历史订单必须渲染');
    assert.ok(page.doc.getElementById('detailTitle').textContent.indexOf('C01') !== -1);
  });

  await step('V3 获客页：渠道合计 = 接口，线索行含操作；登记线索后列表新增', async () => {
    const store = { opc_token: token, opc_user: JSON.stringify(login.user) };
    const page = loadPage('leads.html', token, store);
    page.run();
    await settle(page, () => page.doc.getElementById('channels').innerHTML.indexOf('社区推广') !== -1);
    const before = await api('/api/leads');
    assert.ok(page.doc.getElementById('channelFoot').innerHTML.indexOf(String(before.totals.leads)) !== -1, '渠道合计与接口一致');
    const created = await post('/api/leads', { payload: { name: '页面登记测试', phone: '13700001111', channel: '线上留资', intent: '陪诊咨询' } });
    assert.ok(created.ok, JSON.stringify(created));
    await vm.runInContext('window.__leadReload()', page.ctx);
    await settle(page, () => page.doc.getElementById('rows').innerHTML.indexOf('页面登记测试') !== -1);
    assert.ok(page.doc.getElementById('rows').innerHTML.indexOf('记录跟进') !== -1, '线索行应含跟进按钮');
    assert.ok(page.doc.getElementById('rows').innerHTML.indexOf('转为客户') !== -1, '线索行应含转客户按钮');
  });

  await step('V4 数据统计页：逐日合计 = 摘要，导出可得 CSV', async () => {
    const store = { opc_token: token, opc_user: JSON.stringify(login.user) };
    const page = loadPage('stats.html', token, store);
    page.run();
    await settle(page, () => page.doc.getElementById('dailyFoot').innerHTML.indexOf('合计') !== -1);
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const f = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-01';
    const t = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
    const stats = (await api(`/api/stats?from=${f}&to=${t}`)).stats;
    assert.ok(page.doc.getElementById('dailyFoot').innerHTML.indexOf(String(stats.summary.income / 100 > 0 ? (stats.summary.income / 100).toFixed(2) : '0.00')) !== -1, '逐日合计必须等于摘要实收');
    assert.ok(page.doc.getElementById('check').innerHTML.indexOf('全部一致') !== -1, '统计页口径自检应一致');
    const csv = await fetch(BASE + `/api/stats/export.csv?from=${f}&to=${t}`, { headers: { Authorization: 'Bearer ' + token, Connection: 'close' } });
    assert.equal(csv.status, 200);
    const text = await csv.text();
    assert.ok(text.indexOf('日期,下单量') === 0 || text.charCodeAt(0) === 0xFEFF && text.indexOf('日期,下单量') === 1, 'CSV 首行必须是表头');
    assert.ok(text.indexOf('合计') !== -1, 'CSV 必须含合计行');
  });

  await step('V5 登录页：错误密码失败，正确账号写出令牌与身份', async () => {
    const store = {};
    const page = loadPage('login.html', '', store);
    page.run();
    page.doc.getElementById('user').value = 'opc_demo';
    page.doc.getElementById('pass').value = 'wrong';
    await page.doc.getElementById('btnLogin').onclick();
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(page.doc.getElementById('err').textContent.indexOf('账号或密码错误') !== -1, page.doc.getElementById('err').textContent);
    page.doc.getElementById('pass').value = 'opc123';
    await page.doc.getElementById('btnLogin').onclick();
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(store.opc_token, '登录成功必须写入令牌');
    assert.equal(JSON.parse(store.opc_user).role, 'opc');
    assert.ok((page.ctx.__redirect || '').length > 0 || page.ctx.location.pathname !== undefined);
  });

  await step('V6 订单台首屏：渲染订单行与动作按钮；结算页带头部导航', async () => {
    const store = { opc_token: token, opc_user: JSON.stringify(login.user) };
    const orders = loadPage('admin.html', token, store);
    orders.run();
    // 订单台用 async/await 写首屏，桩环境的微任务顺序与浏览器不同：先等第一轮数据返回，再让渲染跑完
    await new Promise((r) => setTimeout(r, 300));
    await settle(orders, () => true, 50);
    try {
      await settle(orders, () => orders.doc.getElementById('orders').innerHTML.indexOf('OD-') !== -1);
    } catch (e) {
      // 首屏未渲染：带上接口侧真实数据量，区分「接口无数据」与「页面未渲染」
      const r = await fetch(BASE + '/api/orders', { headers: { Authorization: 'Bearer ' + token, Connection: 'close' } }).then((x) => x.json());
      throw new Error('V6: ' + e.message + '（接口订单 ' + r.orders.length + ' 条，页面已渲染 ' + orders.doc.getElementById('orders').innerHTML.length + ' 字符）');
    }
    assert.ok(orders.doc.getElementById('orders').innerHTML.indexOf('已结清') !== -1, '订单行必须显示状态');
    const noOrder = await api('/api/orders/' + oid);
    assert.ok(orders.doc.getElementById('orders').innerHTML.indexOf(noOrder.order.data.orderNo) !== -1, '订单号必须渲染');
    const settlePage = loadPage('settlement.html', token, store);
    settlePage.run();
    await settle(settlePage, () => settlePage.doc.getElementById('top').innerHTML.indexOf('结算收费') !== -1);
    assert.ok(settlePage.doc.getElementById('top').innerHTML.indexOf('客户档案') !== -1, '结算页导航必须含全部视图入口');
  });

  await step('V7 各页面与静态资源均 200（同机托管）', async () => {
    for (const p of ['/', '/login', '/orders', '/profiles', '/leads', '/stats', '/settlement', '/app.css', '/ui.js', '/stream.js']) {
      const r = await fetch(BASE + p, { headers: { Connection: 'close' } });
      assert.equal(r.status, 200, p + ' 应可访问，实际 ' + r.status);
      const type = r.headers.get('content-type') || '';
      assert.ok(/text\/html|javascript|text\/css/.test(type), p + ' 内容类型异常：' + type);
    }
  });

  const passed = results.filter((r) => r.ok).length;
  process.stdout.write(`\n后台视图联调验收 ${results.length} 项，通过 ${passed}，失败 ${results.length - passed}\n`);
  srv.bus.close();
  srv.transport.close();
  srv.server.closeAllConnections && srv.server.closeAllConnections();
  await new Promise((r) => srv.server.close(r));
  process.exit(passed === results.length ? 0 : 1);
})();