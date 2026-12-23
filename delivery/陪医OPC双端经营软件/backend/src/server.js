'use strict';
/**
 * HTTP API（Web 管理后台与小程序共用同一份接口）：
 *   GET  /api/health                     探活 + 连接数
 *   GET  /api/me                         当前身份（role / userId / permissions / 可见动作）
 *   GET  /api/meta                       服务品项价目、状态标签、陪诊员名册（双端同源）
 *   GET  /api/orders                     订单列表（按角色过滤，含动作菜单与时间线）
 *   GET  /api/orders/:id                 订单详情
 *   POST /api/actions                    动作入口（建单 / 派单 / 接单 / 退回 / 开始 / 结束 / 登记收款 / 取消）
 *   GET  /api/events?cursor=boot:seq     断连补齐
 *   GET  /events                         SSE 推送通道；Upgrade: websocket 走 WebSocket（小程序端）
 *
 * 鉴权：Authorization: Bearer <会话令牌>（由 auth/rbac-server.js 签发与解析）。
 * 上线接入微信登录时只替换 resolveActor 的令牌来源，其余不变。
 */
const D = require('./domains');
const { handleAction, publicOrder } = require('./actions');
const { decodeToken } = require('../../auth/rbac-server');
const core = require('../../auth/rbac-core');
const settlementRoutes = require('./routes-settlement-http');
const visits = require('./visit-records');
const VR = require('../../contract/visit-record');
const appRoutes = require('./routes-app');
const { handleLifecycleRoutes } = require('./routes-lifecycle');
const { handleAuditRoutes } = require('./routes-audit-http');
const contractRoutes = require('./routes-contract');
const { handleExecRoutes } = require('./routes-exec');

function makeResolveActor(secret) {
  return async function resolveActor(req) {
    const raw = req.headers.authorization || req.headers['x-actor'] || '';
    const token = String(raw).replace(/^Bearer\s+/i, '').trim();
    if (!token) return null;
    const decoded = await decodeToken(secret, token);
    if (!decoded.ok) return null;
    const id = decoded.identity;
    return {
      role: id.role,
      side: id.role,
      userId: id.userId,
      escortId: id.role === 'escort' ? id.userId : null,
      displayName: id.displayName,
      permissions: id.permissions,
    };
  };
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-Actor,Last-Event-ID',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  });
  res.end(body);
}

function readJSON(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new D.DomainError('PAYLOAD_TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new D.DomainError('BAD_JSON', '请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

/** 结算收费与账目对平相关错误码 */
function settlementStatusCode(code) {
  return {
    BAD_PERIOD: 400, BAD_AMOUNT: 400, BAD_RECEIPT: 400, MISSING_FIELD: 400,
    FORBIDDEN: 403,
    NOT_FOUND: 404,
    READJUST_CLOSED: 409, RECEIPT_REVERSED: 409,
    STORAGE_UNAVAILABLE: 503,
  }[code] || 400;
}

function statusCodeFor(code) {
  return {
    BAD_REQUEST: 400, BAD_JSON: 400, BAD_ACTION: 400, MISSING_FIELD: 400, BAD_ITEM: 400, BAD_AMOUNT: 400,
    NOT_FOUND: 404, FORBIDDEN: 403, STATE_CONFLICT: 409, CONFLICT: 409, SCHEDULE_CONFLICT: 409,
    PAYLOAD_TOO_LARGE: 413, STORAGE_UNAVAILABLE: 503,
  }[code] || 400;
}

function makeHandler({ repos, bus, transport, publisher, secret, staticDir, health, executor }) {
  const resolveActor = makeResolveActor(secret);

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (req.method === 'OPTIONS') return send(res, 204, {});

    // 支付回调与登录接口无需令牌；其余业务接口（获客 / 档案 / 总览 / 统计）需登录后再进入
    // 客户扫码/口令自助登记：客户还没账号也不会登录，这两个入口必须免令牌
    if (p === '/api/outreach/signup') {
      if (await appRoutes.handleAppRoutes({ req, res, method: req.method, actor: null, url, repos, bus, publisher, send, readJSON, secret })) return undefined;
      return send(res, 404, { ok: false, error: '接口不存在' });
    }
    if (p === '/api/pay/wxpay/notify') {
      const done = await appRoutes.handleAppRoutes({ req, res, method: req.method, actor: null, url, repos, bus, publisher, send, readJSON, secret });
      if (done) return undefined;
      return send(res, 404, { ok: false, error: '接口不存在' });
    }
    if (p.indexOf('/api/auth/') === 0) {
      const done = await appRoutes.handleAppRoutes({ req, res, method: req.method, actor: null, url, repos, bus, publisher, send, readJSON, secret });
      if (done) return undefined;
      return send(res, 404, { ok: false, error: '接口不存在' });
    }

    const actor = await resolveActor(req);

    if (p === '/api/health') {
      return send(res, 200, {
        ok: true,
        uptime: process.uptime(),
        orders: repos.orders.list().length,
        records: repos.records.stats(),
        transport: transport.stats(),
        // 故障可见性：启动自检结论、待补投通知、存储写入失败次数
        recovery: typeof health === 'function' ? health() : null,
      });
    }

    if (p === '/events') {
      if (!actor) return send(res, 401, { ok: false, error: '未登录' });
      if (String(req.headers.upgrade || '').toLowerCase() === 'websocket') return; // 由 upgrade 事件接管
      transport.attachSSE(req, res, actor, url.searchParams.get('cursor'));
      return;
    }

    if (p.startsWith('/api/') && !actor) return send(res, 401, { ok: false, error: '未登录或凭证失效' });

    if (p === '/api/me') {
      const payload = core.identityPayload(actor);
      // 身份 → 入口侧与数据可见范围：与登录回执同一份判定（双端同源）
      const entry = require('../../auth/entry');
      const side = entry.sideOf(actor.role);
      return send(res, 200, {
        ok: true,
        actor: payload,
        roleLabel: core.ROLE_LABELS[actor.role] || '',
        entry: { side, sideLabel: entry.SIDE_LABEL[side] || '' },
        scope: entry.scopeOf(actor.role),
      });
    }

    if (p === '/api/meta') {
      return send(res, 200, {
        ok: true,
        items: D.SERVICE_ITEMS,
        transport: D.TRANSPORT_FEE,
        extraHour: D.EXTRA_HOUR_PRICE,
        statuses: D.STATUS_LABEL,
        escorts: repos.escorts.list(),
        recordNodes: VR.NODE_ORDER.map((n) => ({ nodeType: n, label: VR.label(n), required: VR.VISIT_NODES[n].required, hint: VR.VISIT_NODES[n].hint, needs: VR.VISIT_NODES[n].needs.slice() })),
        recordStatusLabels: VR.RECORD_STATUS_LABEL,
      });
    }

    if (p === '/api/events' && req.method === 'GET') {
      const r = bus.replayAfter(url.searchParams.get('cursor'));
      const orders = repos.orders.list((o) => D.canSee(o, actor)).map((o) => publicOrder(o, actor, repos.ledger));
      return send(res, 200, { ok: true, ...r, orders });
    }

    // 执行指令：根进程派生子进程真实执行，结果按帧回传
    if (p.indexOf('/api/exec') === 0) {
      const execDone = await handleExecRoutes({ req, res, method: req.method, actor, url, executor, send, readJSON });
      if (execDone) return undefined;
    }

    // 订单生命周期：状态变化流水、停滞台账、单笔轨迹（只读，按订单可见范围过滤）
    const lifeDone = await handleLifecycleRoutes({ req, res, method: req.method, actor, url, repos, send, readJSON, transport });
    if (lifeDone) return undefined;

    // 账目审计与对平：六本账勾稽、试算平衡、经营成果、审计清单导出
    // （适配层自己写响应、返回值不作为是否已处理的信号，这里无条件收口，避免重复写响应）
    if (p.indexOf('/api/audit') === 0) {
      await handleAuditRoutes({ req, res, method: req.method, actor, url: p, search: url.searchParams, repos, send, readJSON });
      return undefined;
    }

    // 双端功能与权限规则契约：一次取全量基线（功能范围 / 角色职责 / 权限点 / 价目分账 / 动作矩阵）
    if (p === '/api/contract' || p === '/api/contract/verify' || p === '/api/contract/publish') {
      const done = contractRoutes.handleContractRoutes({ res, method: req.method, actor, pathname: p, repos, send });
      if (done) return undefined;
    }

    if (p === '/api/orders' && req.method === 'GET') {
      const q = url.searchParams.get('status');
      const rows = repos.orders
        .list((o) => D.canSee(o, actor) && (!q || o.status === q))
        .sort((a, b) => String(a.appointmentAt).localeCompare(String(b.appointmentAt)))
        .map((o) => publicOrder(o, actor, repos.ledger));
      return send(res, 200, { ok: true, orders: rows });
    }

    // 获客 / 客户档案 / 经营总览 / 数据统计：同一文件实现，同一套权限矩阵
    if (p.indexOf('/api/leads') === 0 || p.indexOf('/api/channels') === 0 || p.indexOf('/api/promotions') === 0
      || p.indexOf('/api/outreach') === 0
      || p.indexOf('/api/profiles') === 0 || p === '/api/overview'
      || p === '/api/stats' || p === '/api/stats/detail' || p === '/api/stats/export.csv' || p === '/api/stats/mini') {
      const done = await appRoutes.handleAppRoutes({ req, res, method: req.method, actor, url, repos, bus, publisher, send, readJSON, secret });
      if (done) return undefined;
    }

    const m = p.match(/^\/api\/orders\/([A-Za-z0-9-]+)$/);
    if (m && req.method === 'GET') {
      const o = repos.orders.get(m[1]);
      if (!o) return send(res, 404, { ok: false, error: '订单不存在' });
      if (!D.canSee(o, actor)) return send(res, 403, { ok: false, error: '无权查看该订单' });
      return send(res, 200, { ok: true, order: publicOrder(o, actor, repos.ledger) });
    }

    if (p.startsWith('/api/settlement')) {
      const handled = await settlementRoutes({
        req, res, method: req.method, actor, url: p, search: url.searchParams, repos, bus, publisher, send, readJSON, settlementStatusCode,
      });
      if (handled !== false) return undefined;
    }

    // ---- 陪诊过程记录（留痕） ----
    if (p === '/api/records' && req.method === 'GET') {
      const status = url.searchParams.get('status');
      const escortId = url.searchParams.get('escortId');
      const canSee = (o) => D.canSee(o, actor);
      const data = visits.ledger(repos, { status, escortId }, canSee);
      const summarize = visits.summary(repos, canSee);
      return send(res, 200, { ok: true, ...data, aggregate: summarize });
    }

    if (p === '/api/records/summary' && req.method === 'GET') {
      return send(res, 200, { ok: true, ...visits.summary(repos, (o) => D.canSee(o, actor)) });
    }

    const om = p.match(/^\/api\/orders\/([A-Za-z0-9-]+)\/records$/);
    if (om && req.method === 'GET') {
      const ord = repos.orders.get(om[1]);
      if (!ord) return send(res, 404, { ok: false, error: '订单不存在' });
      if (!D.canSee(ord, actor)) return send(res, 403, { ok: false, error: '无权查看该订单的过程记录' });
      return send(res, 200, { ok: true, ...visits.orderRecords(repos, ord) });
    }

    if (p === '/api/records' && req.method === 'POST') {
      let body;
      try { body = await readJSON(req); }
      catch (e) { return send(res, e.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { ok: false, code: e.code, error: e.message }); }
      try {
        const result = visits.recordVisit({ repos, bus, publisher }, actor, body);
        return send(res, 201, { ok: true, ...result });
      } catch (e) {
        if (e instanceof D.DomainError) {
          return send(res, statusCodeFor(e.code), {
            ok: false,
            code: e.code,
            error: e.message,
            reason: e.extra && e.extra.reason,
            notice: { tone: 'error', text: `${e.message}（未产生数据变更）`, persistedAt: null, ticket: null },
          });
        }
        throw e;
      }
    }

    if (p === '/api/actions' && req.method === 'POST') {
      let body;
      try { body = await readJSON(req); }
      catch (e) { return send(res, e.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { ok: false, code: e.code, error: e.message }); }
      try {
        const result = handleAction({ repos, bus, publisher }, actor, body);
        const created = !body.orderId;
        return send(res, created ? 201 : 200, { ok: true, ...result });
      } catch (e) {
        if (e instanceof D.DomainError) {
          const o = body.orderId ? repos.orders.get(body.orderId) : null;
          return send(res, statusCodeFor(e.code), {
            ok: false,
            code: e.code,
            error: e.message,
            notice: D.persistenceNotice('rejected', {
              reason: e.message,
              status: o ? o.status : (contractStatusInitial()),
            }),
            order: o ? publicOrder(o, actor, repos.ledger) : null,
          });
        }
        throw e;
      }
    }

    return send(res, 404, { ok: false, error: '接口不存在' });
  };
}

function contractStatusInitial() {
  return require('../../contract/status-contract').INITIAL_STATUS;
}

module.exports = { makeHandler, makeResolveActor, readJSON, statusCodeFor };
