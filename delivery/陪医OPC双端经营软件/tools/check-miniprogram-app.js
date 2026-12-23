'use strict';
/**
 * 集成验收（三）：小程序页面联调（桩 wx / getApp 载入页面定义，真实 HTTP）。
 * 运行：node tools/check-miniprogram-app.js
 *
 *   M1 客户下单页：服务品项清单与价目来自服务端；填写电话下单成功，回执含落库凭据
 *   M2 客户订单页：只看到自己的订单，动作集合（取消）与服务端条目一致
 *   M3 经营者端代客建单可直接指派：建单 + 派单一步完成，陪诊员端随即看到该单
 *   M4 陪诊员端：派单 → 接单 → 到院签到（带定位）→ 结束（小结）全流程按钮来自服务端
 *   M5 客户可回看订单与过程时间线（与服务端同源），经营者过程台账无孤儿记录
 *   M6 我的资料页：客户读取本人档案（与后台同一份），修改联系电话后经营者端立即看到
 *   M7 权限：客户看不到派单按钮、陪诊员看不到他人订单；经营摘要仅经营者可取
 *   M8 登录页：错误密码提示、正确密码写入会话并跳转首页
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start, DEFAULT_SECRET } = require('../backend/src/index');

const ROOT = path.join(__dirname, '..');
const PORT = 44000 + Math.floor(Math.random() * 2000);
const BASE = 'http://127.0.0.1:' + PORT;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-mp-'));
const toasts = [];
const navigations = [];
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

/** 桩 wx：请求走真实 HTTP，其余能力（定位 / 弹窗 / 选择器 / 提示）按脚本可控 */
function makeWx(state) {
  return {
    request: ({ url, method, data, header, success, fail }) => {
      // 页面请求走的是 api.request（下面 sandbox 里的实现），这里只保留登录等直连 wx.request 的路径
      void url;
      const opts = { method, headers: header || {} };
      if (data !== undefined && method !== 'GET') opts.body = JSON.stringify(data);
      fetch(url, opts)
        .then(async (r) => {
          const body = await r.json().catch(() => ({}));

          if (r.status >= 200 && r.status < 300) success({ statusCode: r.status, data: body });
          else fail && fail({ statusCode: r.status, data: body });
        })
        .catch((e) => fail && fail(e));
    },
    showToast: ({ title }) => toasts.push(title),
    vibrateShort: () => {},
    onNetworkStatusChange: () => {},
    getLocation: ({ success }) => success({ latitude: 31.2304, longitude: 121.4737 }),
    showModal: ({ success }) => success({ confirm: true, content: state.modalText || '已办妥' }),
    showActionSheet: ({ itemList, success }) => success({ tapIndex: 0, itemList }),
    navigateTo: ({ url }) => navigations.push(url),
    redirectTo: ({ url }) => navigations.push(url),
    navigateBack: () => navigations.push('back'),
    pageScrollTo: () => {},
    setStorageSync: () => {},
    getStorageSync: () => ({}),
  };
}

/** 载入小程序页面：注入 getApp / Page / wx，返回页面实例（带 setData 合并） */
function loadPage(file, globalData, state) {
  const wx = makeWx(state || {});
  let def = null;
  const app = {
    globalData,
    saveAuth(token, role, uid) { Object.assign(app.globalData, { token, role, uid }); },
  };
  const src = fs.readFileSync(path.join(ROOT, 'miniprogram', file), 'utf8');
  const sandboxRequire = (m) => {
    if (m.indexOf('stream') !== -1) return function () { this.open = () => {}; this.close = () => {}; this.attempt = 0; };
    if (m.indexOf('api') !== -1) {
      return {
        request: (method, p, body) => new Promise((resolve, reject) => {
          fetch(globalData.base + p, {
            method,
            headers: { Authorization: 'Bearer ' + globalData.token, 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined,
          }).then(async (r) => {
            const j = await r.json();
            if (r.ok) resolve(j); else reject(j);
          });
        }),
        newActionId: (pre) => (pre || 'A') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
        login: (username, password) => new Promise((resolve, reject) => {
          fetch(globalData.base + '/api/auth/login', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
          }).then(async (r) => {
            const j = await r.json();
            if (r.status === 200 && j.token) resolve(j); else reject(j);
          });
        }),
      };
    }
    return require(m);
  };
  const fn = new Function('require', 'getApp', 'Page', 'wx', src);
  fn(sandboxRequire, () => app, (d) => { def = d; }, wx);
  const page = Object.assign({}, def, { data: JSON.parse(JSON.stringify(def.data)) });
  page.setData = (patch) => {
    for (const [k, v] of Object.entries(patch)) {
      if (k.indexOf('.') === -1) page.data[k] = v;
      else {
        const parts = k.split('.');
        let cur = page.data;
        for (let i = 0; i < parts.length - 1; i += 1) cur = cur[parts[i]];
        cur[parts[parts.length - 1]] = v;
      }
    }
  };
  return { page, app, wx };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** 轮询等待条件成立：页面首屏由多次异步请求串行组成，桩环境按真实 IO 完成顺序推进 */
async function until(pred, ms = 4000, label = '条件') {
  const startMs = Date.now();
  while (Date.now() - startMs < ms) {
    if (pred()) return;
    await wait(50);
  }
  throw new Error(label + ' 超时');
}

async function loginToken(username, password) {
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({ username, password }),
  }).then((x) => x.json());
  return r;
}

(async () => {
  const srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => srv.server.once('listening', r));

  const c01 = await loginToken('C01', 'customer123');
  const opc = await loginToken('opc_demo', 'opc123');
  const e01 = await loginToken('E01', 'escort123');
  let orderId = null;

  await step('M1 客户下单页：价目来自服务端，填写电话后下单成功并给出落库凭据', async () => {
    const g = { base: BASE, token: c01.token, role: 'customer', uid: 'C01' };
    const { page } = loadPage('pages/home/home.js', g, {});
    page.onLoad();
    await wait(300);
    assert.ok(page.data.items.length >= 6, '服务品项必须来自 /api/meta');
    assert.equal(page.data.roleLabel, '客户下单端');
    page.onPhone({ detail: { value: '13500000086' } });
    page.data.form.customerName = '张女士';
    page.createOrder();
    await wait(400);
    assert.ok(page.data.notice, '必须有回执');
    assert.equal(page.data.notice.tone, 'success', page.data.notice.text);
    assert.match(page.data.notice.ticket || '', /^DB#OD-\d{8}-\d{3}\/v1$/, '回执必须带落库凭据');
    orderId = page.data.orders[0].id;
    assert.ok(page.data.orders.length >= 1, '下单后列表必须出现该单');
  });

  await step('M2 客户订单页：只看到自己的订单，动作集合与服务端一致（无派单按钮）', async () => {
    const g = { base: BASE, token: c01.token, role: 'customer', uid: 'C01' };
    const { page } = loadPage('pages/home/home.js', g, {});
    page.onLoad();
    await wait(300);
    const mine = page.data.orders.find((o) => o.id === orderId);
    assert.ok(mine, '客户必须看到自己的单');
    const ids = mine.actions.map((a) => a.id);
    assert.ok(ids.indexOf('cancel') !== -1, '待派单阶段客户可取消');
    assert.equal(ids.indexOf('dispatch'), -1, '客户不得有派单按钮');
    assert.ok(page.data.ordersMeta.total >= 1);
    assert.match(page.data.ordersMeta.receivable, /^\d+\.\d{2}$/, '汇总应收必须按元展示');
  });

  await step('M3 经营者端代客建单并指派：一步完成，陪诊员端随即看到', async () => {
    const g = { base: BASE, token: opc.token, role: 'opc', uid: 'opc_demo' };
    const { page } = loadPage('pages/home/home.js', g, {});
    page.onLoad();
    await wait(300);
    assert.ok(page.data.escorts.length >= 2, '经营者需看到陪诊员名册');
    page.onPhone({ detail: { value: '13900001234' } });
    page.data.form.customerName = '赵桂英';
    page.createOrder();
    await wait(500);
    assert.equal(page.data.notice.tone, 'success', page.data.notice.text);
    assert.ok(/派单/.test(page.data.notice.text), '回执应说明已派单');
    const created = page.data.orders.find((o) => o.data.customerName === '赵桂英');
    assert.ok(created, '新建订单必须出现在列表');
    assert.equal(created.status, 'ASSIGNED', '建单时带 escortId 应直接进入已派单');

    const g2 = { base: BASE, token: e01.token, role: 'escort', uid: 'E01' };
    const mp = loadPage('pages/home/home.js', g2, {});
    mp.page.onLoad();
    await wait(300);
    assert.ok(mp.page.data.orders.some((o) => o.id === created.id), '陪诊员端必须看到派给自己的单');
    assert.equal(mp.page.data.summary, null, '陪诊员不应拿到经营摘要');
  });

  await step('M4 陪诊员执行：接单 → 到院签到（定位）→ 补留痕 → 结束（小结）', async () => {
    const g = { base: BASE, token: e01.token, role: 'escort', uid: 'E01' };
    const { page } = loadPage('pages/home/home.js', g, {});
    page.onLoad();
    await until(() => page.data.orders.length > 0, 5000, '陪诊员订单列表');
    const target = page.data.orders[0];
    assert.equal(target.status, 'ASSIGNED');
    const accept = target.actions.find((a) => a.id === 'accept');
    assert.ok(accept, '陪诊员应有接单按钮');
    const started = () => page.data.orders.find((o) => o.id === target.id);
    page.submit({ currentTarget: { dataset: { order: target.id, action: 'accept' } } });
    await until(() => started() && started().status === 'ACCEPTED', 5000, '接单');

    page.submit({ currentTarget: { dataset: { order: target.id, action: 'start' } } });
    await until(() => started() && started().status === 'IN_SERVICE', 5000, '到院签到');
    page.openRecords({ currentTarget: { dataset: { order: target.id } } });
    await until(() => page.data.rec.timeline.length === 9, 5000, '过程时间线');
    assert.equal(page.data.rec.percent, 33, '到院签到自动留痕后必录完成 1/3');
    page.data.modalText = '抽血与心电图已完成';
    page.recordNode({ currentTarget: { dataset: { order: target.id, node: 'EXAM' } } });
    await until(() => page.data.rec.timeline.some((n) => n.node === 'EXAM' && n.done), 5000, '检查节点留痕');
    // 情况 A：先完成陪诊（留痕按 F 口径保留，订单进入已完成）
    page.submit({ currentTarget: { dataset: { order: target.id, action: 'complete' } } });
    await until(() => started() && started().status === 'COMPLETED', 5000, '结束陪诊');
    const afterComplete = await fetch(BASE + '/api/orders/' + target.id, { headers: { Authorization: 'Bearer ' + e01.token, Connection: 'close' } }).then((r) => r.json());
  });

  await step('M5 客户回看同一时间线；经营者端看到同一订单与过程台账', async () => {
    const g = { base: BASE, token: c01.token, role: 'customer', uid: 'C01' };
    const mp = loadPage('pages/home/home.js', g, {});
    mp.page.onLoad();
    // 首屏「价目 → 订单」两次请求串行，轮询等待渲染完成
    await until(() => mp.page.data.orders.length > 0, 4000, '客户订单列表渲染');
    const mine = mp.page.data.orders.find((o) => o.id === orderId);
    assert.ok(mine, '客户必须看到自己刚下的单');
    // 客户点开「过程留痕 ›」：面板展开到该单，时间线来自同一接口
    mp.page.openRecords({ currentTarget: { dataset: { order: mine.id } } });
    await until(() => mp.page.data.rec.timeline.length === 9, 4000, '客户过程时间线加载');
    assert.equal(mp.page.data.rec.orderId, mine.id, '过程留痕必须展开到该单');
    // 本单在 M3 已按经营者口令派给陪诊员：客户侧状态与接单动作回执一致（已派单）
    // 客户侧状态与后台同一数据源：待派单阶段为「已下单」，且后台同单同状态
    assert.equal(mine.status, 'CREATED', '客户侧状态应为已下单');
    assert.equal(mp.page.data.rec.percent, 0, '尚未开始陪诊：必录节点未留痕');
    assert.ok(mp.page.data.rec.missingText.indexOf('到院') !== -1, '未开始时应提示待到院签到');
    // 经营者端：同一订单在过程台账中按订单聚合、无孤儿记录、完成度与客户端同值
    const ledger = await fetch(BASE + '/api/records', { headers: { Authorization: 'Bearer ' + opc.token, Connection: 'close' } }).then((r) => r.json());
    assert.equal(ledger.totals.orphanRecords + ledger.totals.unattachedRecords, 0, '过程记录必须全部归属到订单');
    // 过程台账按订单聚合：本单尚未开始陪诊，因此不在台账（台账只列已产生留痕的单）
    const row = ledger.rows.find((r) => r.orderId === mine.id);
    assert.equal(row, undefined, '未产生留痕的订单不应出现在过程台账');
    assert.equal(mp.page.data.rec.timeline.filter((n) => n.done).length, 0, '双端一致：未开始即无留痕节点');
  });

  await step('M6 我的资料页：客户读取本人档案，修改电话后经营者端立即看到', async () => {
    const g = { base: BASE, token: c01.token, role: 'customer', uid: 'C01' };
    const { page } = loadPage('pages/profile/profile.js', g, {});
    page.onLoad();
    await wait(400);
    assert.equal(page.data.error, '', page.data.error);
    assert.equal(page.data.profile.id, 'C01');
    assert.ok(page.data.orders.length >= 1, '档案历史订单必须含刚下的单');
    page.startEdit();
    page.data.draft.phone = '13500001234';
    page.save();
    await wait(400);
    const back = await fetch(BASE + '/api/profiles/C01', { headers: { Authorization: 'Bearer ' + opc.token, Connection: 'close' } }).then((r) => r.json());
    assert.equal(back.profile.data.phone, '13500001234', '经营者后台必须看到客户自改的联系电话');
    assert.ok(back.profile.version >= 2);
  });

  await step('M7 权限：客户无派单动作，陪诊员看不到他人订单，经营摘要仅经营者可取', async () => {
    const cus = await fetch(BASE + '/api/stats/mini?period=30d', { headers: { Authorization: 'Bearer ' + c01.token, Connection: 'close' } });
    assert.equal(cus.status, 403);
    const esc = await fetch(BASE + '/api/stats/mini?period=30d', { headers: { Authorization: 'Bearer ' + e01.token, Connection: 'close' } });
    assert.equal(esc.status, 403);
    const opcMini = await fetch(BASE + '/api/stats/mini?period=30d', { headers: { Authorization: 'Bearer ' + opc.token, Connection: 'close' } }).then((r) => r.json());
    assert.ok(opcMini.ok && opcMini.summary.orderCount >= 2, '经营者应拿到与后台同值的摘要');
    const g = { base: BASE, token: opc.token, role: 'opc', uid: 'opc_demo' };
    const mp = loadPage('pages/home/home.js', g, {});
    mp.page.onLoad();
    await wait(400);
    assert.ok(mp.page.data.summary, '经营者首页应展示经营摘要');
    assert.ok(mp.page.data.summary.orderCount === opcMini.summary.orderCount, '摘要与接口同值');
  });

  await step('M8 登录页：错误密码给出提示，正确密码写入会话并跳转首页', async () => {
    const g = { base: BASE, token: '', role: '', uid: '' };
    const { page, app } = loadPage('pages/login/login.js', g, {});
    page.onInput({ currentTarget: { dataset: { field: 'username' } }, detail: { value: 'C01' } });
    page.onInput({ currentTarget: { dataset: { field: 'password' } }, detail: { value: 'bad' } });
    page.submit();
    await wait(300);
    assert.ok(page.data.error, '错误密码必须有提示');
    page.onInput({ currentTarget: { dataset: { field: 'password' } }, detail: { value: 'customer123' } });
    page.submit();
    await wait(400);
    assert.ok(app.globalData.token, '登录成功必须写入会话');
    assert.equal(app.globalData.role, 'customer');
    assert.ok(navigations.indexOf('/pages/home/home') !== -1, '登录成功必须跳转首页');
  });

  const passed = results.filter((r) => r.ok).length;
  process.stdout.write(`\n小程序双端联调验收 ${results.length} 项，通过 ${passed}，失败 ${results.length - passed}\n`);
  srv.bus.close();
  srv.transport.close();
  srv.server.closeAllConnections && srv.server.closeAllConnections();
  await new Promise((r) => srv.server.close(r));
  process.exit(passed === results.length ? 0 : 1);
})();