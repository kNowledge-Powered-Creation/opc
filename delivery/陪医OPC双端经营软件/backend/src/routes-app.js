'use strict';
/**
 * 登录 / 获客 / 客户档案 / 经营总览 / 数据统计 接口（Web 管理后台与小程序共用同一份实现与同一门禁）。
 *
 *   GET  /api/auth/accounts        演示账号清单（只给账号名与角色，不给密码；登录页提示用）
 *   POST /api/auth/login           账号密码 → 会话令牌 + 身份对象（role/userId/permissions）
 *   POST /api/auth/logout          客户端丢弃令牌即可（服务端令牌无状态，本接口仅回执）
 *   POST /api/leads                登记线索
 *   GET  /api/leads?state=&q=      线索列表（含可执行动作与渠道统计）
 *   POST /api/leads/:id/:action    contact | convert | discard
 *   GET  /api/channels             渠道数据（线索 / 转客户 / 下单 / 实收）
 *   GET  /api/profiles?state=&q=   档案列表
 *   GET  /api/profiles/overview    档案状态分布
 *   GET  /api/profiles/self        客户本人档案（小程序资料页）
 *   GET  /api/profiles/:id         档案详情（基本信息 + 历史订单 + 陪诊记录关联）
 *   POST /api/profiles             建档
 *   POST /api/profiles/:id/update  编辑（携带 version，冲突 409）
 *   POST /api/profiles/from-order  按订单补建档案
 *   GET  /api/overview             经营总览（21 项指标 + 漏斗 + 待办）
 *   GET  /api/stats                数据统计（同口径全量视图）
 *   GET  /api/stats/export.csv     统计导出
 *   GET  /api/stats/mini           小程序经营摘要
 */
const D = require('./domains');
const core = require('../../auth/rbac-core');
const { issueToken } = require('../../auth/rbac-server');
const pw = require('../../auth/passwords');
const P = require('./profiles');
const L = require('./leads');
const V = require('./stats-view');
const M = require('./metrics');
const contract = require('../../contract/status-contract');
const pay = require('./pay-callback');
const entry = require('../../auth/entry');

/** 获客上下文：渠道台账、推广活动、登记入口与线索共用同一组仓库引用 */
function outreachCtx(repos) {
  return {
    leads: repos.leads,
    orders: repos.orders,
    ledger: repos.ledger,
    profiles: repos.profiles,
    channels: repos.channels,
    promotions: repos.promotions,
    anchors: repos.anchors,
  };
}

/** 逐日与环节切片：取明细接口同一实现，只做形状适配（不在总览里另写一套求和） */
function detailCompat(repos, actor) {
  try {
    const V = require('./stats-view');
    const caps = V.statsCapabilities(actor);
    if (!caps.view) return {};
    const range = V.resolveRange(new URLSearchParams('period=30d'));
    const view = V.buildView(statsCtx(repos), range, caps);
    return {
      daily: view.daily,
      totals: view.totals,
      stages: view.stages,
      dimensions: view.dimensions,
      // 口径自检（逐日 / 环节 / 维度 / 平衡）：与统计页同一实现
      check: view.check,
      // 摘要口径（收入/应收/单量等）来自同一批订单与流水
      summary: view.summary ? {
        ...view.summary,
        receivableYuan: Number(((view.summary.receivable || 0) / 100).toFixed(2)),
        incomeYuan: Number(((view.summary.income || 0) / 100).toFixed(2)),
      } : null,
    };
  } catch (e) {
    return {};
  }
}

function statusOf(code) {
  return {
    BAD_REQUEST: 400, MISSING_FIELD: 400, BAD_FIELD: 400, BAD_JSON: 400,
    FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, STATE_CONFLICT: 409, PAYLOAD_TOO_LARGE: 413,
  }[code] || 400;
}

function identityOf(account) {
  const payload = core.identityPayload(account);
  return { role: account.role, userId: account.userId, displayName: account.displayName, permissions: payload.permissions };
}


/**
 * 待办四项：待派单 / 待结算收款 / 差额未对平 / 待跟进线索。
 * 口径与其他视图同源（订单状态直接取统一状态机，线索取未转化且未作废的线索）。
 */
function todoOf(repos, ov) {
  const orders = repos.orders.list();
  const pending = orders.filter((o) => o.status === contract.STATUS.CREATED).length;
  const awaitSettle = orders.filter((o) => o.status === contract.STATUS.COMPLETED).length;
  const unbalanced = ov.reconcile && ov.reconcile.unbalanced ? ov.reconcile.unbalanced.length : 0;
  const followup = repos.leads.list((l) => l.state === 'LEAD').length;
  return { pendingDispatch: pending, awaitSettle, unbalanced, followup };
}

/** 对平结论：应收 / 实收 / 在办未收 / 已收未结，四项必须能加得起来 */
function sumBalance(repos, ov, range) {
  const orders = repos.orders.list();
  const receipts = repos.ledger.listReceipts().filter((r) => r.reversed !== true);
  const paidByOrder = new Map();
  for (const r of receipts) paidByOrder.set(r.orderId, (paidByOrder.get(r.orderId) || 0) + Number(r.amount || 0));
  let receivable = 0;
  let income = 0;
  let outstanding = 0;
  let unpaidAfterPaid = 0;
  for (const o of orders) {
    if (o.status === contract.STATUS.CANCELLED) continue;
    const rec = o.charges ? Number(o.charges.subtotal) : 0;
    const paid = paidByOrder.get(o.id) || 0;
    if (o.status === contract.STATUS.SETTLED) { receivable += rec; income += paid; }
    else if (o.status === contract.STATUS.COMPLETED) { receivable += rec; outstanding += rec - paid; }
    else if (o.status === contract.STATUS.PAID) { receivable += rec; income += paid; unpaidAfterPaid += rec - paid; }
  }
  return {
    receivable, income, outstanding, unpaidAfterPaid,
    balanced: receivable - income - outstanding - unpaidAfterPaid === 0,
  };
}

/** 收款口径明细：按收款方式归集（与结算页同一批流水） */
function paymentLines(repos, range) {
  const from = range.from;
  const to = range.to;
  const receipts = repos.ledger.listReceipts((r) => {
    const t = Date.parse(r.paidAt || r.createdAt || 0);
    return r.reversed !== true && t >= from && t <= to;
  });
  const m = new Map();
  for (const r of receipts) {
    const k = r.payMethod || '未标注';
    if (!m.has(k)) m.set(k, { method: k, count: 0, amount: 0 });
    const row = m.get(k);
    row.count += 1;
    row.amount += Number(r.amount || 0);
  }
  return [...m.values()].map((r) => ({ ...r, amountYuan: (r.amount / 100).toFixed(2) }));
}

/** 口径自检：逐组对拍（指标之间、漏斗与状态分布之间），任一项不一致都要在页面上标出来 */
function checkView(ov) {
  const byFail = (a, b) => ({ label: a.label, ok: a.value === b.value, note: `${a.value}（${a.label}）对 ${b.value}（${b.label}）` });
  const statusTotal = ov.status.total;
  const funnelOrder = (ov.funnel.find((f) => f.key === 'order') || { value: 0 }).value;
  const rows = [
    byFail({ label: '漏斗下单', value: funnelOrder }, { label: '状态分布合计', value: statusTotal }),
    { label: '状态分布五档加总', ok: ov.status.consistent, note: `${ov.status.stages.reduce((s, x) => s + x.count, 0)} 对 ${statusTotal}` },
    { label: '对平明细闭合', ok: ov.reconcile.balanced !== false, note: ov.reconcile.totals ? `应收 ${ov.reconcile.totals.receivable} / 实收 ${ov.reconcile.totals.paid}` : '未产生应收' },
  ];
  return {
    allEqual: rows.every((r) => r.ok),
    rows,
    counts: { balancedOrders: 0, unbalancedOrders: ov.reconcile.unbalanced ? ov.reconcile.unbalanced.length : 0, visitTotal: statusTotal, visitDone: (ov.funnel.find((f) => f.key === 'done') || { value: 0 }).value },
  };
}

/** 档案上下文（三个视图共用同一份仓库引用） */
function profileCtx(repos) {
  return { profiles: repos.profiles, orders: repos.orders, records: repos.records, ledger: repos.ledger, repos };
}

function statsCtx(repos) {
  return {
    orders: repos.orders.list(),
    receipts: repos.ledger.listReceipts(),
    records: repos.records,
    escorts: repos.escorts.list(),
    leads: repos.leads.list(),
    profiles: repos.profiles.list(),
  };
}

/**
 * 处理路由。返回 true 表示已处理并已写回响应。
 * @param {object} ctx {req, res, method, actor, url(URL), repos, bus, send, readJSON, secret}
 */
async function handleAppRoutes(ctx) {
  const { req, method, repos, bus, readJSON, secret } = ctx;
  // send(code, obj)：由服务端注入的 JSON 响应器（统一响应头与 CORS）
  const send = (code, obj) => { ctx.send(ctx.res, code, obj); };
  const url = ctx.url;
  const p = url.pathname;

  // ---- 登录（无需令牌） ----
  if (p === '/api/auth/accounts' && method === 'GET') {
    send(200, {
      ok: true,
      accounts: repos.accounts.map((a) => ({ userId: a.userId, role: a.role, displayName: a.displayName, hint: a.hint })),
    });
    return true;
  }

  if (p === '/api/auth/login' && method === 'POST') {
    const body = await readJSON(req);
    const v = pw.verify(repos.accounts, body.username, body.password);
    if (!v.ok) {
      send(401, { ok: false, code: 'BAD_CREDENTIALS', error: v.reason });
      return true;
    }
    const acc = v.account;
    // 入口判定：账号能登录不等于能进任何一侧；落点与可见范围按账号登记的角色定，客户端改不了
    const ent = entry.resolveEntry(acc, body.role);
    if (!ent.ok) {
      send(403, {
        ok: false,
        code: 'ROLE_REJECTED',
        error: ent.reason === 'role_not_bound_to_account'
          ? '该账号未绑定所选身份，请按默认身份登录'
          : '该账号身份配置异常，请联系经营者核对角色',
      });
      return true;
    }
    const token = issueToken(secret, { userId: acc.userId, role: ent.role, displayName: acc.displayName }, 12 * 3600);
    const payload = core.identityPayload({ role: ent.role, userId: acc.userId, displayName: acc.displayName, permissions: core.permissionsOf(ent.role) });
    repos.audit.write({ actionId: null, action: 'auth.login', orderId: acc.userId, actor: { role: ent.role, userId: acc.userId } });
    send(200, {
      ok: true,
      token,
      user: payload,
      expiresIn: 12 * 3600,
      // 双端按钮集合：由角色矩阵与状态机派生，前端只做显隐，服务端另有门禁
      buttons: Object.fromEntries(Object.keys(core.PERMISSIONS).map((k) => [k, core.can({ role: ent.role, userId: acc.userId, permissions: payload.permissions }, k)])),
      // 落点与可见范围：小程序首屏据此路由，后台据此裁剪导航，服务端各接口按同一角色过滤
      entry: { side: ent.side, sideLabel: ent.sideLabel, alternatives: ent.alternatives, alternativesLabel: ent.alternatives.map((r) => core.ROLE_LABELS[r]) },
      scope: ent.scope,
    });
    return true;
  }

  if (p === '/api/auth/logout' && method === 'POST') {
    send(200, { ok: true, message: '已退出（客户端丢弃令牌即可，服务端令牌到期自动失效）' });
    return true;
  }

  // ---- 微信支付回调（第三方发起的服务端通知，凭签名识别，不携带业务会话） ----
  if (p === '/api/pay/wxpay/notify' && method === 'POST') {
    const raw = await readRaw(req);
    const r = pay.handleCallback({ repos, bus }, req.headers || {}, raw);
    ctx.res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    ctx.res.end(JSON.stringify(r.body));
    return true;
  }

  // ---- 以下均需登录 ----
  if (p.indexOf('/api/auth/') === 0) {
    send(404, { ok: false, error: '接口不存在' });
    return true;
  }

  const actor = ctx.actor;

  try {
    // ---- 获客：线索 ----
    if (p === '/api/leads' && method === 'GET') {
      const perm = core.checkPermission(actor, 'lead.view');
      if (!perm.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(perm.reason), { reason: perm.reason });
      const wantState = url.searchParams.get('state') || 'ALL';
      const q = String(url.searchParams.get('q') || '').trim();
      const rows = repos.leads.list()
        .filter((l) => wantState === 'ALL' || l.state === wantState)
        .filter((l) => !q || [l.name, l.phone, l.channel, l.intent].join(' ').indexOf(q) !== -1)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .map((l) => {
          const v = L.view(l);
          return { ...v, actions: L.actionsFor(l, actor) };
        });
      const stats = L.channelStats({ leads: repos.leads, orders: repos.orders, ledger: repos.ledger }, null);
      const counts = { ALL: 0, LEAD: 0, CONTACTED: 0, CONVERTED: 0, DISCARDED: 0 };
      for (const l of repos.leads.list()) {
        counts.ALL += 1;
        counts[l.state] = (counts[l.state] || 0) + 1;
      }
      send(200, { ok: true, rows, counts, channels: stats.channels, totals: stats.totals });
      return true;
    }

    if (p === '/api/leads' && method === 'POST') {
      const body = await readJSON(req);
      // 登记线索：渠道取值域取渠道台账（系统五类 + 经营者自建），出处（谁登记、哪场活动）随线索落库
      const r = L.createLead({ leads: repos.leads, channels: repos.channels }, actor, body);
      repos.audit.write({ actionId: body.actionId || null, action: 'lead.create', orderId: r.lead.id, actor });
      send(201, { ok: true, ...r, row: { ...r.lead, actions: L.actionsFor(repos.leads.get(r.lead.id), actor) } });
      return true;
    }

    const lm = p.match(/^\/api\/leads\/([A-Za-z0-9-]+)\/(contact|convert|discard)$/);
    if (lm && method === 'POST') {
      const body = await readJSON(req);
      const r = L.actLead({ leads: repos.leads, profiles: repos.profiles, orders: repos.orders, ledger: repos.ledger, channels: repos.channels }, actor, lm[1], lm[2], body);
      repos.audit.write({ actionId: body.actionId || null, action: `lead.${lm[2]}`, orderId: r.lead.id, actor });
      send(200, { ok: true, ...r, row: { ...r.lead, actions: L.actionsFor(repos.leads.get(lm[1]), actor) } });
      return true;
    }

    if (p === '/api/channels' && method === 'GET') {
      const perm = core.checkPermission(actor, 'channel.view');
      if (!perm.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(perm.reason), { reason: perm.reason });
      const range = V.resolveRange(url.searchParams);
      if (!range.ok) throw new D.DomainError('BAD_REQUEST', range.reason);
      // 渠道清单（含启用状态与推广投入）与渠道统计同一次返回：经营者一次看全「渠道从哪来、带来多少单、挣了多少」
      const C = require('./channels');
      const promos = repos.promotions.list().filter((x) => x.state !== C.PROMO_STATE.CLOSED);
      const catalog = repos.channels.list().map((c) => ({
        name: c.name,
        state: c.state,
        builtin: !!c.builtin,
        costCents: promos.filter((x) => x.channel === c.name).reduce((sum, x) => sum + (x.costCents || 0), 0),
        promotions: promos.filter((x) => x.channel === c.name).length,
        anchors: repos.anchors.list((a) => a.channel === c.name && a.state === C.ANCHOR_STATUS.ON).length,
      }));
      send(200, {
        ok: true,
        range: { from: range.from, to: range.to },
        ...L.channelStats({ leads: repos.leads, orders: repos.orders, ledger: repos.ledger }, range),
        catalog,
        canManage: core.checkPermission(actor, 'channel.manage').allowed,
      });
      return true;
    }

    // ---- 渠道推广：推广活动、客户自助登记入口（扫码/口令）、免登录登记 ----
    if (p === '/api/promotions' && method === 'GET') {
      const perm = core.checkPermission(actor, 'channel.view');
      if (!perm.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(perm.reason), { reason: perm.reason });
      const C = require('./channels');
      const st = C.promotionStats(outreachCtx(repos));
      send(200, {
        ok: true,
        promotions: st.promotions,
        labels: { state: C.PROMO_STATE_LABEL, attribution: C.ATTRIBUTION_LABEL, anchorType: C.ANCHOR_TYPE_LABEL },
        canManage: core.checkPermission(actor, 'promotion.manage').allowed,
      });
      return true;
    }

    if (p === '/api/promotions' && method === 'POST') {
      const body = await readJSON(req);
      const C = require('./channels');
      const r = C.createPromotion(outreachCtx(repos), actor, { payload: body.payload || body });
      repos.audit.write({ actionId: body.actionId || null, action: 'promotion.create', orderId: r.promotion.id, actor });
      send(201, { ok: true, ...r });
      return true;
    }

    let pm = p.match(/^\/api\/promotions\/([A-Za-z0-9-]+)\/update$/);
    if (pm && method === 'POST') {
      const body = await readJSON(req);
      const C = require('./channels');
      const r = C.updatePromotion(outreachCtx(repos), actor, pm[1], { payload: body.payload || body });
      repos.audit.write({ actionId: body.actionId || null, action: 'promotion.update', orderId: pm[1], actor });
      send(200, { ok: true, ...r });
      return true;
    }

    if (p === '/api/outreach/anchors' && method === 'GET') {
      const perm = core.checkPermission(actor, 'channel.view');
      if (!perm.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(perm.reason), { reason: perm.reason });
      const C = require('./channels');
      const channel = url.searchParams.get('channel') || '';
      const rows = repos.anchors.list((a) => !channel || a.channel === channel)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .map((a) => C.anchorView(a, repos.promotions));
      send(200, { ok: true, rows, canManage: core.checkPermission(actor, 'promotion.manage').allowed });
      return true;
    }

    // 登记入口的扫码图：按入口编号即时生成 SVG（推广物料打印用，不依赖外部服务）
    let qm = p.match(/^\/api\/outreach\/anchors\/([A-Za-z0-9-]+)\/qr\.svg$/);
    if (qm && method === 'GET') {
      const perm = core.checkPermission(actor, 'channel.view');
      if (!perm.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(perm.reason), { reason: perm.reason });
      const anchor = repos.anchors.get(qm[1]);
      if (!anchor) throw new D.DomainError('NOT_FOUND', '登记入口不存在');
      const QR = require('./qr');
      const target = String(anchor.code || anchor.id);
      const svg = QR.toSvg(target, { quiet: 2 });
      ctx.res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Disposition': `inline; filename="anchor-${anchor.id}.svg"`,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      ctx.res.end(svg);
      return true;
    }

    if (p === '/api/outreach/anchors' && method === 'POST') {
      const body = await readJSON(req);
      const C = require('./channels');
      const r = C.createAnchor(outreachCtx(repos), actor, { payload: body.payload || body });
      repos.audit.write({ actionId: body.actionId || null, action: 'anchor.create', orderId: r.anchor.id, actor });
      send(201, { ok: true, ...r });
      return true;
    }

    let am = p.match(/^\/api\/outreach\/anchors\/([A-Za-z0-9-]+)\/update$/);
    if (am && method === 'POST') {
      const body = await readJSON(req);
      const C = require('./channels');
      const r = C.setAnchorState(outreachCtx(repos), actor, am[1], { payload: body.payload || body });
      repos.audit.write({ actionId: body.actionId || null, action: 'anchor.update', orderId: am[1], actor });
      send(200, { ok: true, ...r });
      return true;
    }

    // 客户扫码/口令自助登记：免登录的两个接口，六条同源校验在 channels.js 内统一执行
    if (p === '/api/outreach/signup' && method === 'GET') {
      const C = require('./channels');
      const ent = C.resolveEntry(outreachCtx(repos), { payload: { anchorId: url.searchParams.get('c') || '', code: url.searchParams.get('code') || '' } });
      const promo = repos.promotions.get(ent.promotionId);
      send(200, {
        ok: true,
        channel: ent.channel,
        promotionTitle: promo ? promo.title : '',
        anchorId: ent.anchorId,
        attributionLabel: C.ATTRIBUTION_LABEL[ent.attribution],
      });
      return true;
    }

    if (p === '/api/outreach/signup' && method === 'POST') {
      const body = await readJSON(req);
      const C = require('./channels');
      const r = C.claimByCustomer(outreachCtx(repos), body);
      const anchor = r.repeated ? null : repos.anchors.get(String((body.payload || {}).anchorId || ''));
      if (!r.repeated) {
        if (anchor) repos.anchors.put(C.claimAnchor(repos, anchor.id));
        repos.audit.write({ actionId: body.actionId || null, action: 'lead.self_signup', orderId: r.lead.id, actor: { role: 'customer', userId: 'self-service' } });
      }
      send(r.repeated ? 200 : 201, {
        ok: true,
        lead: r.lead,
        repeated: r.repeated,
        message: r.repeated ? '今天已用同一手机号登记过本次推广，无需重复提交' : '登记成功，经营者会尽快联系您',
      });
      return true;
    }

    // ---- 客户档案 ----
    if (p.indexOf('/api/profiles') === 0) {
      const env = profileCtx(repos);
      const readPerm = actor.role === 'opc' ? 'customer.viewAll' : (actor.role === 'customer' ? 'customer.viewSelf' : 'customer.view');
      const c = core.checkPermission(actor, readPerm);
      if (!c.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(c.reason), { reason: c.reason });

      if (p === '/api/profiles' && method === 'GET') {
        const wantState = url.searchParams.get('state') || 'ALL';
        if (wantState !== 'ALL' && P.PROFILE_STATES.indexOf(wantState) === -1) {
          throw new D.DomainError('BAD_REQUEST', `档案状态只能是：${P.PROFILE_STATES.concat(['ALL']).join(' / ')}`);
        }
        const q = String(url.searchParams.get('q') || '').trim();
        const rows = repos.profiles.list((pr) => P.canSeeProfile(pr, actor, repos.orders))
          .map((pr) => P.buildProfileRow(pr, env, actor.role))
          .filter((r) => wantState === 'ALL' || r.state === wantState)
          .filter((r) => !q || [r.name, r.phone, r.patientName, r.channel].join(' ').indexOf(q) !== -1)
          .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
        send(200, { ok: true, rows, total: rows.length, viewer: core.identityPayload(actor), states: P.PROFILE_STATE_LABEL, fields: P.PROFILE_FIELDS, fieldGroups: P.FIELD_GROUPS });
        return true;
      }

      if (p === '/api/profiles/overview' && method === 'GET') {
        const visible = repos.profiles.list((pr) => P.canSeeProfile(pr, actor, repos.orders));
        send(200, { ok: true, ...P.profileOverview(visible, env), labels: P.PROFILE_STATE_LABEL });
        return true;
      }

      if (p === '/api/profiles/self' && method === 'GET') {
        if (actor.role !== 'customer') throw new D.DomainError('FORBIDDEN', '仅客户账号可读取本人档案');
        const self = repos.profiles.get(actor.userId);
        if (!self) throw new D.DomainError('NOT_FOUND', '该账号尚未建立客户档案，请由经营者登记建档');
        send(200, { ok: true, profile: P.buildProfileView(self, env, actor.role) });
        return true;
      }

      if (p === '/api/profiles' && method === 'POST') {
        const body = await readJSON(req);
        const r = P.createProfile({ profiles: repos.profiles, orders: repos.orders }, actor, body);
        repos.audit.write({ actionId: body.actionId || null, action: 'profile.create', orderId: r.profile.id, actor });
        send(201, { ok: true, created: true, profile: P.buildProfileView(r.profile, env, actor.role) });
        return true;
      }

      if (p === '/api/profiles/from-order' && method === 'POST') {
        if (actor.role !== 'opc') throw new D.DomainError('FORBIDDEN', '仅经营者可补建档案');
        const body = await readJSON(req);
        const o = repos.orders.get(String(body.orderId || ''));
        if (!o) throw new D.DomainError('NOT_FOUND', '订单不存在');
        const pr = P.ensureFromOrder({ profiles: repos.profiles }, o);
        send(200, { ok: true, profile: P.buildProfileView(pr, env, actor.role), created: pr.createdAt === o.createdAt });
        return true;
      }

      const um = p.match(/^\/api\/profiles\/([A-Za-z0-9-]+)\/update$/);
      if (um && method === 'POST') {
        const body = await readJSON(req);
        const r = P.updateProfile(env, actor, { ...body, profileId: um[1] });
        repos.audit.write({ actionId: body.actionId || null, action: 'profile.update', orderId: um[1], actor });
        send(200, { ok: true, changedFields: r.changedFields, profile: P.buildProfileView(r.profile, env, actor.role) });
        return true;
      }

      const gm = p.match(/^\/api\/profiles\/([A-Za-z0-9-]+)$/);
      if (gm && method === 'GET') {
        const pr = repos.profiles.get(gm[1]);
        if (!pr) throw new D.DomainError('NOT_FOUND', '档案不存在');
        if (!P.canSeeProfile(pr, actor, repos.orders)) throw new D.DomainError('FORBIDDEN', '无权查看该客户档案');
        send(200, { ok: true, profile: P.buildProfileView(pr, env, actor.role) });
        return true;
      }

      throw new D.DomainError('NOT_FOUND', '接口不存在');
    }

    // ---- 经营总览 / 数据统计 ----
    // 数据统计明细（逐日 / 环节 / 维度）与口径对拍：与总览同一批订单、同一批流水，只做切片
    if (p === '/api/stats/detail') {
      const caps = V.statsCapabilities(actor);
      if (!caps.view) throw new D.DomainError('FORBIDDEN', '当前角色无权查看经营统计');
      const range = V.resolveRange(url.searchParams);
      if (!range.ok) throw new D.DomainError('BAD_REQUEST', range.reason);
      const view = V.buildView(statsCtx(repos), range, caps);
      send(200, {
        ok: true,
        range: view.range,
        daily: view.daily,
        totals: view.totals,
        stages: view.stages,
        dimensions: view.dimensions,
        check: view.check,
      });
      return true;
    }

    if (p === '/api/overview' || p === '/api/stats' || p === '/api/stats/export.csv' || p === '/api/stats/mini') {
      const caps = V.statsCapabilities(actor);
      const range = V.resolveRange(url.searchParams);
      if (!range.ok) throw new D.DomainError('BAD_REQUEST', range.reason);
      // 经营总览 / 数据统计 / 小程序摘要：同一次装配，三处不各算一遍
      const OVS = require('./overview-service');
      let ovRange;
      try { ovRange = OVS.resolveRange(url.searchParams); } catch (e) {
        throw new D.DomainError('BAD_REQUEST', e.message);
      }

      if (p === '/api/stats/mini') {
        // 经营类摘要（经营者按单量/实收、陪诊员按本人在手与应结）只对经营者与陪诊员开放；
        // 客户端的本人订单数走 /api/orders 与本人档案，不经经营摘要口径
        if (actor.role !== 'opc') throw new D.DomainError('FORBIDDEN', '经营摘要仅经营者可见');
        const mini = OVS.assembleMini(repos, ovRange, actor);
        send(200, { ok: true, summary: mini.summary, cards: mini.cards, period: mini.period, range: { from: mini.period.from, to: mini.period.to } });
        return true;
      }

      if (!caps.view) throw new D.DomainError('FORBIDDEN', '当前角色无权查看经营统计');
      const ov = OVS.assembleOverview(repos, ovRange, actor);

      if (p === '/api/stats/export.csv') {
        if (!caps.export) throw new D.DomainError('FORBIDDEN', '当前账号未被授予统计导出权限');
        const view = V.buildView(statsCtx(repos), V.resolveRange(url.searchParams), caps);
        const csv = V.buildCsv(view);
        const body = Buffer.from(csv, 'utf8');
        ctx.res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="stats_${view.range.from}_${view.range.to}.csv"`,
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        });
        ctx.res.end(body);
        return true;
      }

      const balance = sumBalance(repos, ov, ovRange);
      const compat = detailCompat(repos, actor);
      const payload = {
        // 统一形状：两套前端字段都满足（range/period、指标数组、漏斗、待办、对平结论）
        range: {
          from: ov.period.fromDay,
          to: ov.period.toDay,
          // 统计期按东八区自然日闭区间计：起止日都算一天
          days: (() => {
            const a = new Date(`${ov.period.fromDay.slice(0, 4)}-${ov.period.fromDay.slice(4, 6)}-${ov.period.fromDay.slice(6, 8)}T00:00:00+08:00`).getTime();
            const b = new Date(`${ov.period.toDay.slice(0, 4)}-${ov.period.toDay.slice(4, 6)}-${ov.period.toDay.slice(6, 8)}T00:00:00+08:00`).getTime();
            return Math.max(1, Math.round((b - a) / 86400000) + 1);
          })(),
          label: ov.period.label,
        },
        period: ov.period,
        updatedAt: ov.generatedAt,
        unit: '按指标各自的单位（单 / 元 / %）',
        // 指标值只由装配结果决定（本文件不加工任何数值）；对象型取值原样给出，由页面自行展开
        metrics: ov.metrics.map((m) => ({
          id: m.id, label: m.name, name: m.name, value: m.value, unit: m.unit,
          hint: m.rule || m.formula || '', scope: m.scope, permission: m.permission, evidence: m.evidence || null,
        })),
        funnel: ov.funnel.map((f, i) => ({ key: f.key, label: f.label, count: f.value, ofOrders: i === 0 ? null : (ov.funnel[0].value ? f.value / ov.funnel[0].value : null), rate: f.rate })),
        status: ov.status,
        todo: { ...todoOf(repos, ov), items: ov.todo.map((t) => ({ key: t.key, label: t.label, count: t.count, href: t.href })) },
        balance,
        channels: ov.channels,
        escorts: ov.escorts,
        reconcile: ov.reconcile,
        check: checkView(ov),
        payments: paymentLines(repos, ovRange),
        hiddenPermissions: ov.hiddenPermissions,
        counts: ov.counts,
        metricsCount: ov.metrics.length,
        // 兼容视图：同一批订单的逐日与环节切片（由明细接口同一实现给出，不另算）
        ...compat,
        // 兼容视图：小程序/报表沿用的六项口径摘要（与指标表同源，取同一次装配）
        summary: compat.summary || null,
      };
      // 经营总览与数据统计读同一份装配结果，只换外壳字段名
      if (p === '/api/overview') send(200, { ok: true, ...payload });
      else send(200, { ok: true, stats: { ...payload, metrics: payload.metrics } });
      return true;
    }

    return false;
  } catch (e) {
    if (e instanceof D.DomainError) {
      send(statusOf(e.code), { ok: false, code: e.code, error: e.message, reason: (e.extra && e.extra.reason) || null, field: (e.extra && e.extra.field) || null });
      return true;
    }
    if (e && e.code === 'BAD_JSON') {
      send(400, { ok: false, code: 'BAD_JSON', error: e.message });
      return true;
    }
    throw e;
  }
}

/** 读原始请求体（支付回调必须先验原文签名） */
function readRaw(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new D.DomainError('PAYLOAD_TOO_LARGE', '请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

module.exports = { handleAppRoutes, statusOf, identityOf, statsCtx, profileCtx, readRaw, M };