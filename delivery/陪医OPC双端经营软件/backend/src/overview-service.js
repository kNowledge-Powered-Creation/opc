'use strict';
/**
 * 经营总览 / 数据统计 的现场装配：把本节点的实时仓库读成一份只读快照，
 * 交给唯一一套指标口径（overview/registry.js）算出来。
 *
 * 为什么要这一层：经营总览最容易错的不是算式，而是口径——每个视图自己求和一次，
 * 屏幕上三个数字就会被互相印证，口径差一分就是经营判断错。因此本节点只有一条装配路径：
 *
 *   仓库（订单 / 收款流水 / 线索 / 档案 / 陪诊员）
 *     → buildSnapshot()   一次性归一（状态别名、金额一律为分、时间一律东八区）
 *     → assemble()        指标 + 漏斗 + 状态分布 + 待办 + 渠道 + 陪诊员负载 + 对平明细
 *
 * 后台经营总览页、数据统计页、小程序经营者摘要、陪诊员摘要，全部读这一份结果。
 */
const S = require('./overview/snapshot');
const OV = require('./overview/overview');
const contract = require('../../contract/status-contract');
const D = require('./domains');

/** 订单 → 总览快照的订单行（字段与 overview/snapshot.js 的归一结果一致） */
function orderRow(o, receipts) {
  const used = receipts.filter((r) => r.orderId === o.id && r.reversed !== true);
  const paid = used.reduce((s, r) => s + Number(r.amount || 0), 0);
  const tl = Array.isArray(o.timeline) ? o.timeline : [];
  const at = (statuses) => {
    const hit = tl.find((t) => statuses.indexOf(t.status) !== -1);
    return hit ? hit.at : null;
  };
  const checkin = tl.find((t) => t.status === contract.STATUS.IN_SERVICE);
  return {
    id: o.id,
    orderNo: o.orderNo,
    status: o.status,
    state: o.status,
    createdAt: o.createdAt,
    appointmentAt: o.appointmentAt,
    checkinAt: checkin ? checkin.at : null,
    completedAt: at([contract.STATUS.COMPLETED]),
    settledAt: at([contract.STATUS.SETTLED]),
    escortId: o.escortId,
    escortName: o.escortName,
    customerId: o.customerId,
    channel: o.channel || '自有',
    charges: o.charges || null,
    payment: { paid },
    summary: o.summary || null,
    familySyncedAt: at([contract.STATUS.COMPLETED]),
    timeline: tl,
    updatedAt: o.updatedAt,
  };
}

/**
 * 现场快照。
 * @param {object} repos openRepos() 的仓库集合
 */
function buildSnapshot(repos) {
  const orders = repos.orders.list();
  const receipts = repos.ledger.listReceipts();
  // 线索按仓库既定顺序（登记先后）读取：渠道并列时的取值与两路调用方一致，不因二次排序而漂移
  const leadRows = repos.leads.list()
    .map((l) => ({
      id: l.id,
      channel: l.channel || '未标注',
      status: l.state === 'CONVERTED' || l.convertedAt ? 'CONVERTED' : 'LEAD',
      createdAt: l.createdAt,
      convertedAt: l.convertedAt || null,
      customerId: l.customerId || null,
    }));
  const raw = {
    orders: orders.map((o) => orderRow(o, receipts)),
    leads: leadRows,
    escorts: repos.escorts.list(),
    items: D.SERVICE_ITEMS,
    customers: repos.profiles.list(),
    channels: repos.channels ? repos.channels.list().map((c) => ({ name: c.name, state: c.state })) : [],
  };
  return S.normalizeSnapshot(raw);
}

/**
 * 解析统计期：day 支持 today / mtd / last7 / yesterday / YYYY-MM-DD / YYYY-MM，或 from+to。
 * 前端与本接口共用同一个解析函数，避免「页面上写着近 7 日、接口按本月算」。
 */
function resolveRange(q, now) {
  const get = (k) => (typeof q.get === 'function' ? q.get(k) : q[k]);
  const preset = get('period');
  const day = get('day') || (preset === 'today' ? 'today' : preset === 'yesterday' ? 'yesterday' : (preset === '7d' || preset === '30d' || preset === '90d') ? preset : null);
  try {
    return S.resolveRange({ day: day || undefined, from: get('from') || undefined, to: get('to') || undefined, now: now || new Date() });
  } catch (e) {
    const err = new Error(e.message);
    err.code = 'BAD_PERIOD';
    throw err;
  }
}

/**
 * 装配总览。can(perm) 由调用方按账号权限给出，没有权限的指标连值都不计算。
 * @returns {object} assemble() 结果
 */
function assembleOverview(repos, range, actor, now) {
  const core = require('../../auth/rbac-core');
  // 判权按「角色权限矩阵」算：会话令牌里的 permissions 可能为空，不能据此判成无权
  const identity = {
    role: actor.role,
    userId: actor.userId,
    permissions: actor.permissions && actor.permissions.length ? actor.permissions : core.permissionsOf(actor.role),
  };
  const can = (perm) => core.checkPermission(identity, perm).allowed;
  return OV.assemble(buildSnapshot(repos), range, { can, now: now || new Date() });
}

/** 小程序端摘要：白名单字段，字段口径与后台同值 */
function assembleMini(repos, range, actor, now) {
  const data = assembleOverview(repos, range, actor, now);
  const pick = (ids) => data.metrics.filter((m) => ids.indexOf(m.id) !== -1).map((m) => ({ id: m.id, name: m.name, value: m.value, unit: m.unit }));
  const role = actor.role;
  if (role === 'customer') {
    const snap = buildSnapshot(repos);
    const mine = snap.orders.filter((o) => o.customerId === actor.userId && o.status !== contract.STATUS.CANCELLED);
    const paid = mine.reduce((s, o) => s + Number(o.paid || 0), 0);
    return {
      role,
      side: 'customer',
      period: data.period,
      summary: {
        orderCount: mine.length,
        inFlight: mine.filter((o) => [contract.STATUS.ASSIGNED, contract.STATUS.ACCEPTED, contract.STATUS.IN_SERVICE].indexOf(o.status) !== -1).length,
        paid: (paid / 100).toFixed(2),
        balanced: mine.every((o) => Number(o.paid) === Number(o.receivable)),
        unbalanced: mine.filter((o) => Number(o.paid) !== Number(o.receivable)).length,
        diff: (mine.reduce((s, o) => s + (Number(o.receivable) - Number(o.paid)), 0) / 100).toFixed(2),
      },
      cards: [{ id: 'order.count', name: '我的订单', value: mine.length, unit: '单' }],
    };
  }
  if (role === 'escort') {
    const snap = buildSnapshot(repos);
    const mine = snap.orders.filter((o) => o.escortId === actor.userId);
    const inFlight = mine.filter((o) => [contract.STATUS.ASSIGNED, contract.STATUS.ACCEPTED, contract.STATUS.IN_SERVICE].indexOf(o.status) !== -1).length;
    const done = mine.filter((o) => [contract.STATUS.COMPLETED, contract.STATUS.SETTLED].indexOf(o.status) !== -1);
    const paid = done.reduce((s, o) => s + Number(o.paid || 0), 0);
    const share = require('./share');
    const payable = done.reduce((s, o) => s + (share.split(Number(o.receivable || 0) / 100).breakdown.escortPay || 0), 0);
    return {
      role,
      side: 'escort',
      period: data.period,
      summary: {
        orderCount: mine.length,
        inFlight,
        paid: (paid / 100).toFixed(2),
        balanced: done.every((o) => Number(o.paid) === Number(o.receivable)),
        unbalanced: done.filter((o) => Number(o.paid) !== Number(o.receivable)).length,
        diff: (done.reduce((s, o) => s + (Number(o.receivable) - Number(o.paid)), 0) / 100).toFixed(2),
        payable: Number(payable.toFixed(2)),
      },
      cards: [
        { id: 'companion.inFlight', name: '我在手订单', value: inFlight, unit: '单' },
        { id: 'companion.done', name: '期内完单', value: done.length, unit: '单' },
        { id: 'companion.payable', name: '本期应结', value: Number(payable.toFixed(2)), unit: '元' },
      ],
    };
  }
  const snap = buildSnapshot(repos);
  const all = snap.orders;
  const paid = all.reduce((s, o) => s + Number(o.paid || 0), 0);
  const receivable = all.reduce((s, o) => s + Number(o.receivable || 0), 0);
  return {
    role,
    side: 'web',
    period: data.period,
    summary: {
      orderCount: all.length,
      inFlight: all.filter((o) => [contract.STATUS.ASSIGNED, contract.STATUS.ACCEPTED, contract.STATUS.IN_SERVICE].indexOf(o.status) !== -1).length,
      paid: (paid / 100).toFixed(2),
      balanced: paid === receivable,
      unbalanced: all.filter((o) => Number(o.paid) !== Number(o.receivable)).length,
      diff: ((receivable - paid) / 100).toFixed(2),
    },
    cards: pick(['order.created', 'order.inService', 'order.awaitSettle', 'visit.completion', 'money.received', 'money.diff']),
    metrics: data.metrics,
    todo: data.todo,
  };
}

module.exports = { buildSnapshot, resolveRange, assembleOverview, assembleMini };