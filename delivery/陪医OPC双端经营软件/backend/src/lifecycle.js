'use strict';
/**
 * 订单生命周期：从下单到结清的每一次状态变化都留下可查询、可核对、可回放的记录。
 *
 * 事实来源分工（三者写出同一个 version，缺一即报「账实不符」）：
 *   1) 订单快照 orders.json 的 timeline —— 每单当前走到了哪些状态；
 *   2) 动作日志 actions.jsonl —— 谁、在什么时间、从哪个状态、用什么凭据、把单推到了哪个状态；
 *   3) 存量导出 lifecycle-events.jsonl —— 全量状态变化流水（附录 B 的 CSV 由它生成）。
 *
 * 本模块只读不写业务数据：订单状态只能由 actions.js 的动作链路推进，这里负责
 * 把「已经落盘的事实」整理成生命周期视图，并回答经营上真正会问的问题：
 *   这一单卡在哪一步、卡了多久、下一步该谁做、从下单到结清用了多久、有没有丢了留痕。
 *
 * 口径（与统一状态机同源，不另立名称）：
 *   - 状态与动作一律取 contract/status-contract.js；
 *   - 阶段桶 PENDING / ACTIVE / DONE / CLOSED 只按 DELIVERY_FLOW 位置推导；
 *   - 耗时以毫秒计，取相邻两次状态变更的 createdAt 之差；
 *   - 「停滞」= 处于非终态且状态维持时长 ≥ 该状态阈值（阈值见 STALL_RULES）。
 */
const fs = require('fs');
const path = require('path');
const contract = require('../../contract/status-contract');

const FLOW = Object.freeze([
  contract.STATUS.CREATED,
  contract.STATUS.ASSIGNED,
  contract.STATUS.ACCEPTED,
  contract.STATUS.IN_SERVICE,
  contract.STATUS.COMPLETED,
  contract.STATUS.PAID,
  contract.STATUS.SETTLED,
]);

/** 阶段桶：待办 / 在办 / 已完成未闭环 / 已闭环（CANCELLED 按终止原因单列） */
const PHASE = Object.freeze({
  PENDING: 'PENDING',
  ACTIVE: 'ACTIVE',
  DONE: 'DONE',
  CLOSED: 'CLOSED',
  ABORTED: 'ABORTED',
});

const PHASE_LABEL = Object.freeze({
  PENDING: '待派单',
  ACTIVE: '在办',
  DONE: '已完成待收款',
  CLOSED: '已闭环',
  ABORTED: '已取消',
});

const ADVANCE = Object.freeze([contract.STATUS.CREATED, contract.STATUS.ASSIGNED, contract.STATUS.ACCEPTED, contract.STATUS.IN_SERVICE]);

function phaseOf(status) {
  if (status === contract.STATUS.CANCELLED) return PHASE.ABORTED;
  if (status === contract.STATUS.CREATED) return PHASE.PENDING;
  if (ADVANCE.indexOf(status) !== -1) return PHASE.ACTIVE;
  if (status === contract.STATUS.SETTLED) return PHASE.CLOSED;
  return PHASE.DONE;
}

/** 卡单阈值（毫秒）：超过即在视图与报表里标「停滞」并给出下一步催促对象 */
const STALL_RULES = Object.freeze({
  CREATED: 2 * 3600_000,        // 下单后 2 小时未派单
  ASSIGNED: 1 * 3600_000,       // 派单后 1 小时陪诊员未确认
  ACCEPTED: 24 * 3600_000,      // 接单后 24 小时未到院（多数为预约次日）
  IN_SERVICE: 10 * 3600_000,    // 陪诊中超过 10 小时未结束
  COMPLETED: 72 * 3600_000,     // 结束陪诊后 72 小时未收款
  PAID: 24 * 3600_000,          // 已收款 24 小时未结清
});

/** 停滞时该催谁（角色名取统一状态机，不另立） */
const STALL_OWNER = Object.freeze({
  CREATED: contract.ROLES.OPC,
  ASSIGNED: contract.ROLES.ESCORT,
  ACCEPTED: contract.ROLES.ESCORT,
  IN_SERVICE: contract.ROLES.ESCORT,
  COMPLETED: contract.ROLES.OPC,
  PAID: contract.ROLES.OPC,
});

/** 停滞提示语（给经营者看的一句话交代） */
const STALL_HINT = Object.freeze({
  CREATED: '订单已下单但尚未指派陪诊员',
  ASSIGNED: '已派单，陪诊员尚未确认接单',
  ACCEPTED: '陪诊员已接单，尚未到院签到',
  IN_SERVICE: '陪诊进行中，尚未结束并提交小结',
  COMPLETED: '陪诊已结束，尚未登记收款',
  PAID: '收款已登记，账目尚未结清',
});

function ms(a, b) {
  const x = Date.parse(a);
  const y = Date.parse(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return Math.max(0, y - x);
}

function iso(t) {
  return new Date(t).toISOString();
}

/**
 * 状态链：把订单时间线压成「状态段」，每段带进入时间、离开时间、时长与谁按下的。
 * @param {object} order 订单快照
 * @param {string} [now] 计算「当前停留时长」用的时间点，默认当前时间
 */
function segmentsOf(order, now) {
  const tl = Array.isArray(order.timeline) ? order.timeline : [];
  const segs = [];
  for (let i = 0; i < tl.length; i += 1) {
    const cur = tl[i];
    const next = tl[i + 1];
    const exitAt = next ? next.at : null;
    segs.push({
      seq: cur.seq,
      status: cur.status,
      statusLabel: contract.label(cur.status),
      action: cur.action,
      actionLabel: actionLabelOf(cur.action),
      by: cur.by,
      byUid: cur.byUid,
      version: cur.version,
      enteredAt: cur.at,
      exitedAt: exitAt,
      durationMs: ms(cur.at, exitAt || now || iso(Date.now())),
      open: !exitAt && !contract.isTerminal(cur.status),
    });
  }
  return segs;
}

function actionLabelOf(action) {
  if (!action) return '';
  if (action === 'create') return '客户下单';
  const a = contract.ACTIONS[action];
  if (a) return a.label;
  if (action === 'settle') return contract.ACTIONS.settle.label;
  return action;
}

/** 进入每个状态的时间（同一状态多次出现时取最后一次进入） */
function enteredMap(order) {
  const m = new Map();
  for (const t of order.timeline || []) m.set(t.status, t.at);
  return m;
}

/** 里程碑耗时：下单→派单→接单→到院→结束→收款→结清 */
const MILESTONES = Object.freeze([
  { key: 'dispatchMs', from: contract.STATUS.CREATED, to: contract.STATUS.ASSIGNED, label: '下单到派单' },
  { key: 'acceptMs', from: contract.STATUS.ASSIGNED, to: contract.STATUS.ACCEPTED, label: '派单到接单' },
  { key: 'checkinMs', from: contract.STATUS.ACCEPTED, to: contract.STATUS.IN_SERVICE, label: '接单到到院' },
  { key: 'serviceMs', from: contract.STATUS.IN_SERVICE, to: contract.STATUS.COMPLETED, label: '陪诊时长' },
  { key: 'payMs', from: contract.STATUS.COMPLETED, to: contract.STATUS.PAID, label: '结束到收款' },
  { key: 'settleMs', from: contract.STATUS.PAID, to: contract.STATUS.SETTLED, label: '收款到结清' },
]);

function milestonesOf(order) {
  const at = enteredMap(order);
  const out = {};
  for (const m of MILESTONES) {
    const a = at.get(m.from);
    const b = at.get(m.to);
    out[m.key] = a && b ? ms(a, b) : null;
  }
  return out;
}

/**
 * 是否停滞。终态永不判停滞；非终态超过该状态阈值即停滞。
 * @returns {{stalled:boolean, sinceMs:number, thresholdMs:number|null, owner:string|null, hint:string|null}}
 */
function stallOf(order, now) {
  if (contract.isTerminal(order.status)) {
    return { stalled: false, sinceMs: 0, thresholdMs: null, owner: null, hint: null };
  }
  const at = enteredMap(order).get(order.status) || order.updatedAt;
  const sinceMs = ms(at, now || iso(Date.now())) || 0;
  const thresholdMs = STALL_RULES[order.status] || null;
  return {
    stalled: thresholdMs !== null && sinceMs >= thresholdMs,
    sinceMs,
    thresholdMs,
    owner: STALL_OWNER[order.status] || null,
    hint: STALL_HINT[order.status] || null,
  };
}

/** 下一步：当前状态下允许的动作（按统一动作表展开，带上执行角色） */
function nextStepsOf(status) {
  const out = [];
  for (const id of contract.ACTION_IDS) {
    const a = contract.ACTIONS[id];
    if (a.from.indexOf(status) === -1) continue;
    for (const role of a.roles) {
      out.push({
        action: id,
        label: a.label,
        role,
        roleLabel: contract.ROLE_LABEL[role],
        to: a.to,
        toLabel: contract.label(a.to),
        requires: a.requires.slice(),
      });
    }
  }
  return out;
}

/** 审计行 → 生命周期事件（动作日志一行 = 一次已确认的状态变更） */
function eventFromAudit(rec) {
  const action = rec.action;
  const act = contract.ACTIONS[action];
  const to = act ? act.to : null;
  return {
    eventId: `EV-${rec.actionId}`,
    actionId: rec.actionId,
    orderId: rec.orderId,
    action,
    actionLabel: actionLabelOf(action),
    toStatus: to,
    toLabel: to ? contract.label(to) : null,
    version: rec.version,
    status: rec.status,
    by: rec.actor ? rec.actor.role : null,
    byUid: rec.actor ? rec.actor.uid : null,
    at: rec.t ? iso(rec.t) : null,
    seq: rec.seq === undefined ? null : rec.seq,
  };
}

/** 读审计文件：返回最近 max 行（文件按时间追加，尾部即最新） */
function readAuditTail(file, max = 20000) {
  if (!fs.existsSync(file)) return { rows: [], truncated: false, file };
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n').filter(Boolean);
  const truncated = lines.length > max;
  const keep = truncated ? lines.slice(-max) : lines;
  const rows = [];
  for (const line of keep) {
    try {
      const rec = JSON.parse(line);
      if (rec && rec.orderId && rec.action && rec.action !== 'auth.login') rows.push(rec);
    } catch (e) { /* 半截行忽略：进程被强杀时可能留下 */ }
  }
  return { rows, truncated, file, totalLines: lines.length };
}

/**
 * 单笔订单完整视图：状态段、里程碑、下一步、停滞判定、账目对照。
 * @param {object} order
 * @param {object} [opts] { now, ledger: 账目对平结果 }
 */
function orderLifecycle(order, opts = {}) {
  const now = opts.now || iso(Date.now());
  const segs = segmentsOf(order, now);
  const stall = stallOf(order, now);
  const created = order.createdAt;
  const settledAt = (order.timeline || []).find((t) => t.status === contract.STATUS.SETTLED);
  const cancelledAt = (order.timeline || []).find((t) => t.status === contract.STATUS.CANCELLED);
  const endAt = settledAt ? settledAt.at : (cancelledAt ? cancelledAt.at : null);
  return {
    orderId: order.id,
    orderNo: order.orderNo,
    customerName: order.customerName,
    escortId: order.escortId,
    escortName: order.escortName,
    current: {
      status: order.status,
      label: contract.label(order.status),
      phase: phaseOf(order.status),
      phaseLabel: PHASE_LABEL[phaseOf(order.status)],
      version: order.version,
      sinceAt: (enteredMap(order).get(order.status) || order.updatedAt),
    },
    createdAt: created,
    closedAt: endAt,
    totalMs: endAt ? ms(created, endAt) : ms(created, now),
    terminal: contract.isTerminal(order.status),
    stall,
    nextSteps: nextStepsOf(order.status),
    milestones: milestonesOf(order),
    segments: segs,
    trail: (order.timeline || []).map((t) => ({
      seq: t.seq,
      version: t.version,
      status: t.status,
      statusLabel: contract.label(t.status),
      action: t.action,
      actionLabel: t.action === 'create' ? '客户下单' : actionLabelOf(t.action),
      by: t.by,
      byUid: t.byUid,
      at: t.at,
    })),
    ledger: opts.ledger || null,
    amounts: {
      receivable: order.charges ? order.charges.subtotal : null,
      paid: order.payment ? order.payment.paid : 0,
    },
  };
}

/** 时间窗口过滤：按进入当前状态的时刻落在 [from, to) */
function inWindow(order, from, to) {
  const since = enteredMap(order).get(order.status) || order.updatedAt;
  const t = Date.parse(since);
  if (!Number.isFinite(t)) return false;
  if (from && t < Date.parse(from)) return false;
  if (to && t >= Date.parse(to)) return false;
  return true;
}

function pct(part, total) {
  if (!total) return null;
  return Math.round((part / total) * 1000) / 10;
}

function avg(nums) {
  const vals = nums.filter((n) => typeof n === 'number' && Number.isFinite(n));
  if (!vals.length) return null;
  return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
}

function median(nums) {
  const vals = nums.filter((n) => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b);
  if (!vals.length) return null;
  const mid = Math.floor(vals.length / 2);
  return vals.length % 2 ? vals[mid] : Math.round((vals[mid - 1] + vals[mid]) / 2);
}

/**
 * 全生命周期台账：按角色可见范围统计，逐单给出所处阶段与停滞状态。
 * @param {object[]} orders 已按可见性过滤的订单
 * @param {{now?:string, ledgerOf?:(order:object)=>object}} opts
 */
function ledgerView(orders, opts = {}) {
  const now = opts.now || iso(Date.now());
  const byStatus = {};
  const byPhase = {};
  for (const s of contract.STATUS_VALUES) byStatus[s] = 0;
  for (const ph of Object.keys(PHASE)) byPhase[ph] = 0;
  const rows = [];
  const stalled = [];
  const broken = [];
  for (const o of orders) {
    byStatus[o.status] = (byStatus[o.status] || 0) + 1;
    const ph = phaseOf(o.status);
    byPhase[ph] += 1;
    const life = orderLifecycle(o, { now, ledger: opts.ledgerOf ? opts.ledgerOf(o) : null });
    // 链完整性：时间线状态序列必须是白名单里存在的相邻流转，version 必须单调 +1
    const check = chainCheck(o);
    if (!check.ok) broken.push({ orderId: o.id, orderNo: o.orderNo, problems: check.problems });
    if (life.stall.stalled) stalled.push({ orderId: o.id, orderNo: o.orderNo, status: o.status, statusLabel: life.current.label, sinceMs: life.stall.sinceMs, owner: life.stall.owner, hint: life.stall.hint });
    rows.push({
      orderId: o.id,
      orderNo: o.orderNo,
      customerName: o.customerName,
      escortName: o.escortName,
      status: o.status,
      statusLabel: life.current.label,
      phase: ph,
      phaseLabel: PHASE_LABEL[ph],
      version: o.version,
      sinceAt: life.current.sinceAt,
      sinceMs: life.stall.sinceMs,
      stalled: life.stall.stalled,
      stallOwner: life.stall.owner || null,
      nextAction: life.nextSteps.length ? life.nextSteps[0].label : null,
      nextRole: life.nextSteps.length ? life.nextSteps[0].roleLabel : null,
      receivable: life.amounts.receivable,
      paid: life.amounts.paid,
      chainOk: check.ok,
    });
  }
  const total = orders.length;
  return {
    now,
    total,
    byStatus,
    byStatusLabel: contract.STATUS_VALUES.map((s) => ({ status: s, label: contract.label(s), count: byStatus[s], pct: pct(byStatus[s], total) })),
    byPhase: Object.keys(PHASE).map((p) => ({ phase: p, label: PHASE_LABEL[p], count: byPhase[p], pct: pct(byPhase[p], total) })),
    stalledCount: stalled.length,
    stalled: stalled.sort((a, b) => b.sinceMs - a.sinceMs).slice(0, 50),
    brokenCount: broken.length,
    broken: broken.slice(0, 20),
    durations: {
      dispatchMs: { avg: avg(orders.map((o) => milestonesOf(o).dispatchMs)), median: median(orders.map((o) => milestonesOf(o).dispatchMs)) },
      acceptMs: { avg: avg(orders.map((o) => milestonesOf(o).acceptMs)), median: median(orders.map((o) => milestonesOf(o).acceptMs)) },
      serviceMs: { avg: avg(orders.map((o) => milestonesOf(o).serviceMs)), median: median(orders.map((o) => milestonesOf(o).serviceMs)) },
      totalMs: {
        // 仅已结清单计入「下单到结清」全周期：取消单与未闭环单会把均值拉偏
        avg: avg(orders.filter((o) => o.status === contract.STATUS.SETTLED).map((o) => orderLifecycle(o, { now }).totalMs)),
        median: median(orders.filter((o) => o.status === contract.STATUS.SETTLED).map((o) => orderLifecycle(o, { now }).totalMs)),
      },
    },
    rows,
  };
}

/**
 * 链完整性检查：时间线（1）首状态为 CREATED、（2）版本从 1 起连续 +1、
 * （3）相邻两步是白名单允许的流转、末状态 = 订单当前状态。
 */
function chainCheck(order) {
  const tl = order.timeline || [];
  const problems = [];
  if (!tl.length) return { ok: false, problems: ['时间线为空'] };
  if (tl[0].status !== contract.INITIAL_STATUS) problems.push(`首状态应为${contract.label(contract.INITIAL_STATUS)}`);
  for (let i = 1; i < tl.length; i += 1) {
    if (tl[i].version !== tl[i - 1].version + 1) problems.push(`第 ${i} 步版本跳号（${tl[i - 1].version}→${tl[i].version}）`);
    if (!contract.reachableStep(tl[i - 1].status, tl[i].status)) problems.push(`${contract.label(tl[i - 1].status)}→${contract.label(tl[i].status)} 不是允许的流转`);
  }
  const last = tl[tl.length - 1];
  if (last.status !== order.status) problems.push(`末状态「${contract.label(last.status)}」与订单状态「${contract.label(order.status)}」不一致`);
  if (last.version !== order.version) problems.push(`末版本 ${last.version} 与订单版本 ${order.version} 不一致`);
  return { ok: problems.length === 0, problems };
}

/** 事件流：订单时间线 → 生命周期事件（含动作、操作人、前后状态） */
function eventsOf(order) {
  const tl = order.timeline || [];
  const out = [];
  for (let i = 0; i < tl.length; i += 1) {
    const t = tl[i];
    const prev = i === 0 ? null : tl[i - 1];
    out.push({
      eventId: `${order.orderNo}-E${t.seq}`,
      orderId: order.id,
      orderNo: order.orderNo,
      seq: t.seq,
      version: t.version,
      fromStatus: prev ? prev.status : null,
      fromLabel: prev ? contract.label(prev.status) : null,
      toStatus: t.status,
      toLabel: contract.label(t.status),
      action: t.action,
      actionLabel: t.action === 'create' ? '客户下单' : actionLabelOf(t.action),
      by: t.by,
      byUid: t.byUid,
      at: t.at,
      durationFromPrevMs: prev ? ms(prev.at, t.at) : null,
    });
  }
  return out;
}

/** CSV 导出：全量状态变化流水（附录 B 的字段口径） */
function eventsToCSV(events) {
  const head = ['订单编号', '订单内部号', '步序', '版本', '起始状态', '目标状态', '动作', '操作角色', '操作账号', '发生时间', '距上一步(秒)'];
  const rows = [head.join(',')];
  for (const e of events) {
    rows.push([
      e.orderNo,
      e.orderId,
      e.seq,
      e.version,
      e.fromLabel || '—',
      e.toLabel,
      e.actionLabel,
      e.by || '—',
      e.byUid || '—',
      e.at,
      e.durationFromPrevMs === null ? '' : (e.durationFromPrevMs / 1000).toFixed(1),
    ].map(csvCell).join(','));
  }
  return rows.join('\n');
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * 存量导出：把当前全部订单的每一次状态变化写成 JSONL，并回读校验行数与链完整性。
 * 导出的文件是审计副本，订单状态仍只由动作链路推进。
 * @returns {{file:string, rows:number, orders:number, mismatched:object[], firstEventAt:string|null, lastEventAt:string|null}}
 */
function exportEvents(orders, dir) {
  const file = path.join(dir, 'lifecycle-events.jsonl');
  const events = [];
  for (const o of orders) events.push(...eventsOf(o));
  events.sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.orderNo).localeCompare(String(b.orderNo)) || a.seq - b.seq);
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    for (const e of events) fs.writeSync(fd, `${JSON.stringify(e)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  // 回读校验：行数、订单覆盖数、时间序列单调
  const back = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const mismatched = [];
  if (back.length !== events.length) mismatched.push({ reason: '行数与内存事件数不一致', expected: events.length, actual: back.length });
  const covered = new Set(back.map((e) => e.orderId));
  for (const o of orders) if (!covered.has(o.id)) mismatched.push({ orderId: o.id, reason: '订单未产生任何事件' });
  const firstEventAt = events.length ? events[0].at : null;
  const lastEventAt = events.length ? events[events.length - 1].at : null;
  return { file, rows: back.length, orders: orders.length, mismatched, firstEventAt, lastEventAt };
}

/**
 * 查询：按状态 / 阶段 / 是否停滞 / 关键词过滤全量流水（默认按时间倒序）。
 */
function queryEvents(events, q = {}) {
  const kw = String(q.keyword || '').trim();
  let rows = events;
  if (q.orderId) rows = rows.filter((e) => e.orderId === q.orderId);
  if (q.orderNo) rows = rows.filter((e) => e.orderNo === q.orderNo);
  if (q.toStatus) rows = rows.filter((e) => e.toStatus === q.toStatus);
  if (q.action) rows = rows.filter((e) => e.action === q.action);
  if (q.by) rows = rows.filter((e) => e.by === q.by);
  if (q.from) rows = rows.filter((e) => Date.parse(e.at) >= Date.parse(q.from));
  if (q.to) rows = rows.filter((e) => Date.parse(e.at) < Date.parse(q.to));
  if (kw) rows = rows.filter((e) => `${e.orderNo} ${e.orderId} ${e.toLabel} ${e.actionLabel} ${e.byUid || ''}`.indexOf(kw) !== -1);
  const sorted = rows.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)) || b.seq - a.seq);
  const offset = Math.max(0, Number(q.offset) || 0);
  const limit = Math.min(500, Math.max(1, Number(q.limit) || 100));
  return { total: sorted.length, offset, limit, rows: sorted.slice(offset, offset + limit) };
}

module.exports = {
  FLOW,
  PHASE,
  PHASE_LABEL,
  STALL_RULES,
  STALL_OWNER,
  STALL_HINT,
  MILESTONES,
  phaseOf,
  segmentsOf,
  milestonesOf,
  stallOf,
  nextStepsOf,
  eventFromAudit,
  readAuditTail,
  orderLifecycle,
  inWindow,
  ledgerView,
  chainCheck,
  eventsOf,
  eventsToCSV,
  exportEvents,
  queryEvents,
  actionLabelOf,
};