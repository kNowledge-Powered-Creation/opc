'use strict';
/**
 * 组装级冒烟：真实起 HTTP 服务，验证「登录 → 身份对象 → 按钮集合 → 状态变更门禁」全链路。
 * 运行：node tools/smoke-auth.js
 */
const assert = require('node:assert/strict');
const { start, SECRET } = require('./auth-demo-server');

async function call(base, method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

(async () => {
  const server = await start(0);
  const base = 'http://127.0.0.1:' + server.address().port;
  const out = [];

  // 1. 经营者登录：身份对象三要素齐备
  const lo = await call(base, 'POST', '/api/auth/login', { username: 'opc_demo', password: 'opc123' });
  assert.equal(lo.status, 200);
  assert.deepEqual(Object.keys(lo.data.user).sort(), ['displayName', 'permissions', 'role', 'roleLabel', 'userId'].sort());
  assert.ok(lo.data.user.permissions.includes('settlement.recordReceipt'));
  assert.equal(lo.data.buttons['settlement.recordReceipt'], true);
  out.push({ step: 'opc_login', role: lo.data.user.role, permCount: lo.data.user.permissions.length });

  // 2. 错误密码被拒
  const bad = await call(base, 'POST', '/api/auth/login', { username: 'opc_demo', password: 'x' });
  assert.equal(bad.status, 401);
  out.push({ step: 'bad_password', status: bad.status });

  // 3. 无令牌访问被拒
  const anon = await call(base, 'GET', '/api/orders');
  assert.equal(anon.status, 401);
  out.push({ step: 'anonymous_orders', status: anon.status });

  // 4. 陪诊员登录：只看到派给自己的单，金额不可见
  const lc = await call(base, 'POST', '/api/auth/login', { username: 'E01', password: 'escort123' });
  const tc = lc.data.token;
  assert.equal(lc.data.user.role, 'escort');
  assert.equal(lc.data.buttons['order.assign'], false);
  const ordersC = await call(base, 'GET', '/api/orders', null, tc);
  assert.equal(ordersC.status, 200);
  const mine = ordersC.data.orders.find((o) => o.orderId === 'o-1002');
  assert.ok(mine, '陪诊员应看到派给自己的 o-1002');
  assert.equal(mine.contactPhone, '138****0000');
  assert.equal(mine.amount, undefined, '陪诊员不应看到订单金额');
  assert.ok(mine.actions.includes('accept'));
  assert.ok(!mine.actions.includes('dispatch'));
  out.push({ step: 'escort_orders', visible: ordersC.data.orders.map((o) => o.orderId), actions: mine.actions });

  // 5. 陪诊员越权派单 → 403
  const denied = await call(base, 'POST', '/api/orders/o-1001/transition', { action: 'dispatch' }, tc);
  assert.equal(denied.status, 403);
  assert.equal(denied.data.reason, 'role_not_granted');
  out.push({ step: 'escort_dispatch_denied', status: denied.status, message: denied.data.message });

  // 6. 陪诊员操作他人订单 → 403 not_assignee
  const notMine = await call(base, 'POST', '/api/orders/o-1003/transition', { action: 'start' }, tc);
  assert.equal(notMine.status, 403);
  assert.equal(notMine.data.reason, 'not_assignee');
  out.push({ step: 'escort_other_order_denied', reason: notMine.data.reason });

  // 7. 陪诊员正常接单 → ACCEPTED
  const accept = await call(base, 'POST', '/api/orders/o-1002/transition', { action: 'accept' }, tc);
  assert.equal(accept.status, 200);
  assert.equal(accept.data.to, 'ACCEPTED');
  out.push({ step: 'escort_accept', from: accept.data.from, to: accept.data.to });

  // 8. 经营者派单 → 200；随后非法跳转 → 409
  const to = lo.data.token;
  const assign = await call(base, 'POST', '/api/orders/o-1001/transition', { action: 'dispatch' }, to);
  assert.equal(assign.status, 200);
  const jump = await call(base, 'POST', '/api/orders/o-1001/transition', { action: 'settle' }, to);
  assert.equal(jump.status, 409);
  assert.equal(jump.data.reason, 'invalid_status');
  out.push({ step: 'opc_dispatch_and_illegal_jump', assign: assign.status, illegal: jump.status, message: jump.data.message });

  // 9. 客户：只能看到自己的单，无派单/接单动作
  const lk = await call(base, 'POST', '/api/auth/login', { username: 'C01', password: 'customer123' });
  const tk = lk.data.token;
  const ordersK = await call(base, 'GET', '/api/orders', null, tk);
  assert.equal(ordersK.status, 200);
  assert.ok(ordersK.data.orders.every((o) => !o.actions.includes('accept')));
  assert.ok(ordersK.data.orders.every((o) => !o.actions.includes('dispatch')));
  assert.ok(ordersK.data.orders.every((o) => o.amount !== undefined && o.contactPhone === undefined));
  out.push({ step: 'customer_view', orders: ordersK.data.orders.map((o) => ({ id: o.orderId, actions: o.actions })) });

  // 10. 篡改令牌 → 401
  const tampered = tc.slice(0, -3) + (tc.slice(-3) === 'AAA' ? 'BBB' : 'AAA');
  const tam = await call(base, 'GET', '/api/auth/me', null, tampered);
  assert.equal(tam.status, 401);
  out.push({ step: 'tampered_token', status: tam.status, reason: tam.data.reason });

  // 11. /auth/me 返回按权限分组的动作清单
  const me = await call(base, 'GET', '/api/auth/me', null, to);
  assert.equal(me.status, 200);
  const groups = me.data.permissionGroups.map((g) => g.group);
  assert.deepEqual(groups, ['dashboard', 'lead', 'customer', 'order', 'visit', 'settlement', 'stats', 'system']);
  out.push({ step: 'me_groups', groups: groups.length, actionCount: me.data.user.permissions.length });

  server.close();
  process.stdout.write(JSON.stringify({ ok: true, secretLen: SECRET.length, steps: out }, null, 2) + '\n');
})().catch((e) => {
  process.stderr.write(JSON.stringify({ ok: false, error: String(e && e.message), stack: e && e.stack }) + '\n');
  process.exit(1);
});
