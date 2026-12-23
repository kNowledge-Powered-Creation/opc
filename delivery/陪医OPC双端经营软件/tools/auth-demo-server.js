'use strict';
/**
 * 账号服务（内存账号库 + HTTP 接口），验证「微信登录态 → 身份对象 → 按钮集合 → 状态变更门禁」闭环。
 * 启动：RBAC_SECRET=demo node tools/auth-demo-server.js
 * 接口（前缀 /api，鉴权头 Authorization: Bearer <token>）：
 *   POST /auth/login            登录，返回令牌与身份对象（role/userId/permissions/buttons）
 *   GET  /auth/me               还原会话身份
 *   POST /orders/:id/transition 状态变更（动作编号），写库前经权限门禁
 *   GET  /orders                按角色裁剪返回，附带本角色可执行动作
 */
const http = require('http');
const crypto = require('crypto');
const url = require('url');
const core = require('../auth/rbac-core');
const srv = require('../auth/rbac-server');
const contract = require('../contract/status-contract');

function hash(password, salt) {
  return crypto.createHash('sha256').update(salt + ':' + password).digest('hex');
}

const SECRET = process.env.RBAC_SECRET || 'demo-secret-change-me';

const USERS = {
  opc_demo: { userId: 'opc_demo', role: 'opc', displayName: '经营者（惠姐）', salt: 's1', password: hash('opc123', 's1') },
  E01: { userId: 'E01', role: 'escort', displayName: '陪诊员 王丽', salt: 's2', password: hash('escort123', 's2') },
  E02: { userId: 'E02', role: 'escort', displayName: '陪诊员 陈晓', salt: 's3', password: hash('escort123', 's3') },
  C01: { userId: 'C01', role: 'customer', displayName: '张女士（子女）', salt: 's4', password: hash('customer123', 's4') },
};

const ORDERS = {
  'o-1001': { orderId: 'o-1001', status: contract.STATUS.CREATED, customerId: 'C01', escortId: null, service: '半天陪同（内科复诊）', contactPhone: '138****0000', amount: 260 },
  'o-1002': { orderId: 'o-1002', status: contract.STATUS.ASSIGNED, customerId: 'C01', escortId: 'E01', service: '全天陪同（骨科检查）', contactPhone: '138****0000', amount: 420 },
  'o-1003': { orderId: 'o-1003', status: contract.STATUS.ACCEPTED, customerId: 'C01', escortId: 'E02', service: '代取报告', contactPhone: '138****0000', amount: 70 },
};

function buttonsFor(identity) {
  const out = {};
  Object.keys(core.PERMISSIONS).forEach((a) => { out[a] = core.can(identity, a); });
  return out;
}

function projectOrder(identity, order) {
  const visible = ['order.viewAll', 'order.viewAssigned', 'order.view'].some((a) => core.can(identity, a));
  if (!visible) return null;
  if (identity.role === 'escort' && order.escortId && order.escortId !== identity.userId
    && !core.can(identity, 'order.viewAll')) {
    return null;
  }
  if (identity.role === 'customer' && order.customerId !== identity.userId) return null;
  const out = {
    orderId: order.orderId,
    status: order.status,
    statusLabel: contract.label(order.status),
    service: order.service,
  };
  Object.assign(out, core.projectFields(identity, order, {
    contactPhone: 'order.contactCustomer',
    amount: 'order.view',
  }));
  out.actions = contract.actionsFor(order.status, identity.role).map((a) => a.id);
  return out;
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { resolve({}); }
    });
  });
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function handler(req, res) {
  const u = url.parse(req.url, true);
  const path = u.pathname;
  if (req.method === 'POST' && path === '/api/auth/login') {
    const body = await readBody(req);
    const user = USERS[body.username];
    if (!user || hash(String(body.password || ''), user.salt) !== user.password) {
      return send(res, 401, { error: 'bad_credentials', message: '账号或密码错误' });
    }
    const token = srv.issueToken(SECRET, user, 3600);
    const payload = core.identityPayload(user);
    return send(res, 200, {
      token,
      user: payload,
      buttons: buttonsFor({ role: user.role, userId: user.userId, permissions: payload.permissions }),
    });
  }

  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const decoded = await srv.decodeToken(SECRET, token);
  if (!decoded.ok) return send(res, 401, { error: 'unauthorized', reason: decoded.reason });
  const identity = decoded.identity;

  if (req.method === 'GET' && path === '/api/auth/me') {
    const payload = core.identityPayload(identity);
    return send(res, 200, {
      user: payload,
      buttons: buttonsFor(identity),
      permissionGroups: Object.keys(core.PERMISSION_GROUPS).map((g) => ({
        group: g,
        label: core.PERMISSION_GROUPS[g],
        actions: payload.permissions.filter((a) => core.PERMISSIONS[a].group === g)
          .map((a) => ({ action: a, label: core.PERMISSIONS[a].label, risk: !!core.PERMISSIONS[a].risk })),
      })),
    });
  }

  if (req.method === 'GET' && path === '/api/orders') {
    if (!['order.viewAll', 'order.viewAssigned', 'order.view'].some((a) => core.can(identity, a))) {
      return send(res, 403, { error: 'forbidden', message: '当前角色无权查看订单' });
    }
    const list = Object.keys(ORDERS).map((k) => projectOrder(identity, ORDERS[k])).filter(Boolean);
    return send(res, 200, { role: identity.role, orders: list });
  }

  const m = /^\/api\/orders\/([^/]+)\/transition$/.exec(path);
  if (req.method === 'POST' && m) {
    const order = ORDERS[m[1]];
    if (!order) return send(res, 404, { error: 'not_found', message: '订单不存在' });
    const body = await readBody(req);
    const gate = srv.guardTransition(identity, order, body.action);
    if (!gate.ok) {
      const code = ['not_assignee', 'not_owner_of_record', 'identity_missing_permissions', 'role_not_granted', 'not_granted']
        .includes(gate.reason) ? 403 : 409;
      return send(res, code, { error: 'denied', reason: gate.reason, message: gate.message });
    }
    const from = order.status;
    order.status = gate.to;
    if (gate.action === 'reject') order.escortId = null;
    return send(res, 200, {
      orderId: order.orderId,
      action: gate.action,
      from,
      to: order.status,
      statusLabel: contract.label(order.status),
      operator: { userId: identity.userId, role: identity.role },
    });
  }

  return send(res, 404, { error: 'not_found' });
}

function start(port) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      handler(req, res).catch((e) => send(res, 500, { error: 'server_error', message: String(e && e.message) }));
    });
    server.listen(port || 0, '127.0.0.1', () => resolve(server));
  });
}

module.exports = { start, ORDERS, USERS, SECRET, buttonsFor };

if (require.main === module) {
  const port = Number(process.env.PORT || 7801);
  start(port).then(() => {
    process.stdout.write('账号服务已启动 http://127.0.0.1:' + port + '\n');
  });
}
