'use strict';
/**
 * 管理后台过程留痕面板（web/admin.html）前端联调验收：
 * 从页面源码抽出同源脚本，在 Node 里用最小 DOM 桩执行——
 * 加载过程台账 → KPI 与节点计数 → 按订单聚合行 → 下钻过程时间线 → 事件刷新。
 * 页面与接口字段名任一处对不上，这里就失败。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'web', 'admin.html'), 'utf8');
const SCRIPT = HTML.slice(HTML.lastIndexOf('<script>') + 8, HTML.lastIndexOf('</script>'));
const PORT = 56000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc' }, 3600);
const E01 = issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort' }, 3600);

const els = new Map();
/** 最小 DOM 节点桩：支持页面脚本用到的 appendChild / innerHTML / lastElementChild / querySelectorAll */
function makeNode(tag) {
  let text = '';
  const node = {
    get textContent() { return text + node.children.map((c) => c.textContent || '').join(''); },
    set textContent(v) { text = String(v); },
    tagName: String(tag || 'div').toUpperCase(), innerHTML: '', className: '', value: '',
    style: {}, dataset: {}, children: [], disabled: false, hidden: false, onclick: null,
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {},
    scrollIntoView() {},
    // 浏览器语义：innerHTML 清空子节点；appendChild 把子节点的 HTML 追加到容器末尾
    appendChild(c) {
      this.children.push(c);
      const html = c._html !== undefined ? c._html : (c.innerHTML || '');
      this._html = (this._html || '') + html;
      return c;
    },
    prepend(c) {
      this.children.unshift(c);
      const html = c._html !== undefined ? c._html : (c.innerHTML || '');
      this._html = html + (this._html || '');
      return c;
    },
    remove() {},
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (sel === '[data-detail]' ? c.dataset && c.dataset.detail !== undefined : false) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    },
    // 订单台行模板以 innerHTML 生成单元格，再取末列挂按钮：空子节点时补一个占位单元格
    get lastElementChild() { return this.children.length ? this.children[this.children.length - 1] : makeNode('td'); },
  };
  Object.defineProperty(node, 'innerHTML', {
    get() { return node._html || ''; },
    set(v) { node._html = String(v); node.children = []; },
  });
  return node;
}

function el(id) {
  if (!els.has(id)) els.set(id, makeNode('div'));
  return els.get(id);
}

/** 行集合按 HTML 归一，避免把单号当元素 id 用 */
function rowsHtml() { return el('recRows').innerHTML; }
function childrenHtml() { return el('recRows').children.map((c) => c._html || c.innerHTML || '').join(''); }

const timers = [];
const ctx = {
  console,
  fetch: (url, opts) => fetch(BASE + url.replace(/^https?:\/\/[^/]+/, ''), opts),
  location: { protocol: 'http:', hash: '' },
  localStorage: { getItem: () => TOKEN },
  setTimeout: (fn) => { timers.push(fn); return timers.length; },
  clearTimeout: () => {},
  Date, Math, JSON, Number, String, Object, Array, Promise, RegExp, Set, Map,
  document: { getElementById: el, createElement: (t) => makeNode(t), querySelectorAll: () => [], querySelector: () => null },
  window: { addEventListener() {} },
  EventStreamClient: function () { this.open = () => {}; this.attempt = 0; },
};
ctx.globalThis = ctx;
vm.createContext(ctx);

function flushTimers() {
  let guard = 0;
  while (timers.length && guard < 200) {
    const fn = timers.shift();
    fn();
    guard += 1;
  }
}

const results = [];
let checkedName = null;
/**
 * 页面脚本以 async 函数插入；源文本里没有挂到 window 上的全局函数，
 * 这里按函数名从源文本切出定义，在桩上下文里执行并取回 Promise。
 */
function runPageFn(name, argsJson) {
  const src = SCRIPT;
  const sig = `\nasync function ${name}(`;
  const at = src.indexOf(sig);
  if (at === -1) throw new Error('页面缺少函数 ' + name);
  let depth = 0;
  let i = src.indexOf('{', at);
  const bodyStart = i;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  const code = `(${src.slice(at + 1, i + 1)})(${argsJson || ''})`;
  return vm.runInContext(code, ctx);
}

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write(`  ✔ ${name}\n`);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    process.stdout.write(`  ✖ ${name}\n    ${e.message}\n`);
  }
}

async function waitFor(pred, ms = 2500) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 20));
    flushTimers();
    if (pred()) return;
  }
  throw new Error('等待超时');
}

function call(token, m, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(BASE + p, { method: m, headers: Object.assign({ Authorization: 'Bearer ' + token }, data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) }, (res) => {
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

(async () => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-ui-rec-'));
  const srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => setTimeout(r, 200));

  let seq = 0;
  const act = (token, a, x) => call(token, 'POST', '/api/actions', Object.assign({ actionId: `UI-${Date.now()}-${++seq}`, action: a }, x));

  const made = await act(TOKEN, 'dispatch', { payload: { customerName: '张桂兰', customerPhone: '13500000086', customerId: 'C01', appointmentAt: new Date(Date.now() + 86400000).toISOString(), hospital: '市第一人民医院', items: [{ code: 'HALF_DAY' }] } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const oid = made.body.order.id;
  const orderNo = made.body.order.data.orderNo;
  assert.equal((await act(TOKEN, 'dispatch', { orderId: oid, payload: { escortId: 'E01' } })).status, 200);
  assert.equal((await act(E01, 'accept', { orderId: oid })).status, 200);
  assert.equal((await act(E01, 'start', { orderId: oid, payload: { location: { latitude: 31.2304, longitude: 121.4737 } } })).status, 200);
  const exam = await call(E01, 'POST', '/api/records', { actionId: 'UI-rec-exam', orderId: oid, nodeType: 'EXAM', payload: { content: '抽血与 B 超已完成' } });
  assert.equal(exam.status, 201, JSON.stringify(exam.body));
  assert.equal((await act(E01, 'complete', { orderId: oid, payload: { summary: '陪同完成检查，医嘱两周后复查' } })).status, 200);

  // 页面初始化链：loadMeta → loadOrders → loadRecords → stream.open（异步，桩环境按定时器推进）
  vm.runInContext(SCRIPT, ctx);
  for (let i = 0; i < 40; i += 1) {
    flushTimers();
    await new Promise((r) => setTimeout(r, 40));
    if (rowsHtml().indexOf(orderNo) !== -1) break;
  }
  assert.ok(rowsHtml().indexOf(orderNo) !== -1, '过程台账未渲染：' + (el('notice').textContent || ''));

  await check('U1 过程台账按订单聚合渲染：单号、节点数、完成度齐全', async () => {
    const html = el('recRows').children.map((c) => c.innerHTML).join('');
    assert.ok(html.indexOf(orderNo) !== -1, '台账必须列出该单号');
    assert.ok(/3\/9 节点/.test(html), '节点留痕数应写在单号下方（到院/检查/就诊三条）：' + html.slice(0, 200));
    assert.match(html, /\d+% <span class="muted">(未开始|进行中|过程完成)<\/span>/);
  });

  await check('U2 顶部 KPI 与接口统计一致（记录数 / 完成单 / 孤儿）', async () => {
    const r = await call(TOKEN, 'GET', '/api/records');
    assert.equal(el('kRecords').textContent, r.body.totals.records);
    assert.equal(el('kOrders').textContent, r.body.totals.ordersWithRecords);
    assert.equal(el('kOrphan').textContent, 0, '无订单归属记录必须为 0');
    assert.equal(el('kDone').textContent, r.body.totals.done);
  });

  await check('U3 节点汇总条：必录节点带标记，已留痕节点高亮计数', async () => {
    const html = el('recNodes').innerHTML;
    assert.ok(html.indexOf('到院*') !== -1, '到院为必录节点');
    assert.ok(html.indexOf('class="n done req"') !== -1, '到院已留痕应高亮且必录');
    assert.ok(/取药\s*0/.test(html), '未留痕的可选节点计数为 0：' + html.slice(0, 200));
  });

  await check('U4 下钻过程时间线：节点时间、留痕内容、来源标注、待补节点', async () => {
    el('recTimeline').innerHTML = '';
    await runPageFn('loadRecordDetail', JSON.stringify(oid));
    await waitFor(() => el('recTimeline').children.length >= 9);
    const html = el('recTimeline').innerHTML;
    assert.equal(el('recDetail').hidden, false);
    assert.ok(el('recDetailTitle').textContent.indexOf(orderNo) !== -1, el('recDetailTitle').textContent);
    const examLi = [...el('recTimeline').children].find((li) => li.innerHTML.indexOf('检查') !== -1 && li.className === 'done');
    assert.ok(examLi, '检查节点应有对应时间线条目');
    assert.ok(examLi.textContent.indexOf('抽血与 B 超已完成') !== -1, '检查节点应显示留痕内容：' + JSON.stringify([examLi.textContent, examLi.children.map((c) => [c.tagName, c.className, c.innerHTML])]));
    assert.ok(el('recTimeline').textContent.indexOf('陪同完成检查，医嘱两周后复查') !== -1, '就诊节点应显示陪诊小结：' + el('recTimeline').textContent.slice(0, 300));
    assert.ok(el('recTimeline').textContent.indexOf('订单流转自动留痕') !== -1 || html.indexOf('订单流转自动留痕') !== -1, '自动留痕应标注来源');
    assert.ok(el('recTimeline').textContent.indexOf('待补录') !== -1, '未留痕必录节点必须标注待补');
    assert.equal(el('recTimeline').children.length, 9, '时间线应含全部 9 个节点');
    assert.ok(el('recDetailMeta').textContent.indexOf('过程完成度') === 0, el('recDetailMeta').textContent);
    assert.ok(el('recDetailPct').style.width.endsWith('%'), '完成度进度条需按百分比渲染');
  });

  await check('U5 事件到达后刷新过程台账（visit_recorded → loadRecords）', async () => {
    const before = el('recRows').children.map((c) => c.innerHTML).join('');
    // 订单进入已完成：补录「离院」节点（离开院区时间），台账节点数随之变化
    const leave = await call(E01, 'POST', '/api/records', { actionId: 'UI-rec-leave', orderId: oid, nodeType: 'LEAVE', payload: { content: '12:30 离院，客户由家属接回' } });
    assert.equal(leave.status, 201, JSON.stringify(leave.body));
    await runPageFn('loadRecords', JSON.stringify(oid));
    const rowHtml = () => el('recRows').children.map((c) => c.innerHTML).join('');
    await waitFor(() => rowHtml().indexOf('4/9 节点') !== -1);
    assert.notEqual(rowHtml(), before, '台账节点数应随新留痕更新');
    await waitFor(() => el('recTimeline').textContent.indexOf('离院，客户由家属接回') !== -1);
  });

  srv.transport.close();
  srv.bus.close();
  await new Promise((r) => srv.server.close(r));
  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n过程留痕面板验收 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}\n`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  process.stderr.write(e.stack + '\n');
  process.exit(2);
});