'use strict';
/**
 * 小程序陪诊员端页面逻辑联调（home 页）：
 * 用桩 wx / getApp 载入页面定义，真实请求后端，验证
 *   M1 页面按身份加载订单与过程节点清单
 *   M2 过程留痕入口：展开时间线，完成度、待补节点、九节点齐全
 *   M3 按节点补录留痕：提交后回执文案、完成度与已留痕节点即时更新
 * 页面与接口字段名任一处不一致，这里就失败。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const P = path.join(__dirname, '..') + path.sep;
const { start, DEFAULT_SECRET } = require(P + 'backend/src/index');
const { issueToken } = require(P + 'auth/rbac-server');
const PORT = 60000 + Math.floor(Math.random() * 2000), BASE = 'http://127.0.0.1:' + PORT;
const TOK = issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort', displayName: '王丽' }, 3600);

const toasts = [];
let pageDef = null;
global.getApp = () => ({ globalData: { base: BASE, token: TOK, role: 'escort', uid: 'E01' } });
global.Page = (def) => { pageDef = def; };
global.wx = {
  request: ({ url, method, data, header, success, fail }) => {
    fetch(url, { method, headers: header, body: data ? JSON.stringify(data) : undefined })
      .then(async (r) => { const body = await r.json(); if (r.status >= 200 && r.status < 300) success({ statusCode: r.status, data: body }); else fail && fail({ statusCode: r.status, data: body }); })
      .catch((e) => fail && fail(e));
  },
  showToast: ({ title }) => toasts.push(title),
  vibrateShort: () => {},
  onNetworkStatusChange: () => {},
  getLocation: ({ success }) => success({ latitude: 31.2304, longitude: 121.4737 }),
  showModal: ({ success }) => success({ confirm: true, content: '药房 3 号窗口取药 4 种' }),
  redirectTo: () => {},
};

function loadPage() {
  const file = path.join(P, 'miniprogram/pages/home/home.js');
  const src = fs.readFileSync(file, 'utf8');
  const sandboxRequire = (m) => {
    if (m.indexOf('stream') !== -1) return function () { this.open = () => {}; this.close = () => {}; this.attempt = 0; };
    if (m.indexOf('api') !== -1) {
      return {
        request: (method, p, body) => new Promise((resolve, reject) => {
          fetch(BASE + p, { method, headers: { Authorization: 'Bearer ' + TOK, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
            .then(async (r) => { const j = await r.json(); if (r.ok) resolve(j); else reject(j); });
        }),
        newActionId: (pre) => (pre || 'A') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
      };
    }
    return require(m);
  };
  const fn = new Function('require', 'getApp', 'Page', 'wx', src);
  fn(sandboxRequire, global.getApp, global.Page, global.wx);
  const page = Object.assign({}, pageDef, { data: JSON.parse(JSON.stringify(pageDef.data)) });
  page.setData = (patch) => {
    for (const [k, v] of Object.entries(patch)) {
      if (k.indexOf('.') === -1) page.data[k] = v;
      else { const [a, b] = k.split('.'); page.data[a][b] = v; }
    }
  };
  return page;
}

(async () => {
  const srv = start({ port: PORT, data: fs.mkdtempSync(path.join(os.tmpdir(), 'mp-')), host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => setTimeout(r, 200));
  const mk = (pre) => pre + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const act = (tok, body) => fetch(BASE + '/api/actions', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const C = issueToken(DEFAULT_SECRET, { userId: 'C01', role: 'customer' }, 3600);
  const O = issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc' }, 3600);
  const made = await act(C, { actionId: mk('c'), action: 'dispatch', payload: { customerName: '张桂兰', customerPhone: '135', customerId: 'C01', appointmentAt: new Date(Date.now() + 86400000).toISOString(), hospital: '市一', items: [{ code: 'HALF_DAY' }] } });
  const id = made.order.id;
  await act(O, { actionId: mk('d'), action: 'dispatch', orderId: id, payload: { escortId: 'E01' } });
  await act(TOK, { actionId: mk('a'), action: 'accept', orderId: id });
  await act(TOK, { actionId: mk('s'), action: 'start', orderId: id, payload: { location: { latitude: 31.2304, longitude: 121.4737 } } });

  const page = loadPage();
  page.onLoad();
  await new Promise((r) => setTimeout(r, 400));
  const assert = require('assert');
  const results = [];
  const step = async (name, fn) => { try { await fn(); results.push(name); console.log('  ✔ ' + name); } catch (e) { console.log('  ✖ ' + name + '\n    ' + e.message); process.exitCode = 1; } };
  await step('M1 按身份加载订单与过程节点清单', async () => {
    assert.equal(page.data.role, 'escort');
    assert.equal(page.data.orders.length, 1);
    assert.equal(page.data.recordNodes.length, 9, '节点清单必须来自服务端元数据');
  });

  await new Promise((resolve) => { page.openRecords({ currentTarget: { dataset: { order: id } } }); setTimeout(resolve, 300); });
  await step('M2 展开过程时间线：完成度、待补节点、九节点齐全', async () => {
    assert.equal(page.data.rec.open, true);
    assert.equal(page.data.rec.timeline.length, 9);
    assert.equal(page.data.rec.percent, 33, '到院签到后必录完成 1/3');
    assert.ok(page.data.rec.missingText.indexOf('就诊') !== -1, page.data.rec.missingText);
    assert.ok(page.data.rec.timeline.every((n) => n.timeText), '每个节点都要有时间文案（未记录/时间）');
  });

  const pharm = page.data.rec.timeline.find((n) => n.node === 'PHARMACY');
  page.recordNode({ currentTarget: { dataset: { order: id, node: pharm.node } } });
  await new Promise((r) => setTimeout(r, 400));
  await step('M3 补录取药节点：回执、完成度与已留痕节点即时更新', async () => {
    const done = page.data.rec.timeline.filter((n) => n.done).map((n) => n.label);
    assert.deepEqual(done, ['到院', '取药']);
    assert.ok(toasts[toasts.length - 1].indexOf('「取药」已留痕并落库') !== -1, toasts[toasts.length - 1]);
    assert.equal(page.data.rec.percent, 33, '取药非必录节点，完成度保持 33%');
  });
  console.log('\n页面联调验收 ' + results.length + ' 项');
  page.onUnload();
  srv.bus.close();
  await new Promise((r) => srv.server.close(r));
  process.exit(0);
})();
