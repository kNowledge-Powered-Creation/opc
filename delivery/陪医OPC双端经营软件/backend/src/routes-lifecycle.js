'use strict';
/**
 * 订单生命周期接口：把「订单从创建到完成的状态变化」变成可查询、可核对、可导出的业务事实。
 *
 *   GET  /api/orders/lifecycle                 生命周期台账（按角色可见范围，含阶段分布、停滞清单、耗时）
 *   GET  /api/orders/:id/lifecycle             单笔订单：状态段、里程碑、下一步、停滞判定
 *   GET  /api/orders/events                    状态变化流水（按状态/动作/时间/关键词筛选，分页）
 *   GET  /api/orders/events.csv                同一流水的 CSV 导出（对账、存档）
 *   POST /api/orders/events/export             存量导出到数据目录 lifecycle-events.jsonl，并回读校验
 *
 * 权限：全部读接口只对能看见该订单的角色开放（经营者全量、陪诊员本人派单、客户本人订单），
 * 导出写文件事务只对经营者开放（订单批量导出权限）。判权口径与订单动作链路同一套矩阵。
 */
const fs = require('fs');
const path = require('path');
const D = require('./domains');
const core = require('../../auth/rbac-core');
const contract = require('../../contract/status-contract');
const life = require('./lifecycle');

function denied(res, reason) {
  return res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({
    ok: false, code: 'FORBIDDEN', error: core.deniedReasonText(reason), reason,
  }));
}

function badRequest(res, message) {
  return res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ ok: false, code: 'BAD_REQUEST', error: message }));
}

function ledgerOf(repos, order) {
  const rec = require('./settlement').reconcileOrder(order, repos.ledger.listReceipts((r) => r.orderId === order.id));
  return {
    receivable: rec.receivable,
    paid: rec.paid,
    diff: rec.diff,
    balanced: rec.balanced,
    state: rec.applicable === false ? 'NA' : (rec.balanced ? 'BALANCED' : 'DIFF'),
  };
}

/**
 * @param {{req:object,res:object,method:string,actor:object,url:URL,repos:object,send:Function,readJSON:Function,transport?:object}} ctx
 *   transport 为本进程的事件通道（仅用于探活与统计，不参与业务判定）。
 * @returns {Promise<boolean>} 是否已处理
 */
async function handleLifecycleRoutes(ctx) {
  const { res, method, actor, url, repos, send } = ctx;
  const p = url.pathname;
  if (p !== '/api/orders/lifecycle' && p !== '/api/orders/events' && p !== '/api/orders/events.csv'
    && p !== '/api/orders/events/export' && !/^\/api\/orders\/[A-Za-z0-9-]+\/lifecycle$/.test(p)) {
    return false;
  }
  if (method !== 'GET' && method !== 'POST') {
    send(res, 405, { ok: false, error: '不支持的请求方法' });
    return true;
  }
  // 读口径：台账与流水读权限独立于「看订单详情」；可见范围仍按订单归属过滤
  const viewAll = core.checkPermission(actor, 'order.viewAll').allowed;
  const viewOwn = core.checkPermission(actor, 'order.lifecycleView').allowed;
  if (!viewAll && !viewOwn) {
    denied(res, 'role_not_granted');
    return true;
  }
  const visible = repos.orders.list((o) => D.canSee(o, actor));

  if (p === '/api/orders/lifecycle' && method === 'GET') {
    const status = url.searchParams.get('status');
    const phase = url.searchParams.get('phase');
    const stalledOnly = url.searchParams.get('stalled') === '1';
    const kw = String(url.searchParams.get('keyword') || '').trim();
    let scope = visible;
    if (status) {
      if (!contract.isStatus(status)) return badRequest(res, `未知状态：${status}`), true;
      scope = scope.filter((o) => o.status === status);
    }
    if (phase) scope = scope.filter((o) => life.phaseOf(o.status) === phase.toUpperCase());
    const view = life.ledgerView(scope, { ledgerOf: (o) => ledgerOf(repos, o) });
    let rows = view.rows;
    if (stalledOnly) rows = rows.filter((r) => r.stalled);
    if (kw) rows = rows.filter((r) => `${r.orderNo} ${r.customerName || ''} ${r.escortName || ''}`.indexOf(kw) !== -1);
    rows.sort((a, b) => ((b.stalled ? 1 : 0) - (a.stalled ? 1 : 0)) || (b.sinceMs - a.sinceMs));
    send(res, 200, {
      ok: true,
      now: view.now,
      total: view.total,
      // 台账行以业务单号标识（订单号在经营上唯一）；单笔轨迹按单号查询
      byStatus: view.byStatusLabel,
      byPhase: view.byPhase,
      stalledCount: view.stalledCount,
      stalled: view.stalled,
      brokenCount: view.brokenCount,
      broken: view.broken,
      durations: view.durations,
      rows: rows.map((r) => ({ ...r, orderRef: r.orderNo, customer: r.customerName || null })),
      scope: viewAll ? 'ALL' : (actor.role === 'escort' ? 'ASSIGNED' : 'OWN'),
    });
    return true;
  }

  const one = p.match(/^\/api\/orders\/([A-Za-z0-9-]+)\/lifecycle$/);
  if (one && method === 'GET') {
    // 定位键：优先按内部号，其次按业务单号（小程序与后台都只持有单号）
    const order = repos.orders.get(one[1])
      || repos.orders.list((o) => o.orderNo === decodeURIComponent(one[1]))[0]
      || null;
    if (!order) { send(res, 404, { ok: false, error: '订单不存在' }); return true; }
    if (!D.canSee(order, actor)) { denied(res, 'not_owner_of_record'); return true; }
    const view = life.orderLifecycle(order, { ledger: ledgerOf(repos, order) });
    const chain = life.chainCheck(order);
    const audit = life.readAuditTail(path.join(repos.orders.dir, 'audit.jsonl'), 20000);
    // 只取状态流转类动作：过程留痕（visit.*）是旁路记录，不在订单状态链上
    const actions = audit.rows
      .filter((r) => r.orderId === order.id && (r.action === 'create' || contract.ACTIONS[r.action]))
      .map(life.eventFromAudit);
    // 快照时间线与动作日志两路互相核对：快照每一步版本都应在日志中找到记录
    // （同一次动作推进两个状态时，日志的 versions 记录了两段版本）
    const logged = new Set();
    for (const a of audit.rows) {
      if (!a.orderId || a.orderId !== order.id) continue;
      if (Array.isArray(a.versions)) a.versions.forEach((v) => logged.add(v));
      if (Number.isFinite(a.version)) logged.add(a.version);
    }
    const unlogged = (order.timeline || []).map((t) => t.version).filter((v) => !logged.has(v) && v > 1);
    send(res, 200, {
      ok: true,
      order: view,
      chainOk: chain.ok,
      chainProblems: chain.problems,
      actions: actions.sort((a, b) => a.version - b.version),
      actionsUnloggedVersions: unlogged,
      actionsInSync: unlogged.length === 0,
    });
    return true;
  }

  if (p === '/api/orders/events' && method === 'GET') {
    const all = [];
    for (const o of visible) all.push(...life.eventsOf(o));
    const q = {
      orderId: url.searchParams.get('orderId'),
      orderNo: url.searchParams.get('orderNo'),
      toStatus: url.searchParams.get('toStatus'),
      action: url.searchParams.get('action'),
      by: url.searchParams.get('by'),
      from: url.searchParams.get('from'),
      to: url.searchParams.get('to'),
      keyword: url.searchParams.get('keyword'),
      offset: url.searchParams.get('offset'),
      limit: url.searchParams.get('limit'),
    };
    const r = life.queryEvents(all, q);
    send(res, 200, { ok: true, ...r });
    return true;
  }

  if (p === '/api/orders/events.csv' && method === 'GET') {
    const all = [];
    for (const o of visible) all.push(...life.eventsOf(o));
    const q = {
      orderId: url.searchParams.get('orderId'),
      orderNo: url.searchParams.get('orderNo'),
      toStatus: url.searchParams.get('toStatus'),
      action: url.searchParams.get('action'),
      from: url.searchParams.get('from'),
      to: url.searchParams.get('to'),
      keyword: url.searchParams.get('keyword'),
      limit: 500,
      offset: 0,
    };
    const r = life.queryEvents(all, q);
    const csv = `\ufeff${life.eventsToCSV(r.rows.slice().reverse())}`;
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="order-lifecycle-${new Date().toISOString().slice(0, 10)}.csv"`,
      'Cache-Control': 'no-store',
    });
    res.end(csv);
    return true;
  }

  if (p === '/api/orders/events/export' && method === 'POST') {
    const perm = core.checkPermission(actor, 'order.export');
    if (!perm.allowed) { denied(res, perm.reason); return true; }
    const all = repos.orders.list();
    const dir = path.join(repos.orders.dir, 'exports');
    fs.mkdirSync(dir, { recursive: true });
    const out = life.exportEvents(all, dir);
    repos.audit.write({ actionId: null, action: 'order.events.export', orderId: 'EXPORT', rows: out.rows, actor });
    const rowsOk = out.rows >= all.reduce((n, o) => n + (o.timeline || []).length, 0);
    send(res, 200, {
      ok: true,
      exportedAt: new Date().toISOString(),
      file: path.relative(repos.orders.dir, out.file),
      rows: out.rows,
      orders: out.orders,
      ordersWithoutEvents: out.mismatched.filter((m) => m.orderId).map((m) => m.orderId),
      mismatched: out.mismatched,
      sumsOk: out.mismatched.length === 0 && rowsOk,
      firstEventAt: out.firstEventAt,
      lastEventAt: out.lastEventAt,
    });
    return true;
  }

  return false;
}

module.exports = { handleLifecycleRoutes, ledgerOf };