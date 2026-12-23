'use strict';
/**
 * 经营总览装配：快照 + 统计期 → 四段汇总 + 派生列表。
 *
 * 一次 assembly 输出三份口径完全相同的视图数据：
 *   summary   卡片（指标列表，按权限过滤）
 *   funnel    线索→转化→下单→有效单→完单→结算 的逐级漏斗
 *   breakdown 订单状态分布 / 渠道分布 / 陪诊员负载 / 对平明细
 * 数据统计页与订单/结算台只消费同一份 assembly，不重算。
 *
 * 口径统一的三条硬约束：
 *   1. 时间：一律按北京时间自然日切分，订单用 createdAt 归期，款项用订单归期（不是收款时间）。
 *   2. 状态：八状态归一后再映射到「待派单/履约中/已完单/已结算/已取消」五档。
 *   3. 金额：一律以「分」为单位在内部计算，出口才转元并四舍五入到分。
 */
const R = require('./registry');
const S = require('./snapshot');
const P = require('./present');

const STAGE_OF = {
  PENDING_DISPATCH: 'pending',
  DISPATCHED: 'fulfilling',
  ACCEPTED: 'fulfilling',
  IN_SERVICE: 'fulfilling',
  COMPLETED: 'done',
  SETTLED: 'settled',
  CANCELLED: 'cancelled',
};

const STAGE_LABEL = {
  pending: '待派单',
  fulfilling: '履约中',
  done: '已完单待结算',
  settled: '已结算',
  cancelled: '已取消',
};

/** 期间事件时间：订单是否「在统计期内发生」以归期事件为准（下单、完单、结算），不是只看下单时间 */
function eventTimes(o) {
  const times = { created: o.createdAt };
  if (o.status === 'COMPLETED' || o.status === 'SETTLED') {
    // 完单时间：优先用时间线里进入 COMPLETED 的时刻，缺则退回预约就诊时间
    times.done = o.completedAt || o.appointmentAt || o.createdAt;
  }
  if (o.status === 'SETTLED') times.settled = o.settledAt || o.paymentAt || times.done;
  return times;
}

function buildContext(snapshot, range, now = new Date()) {
  const nowMs = new Date(now).getTime();
  const inR = (iso) => (iso ? new Date(iso).getTime() >= range.from && new Date(iso).getTime() <= range.to : false);
  const created = snapshot.orders.filter((o) => inR(o.createdAt));
  const due = snapshot.orders.filter((o) => o.appointmentAt && inR(o.appointmentAt));
  // 归期规则（唯一一条）：完单看完单时刻，结算看结算时刻；缺时刻时退回下单时刻，保证不丢单。
  const completedOrders = snapshot.orders.filter((o) => ['COMPLETED', 'SETTLED'].includes(o.status) && inR(eventTimes(o).done || o.createdAt));
  const settledOrders = snapshot.orders.filter((o) => o.status === 'SETTLED' && inR(eventTimes(o).settled || o.createdAt));
  // 应收/实收集合 = 期内完成的单（按完单时刻归期），与 payoff 报表同一集合
  const receivableOrders = completedOrders;
  return {
    range,
    now: new Date(nowMs),
    orders: snapshot.orders,
    ordersCreated: created,
    ordersDue: due,
    completedOrders,
    settledOrders,
    receivableOrders,
    leads: snapshot.leads.filter((l) => inR(l.createdAt)),
    allLeads: snapshot.leads,
    snapshot,
  };
}

/** 漏斗：每一级都能在账上被找到，不允许出现「上一级小于下一级」。 */
function buildFunnel(ctx) {
  const leads = ctx.leads.length;
  const converted = ctx.leads.filter((l) => l.status === 'CONVERTED').length;
  const created = ctx.ordersCreated.length;
  const effective = ctx.ordersCreated.filter((o) => R.EFFECTIVE.has(o.status)).length;
  const done = ctx.completedOrders.length;
  const settled = ctx.settledOrders.length;
  const stages = [
    { key: 'lead', label: '线索', value: leads },
    { key: 'converted', label: '转客户', value: converted },
    { key: 'order', label: '下单', value: created },
    { key: 'effective', label: '有效单', value: effective },
    { key: 'done', label: '陪诊完成', value: done },
    { key: 'settled', label: '结清', value: settled },
  ];
  // 跨期指标（陪诊完成、结算完成）与期内新增单不是同一批实体，允许大于前一级：
  // 只对「同一批实体内部」的相邻两级（线索→转客户→下单→有效单）判越界。
  const INCLUSIVE = new Set(['converted', 'order', 'effective']);
  for (let i = 1; i < stages.length; i++) {
    const a = stages[i - 1].value;
    const b = stages[i].value;
    stages[i].from = a;
    stages[i].rate = a === 0 ? null : Number(((b / a) * 100).toFixed(1));
    // 线索可一手带多单：转客户 → 下单 允许 >100%；其余同批环节 >100% 视为数据问题
    stages[i].overflow = b > a && INCLUSIVE.has(stages[i].key) && stages[i].key !== 'order';
  }
  return stages;
}

/** 状态分布：五档 + 八状态明细，两套数字必须互相加得起来 */
function buildStatusBreakdown(ctx) {
  const scope = ctx.ordersCreated;
  const stageCount = { pending: 0, fulfilling: 0, done: 0, settled: 0, cancelled: 0 };
  const statusCount = {};
  for (const o of scope) {
    stageCount[STAGE_OF[o.status]] += 1;
    statusCount[o.status] = (statusCount[o.status] || 0) + 1;
  }
  const total = scope.length;
  const stages = Object.entries(stageCount).map(([k, v]) => ({
    key: k,
    label: STAGE_LABEL[k],
    count: v,
    share: total ? Number(((v / total) * 100).toFixed(1)) : null,
  }));
  const sum = stages.reduce((s, x) => s + x.count, 0);
  return {
    total,
    stages,
    statuses: Object.entries(statusCount)
      .map(([k, v]) => ({ status: k, label: STATUS_LABEL[k], count: v }))
      .sort((a, b) => b.count - a.count),
    consistent: sum === total,
  };
}

const STATUS_LABEL = {
  PENDING_DISPATCH: '待派单',
  DISPATCHED: '已派单',
  ACCEPTED: '已接单',
  IN_SERVICE: '陪诊中',
  COMPLETED: '已完单',
  SETTLED: '已结算',
  CANCELLED: '已取消',
};

/** 对平明细：一条差额订单一行，金额精确到分，供直接照单处理 */
function buildReconcile(ctx) {
  const rows = ctx.receivableOrders.map((o) => {
    const diff = o.receivable - o.paid;
    return {
      orderNo: o.orderNo,
      status: o.status,
      statusLabel: STATUS_LABEL[o.status],
      receivable: R.money(o.receivable),
      paid: R.money(o.paid),
      diff: R.money(diff),
      direction: diff > 0 ? '少收' : diff < 0 ? '多收' : '已对平',
      commission: R.money(o.commission),
      escortName: o.escortName || '—',
    };
  });
  const ttl = rows.reduce(
    (s, r) => ({ receivable: s.receivable + Math.round(r.receivable * 100), paid: s.paid + Math.round(r.paid * 100) }),
    { receivable: 0, paid: 0 },
  );
  return {
    rows,
    unbalanced: rows.filter((r) => r.direction !== '已对平'),
    totals: { receivable: R.money(ttl.receivable), paid: R.money(ttl.paid), diff: R.money(ttl.receivable - ttl.paid) },
    balanced: ttl.receivable === ttl.paid,
  };
}

/** 陪诊员负载：在手单数直接决定今天能不能再接单 */
function buildEscortLoad(ctx) {
  const map = new Map();
  for (const e of ctx.snapshot.escorts.values()) {
    map.set(e.id, { id: e.id, name: e.name || e.id, certified: !!e.certified, inFlight: 0, done: 0, receivable: 0 });
  }
  // 在手 = 此刻；期内完单 = 期内下单或期内完单的单（与订单台账同一判据，小程序端「期内完单」与之同值）
  const inRange = (iso) => !!iso && new Date(iso).getTime() >= ctx.range.from && new Date(iso).getTime() <= ctx.range.to;
  for (const o of ctx.orders) {
    if (!o.escortId) continue;
    if (!map.has(o.escortId)) {
      map.set(o.escortId, { id: o.escortId, name: o.escortName || o.escortId, certified: null, inFlight: 0, done: 0, receivable: 0 });
    }
    const row = map.get(o.escortId);
    if (R.IN_FLIGHT.has(o.status)) row.inFlight += 1;
    const closed = o.status === 'COMPLETED' || o.status === 'SETTLED';
    if (closed && (inRange(o.createdAt) || inRange(o.completedAt) || inRange(o.settledAt))) {
      row.done += 1;
      row.receivable += o.receivable;
    }
  }
  return [...map.values()]
    .map((r) => ({ ...r, receivable: R.money(r.receivable) }))
    .sort((a, b) => b.inFlight - a.inFlight || b.done - a.done || String(a.id).localeCompare(String(b.id)));
}

/** 渠道分布：线索与订单两条线并排，避免「渠道带来的线索多但不成单」看不见 */
function buildChannels(ctx) {
  const m = new Map();
  const touch = (k) => {
    const key = k || '未标注';
    if (!m.has(key)) m.set(key, { channel: key, leads: 0, converted: 0, orders: 0, received: 0 });
    return m.get(key);
  };
  for (const l of ctx.leads) {
    const r = touch(l.channel);
    r.leads += 1;
    if (l.status === 'CONVERTED') r.converted += 1;
  }
  for (const o of ctx.ordersCreated) {
    const r = touch(o.channel);
    if (o.status !== 'CANCELLED') r.orders += 1;
    if (o.status === 'COMPLETED' || o.status === 'SETTLED') r.received += o.paid;
  }
  return [...m.values()]
    .map((r) => ({ ...r, received: R.money(r.received) }))
    .sort((a, b) => b.leads - a.leads || b.orders - a.orders || a.channel.localeCompare(b.channel));
}

/** 今日待办：三件事——待派单、待结算、差额未对平 */
function buildTodo(ctx) {
  const pending = ctx.snapshot.orders.filter((o) => o.status === 'PENDING_DISPATCH');
  const awaitSettle = ctx.snapshot.orders.filter((o) => o.status === 'COMPLETED');
  const unbalanced = ctx.receivableOrders.filter((o) => o.paid !== o.receivable);
  return [
    { key: 'pending', label: '待派单', count: pending.length, href: '#orders?status=PENDING_DISPATCH' },
    { key: 'settle', label: '待结算', count: awaitSettle.length, href: '#orders?status=COMPLETED' },
    { key: 'unbalanced', label: '差额未对平', count: unbalanced.length, href: '#reconcile' },
  ];
}

const KPI_IDS = [
  'order.created',
  'order.inService',
  'order.awaitSettle',
  'lead.conversionRate',
  'visit.completion',
  'money.received',
  'money.diff',
  'money.reconcileRatio',
];

/**
 * 装配总览。
 * @param {object} snapshot   normalize 后的快照
 * @param {object} range      resolveRange 结果
 * @param {object} opts       { can(perm), now, custom: {id:value} }
 */
function assemble(snapshot, range, opts = {}) {
  const can = opts.can || (() => true);
  const ctx = buildContext(snapshot, range, opts.now);
  const metrics = [];
  const hidden = [];

  const emitted = new Set();
  const push = (id, kpi) => {
    // 同一指标只允许出现一次（先出卡片，再出全量表）；被挡下的指标也登记权限点，
    // 便于调用方显示「缺少哪些权限才能看全」
    if (emitted.has(id)) return;
    const m = R.metric(id);
    if (!can(m.permission)) {
      if (!hidden.includes(m.permission)) hidden.push(m.permission);
      return;
    }
    emitted.add(id);
    metrics.push(R.compute(id, ctx, { kpi }));
  };

  for (const id of KPI_IDS) push(id, true);
  for (const m of R.METRICS) push(m.id, false);
  // 看板级权限被挡时，页面上所有指标都不该出数，这里统一补齐被挡权限清单
  if (!can('dashboard.view')) hidden.push('dashboard.view');

  // 对平明细里的金额列同样受门禁控制：没有财务权限时整块明细不出后端
  const finance = can('dashboard.viewFinance');
  const reconcile = buildReconcile(ctx);
  // 比率类卡片补「分子/分母」小字，数值来源不变
  P.annotate(metrics, ctx);
  return {
    period: {
      kind: range.kind,
      from: new Date(range.from).toISOString(),
      to: new Date(range.to).toISOString(),
      label: range.label,
      fromDay: S.bizDay(new Date(range.from + 1000)),
      toDay: S.bizDay(new Date(range.to)),
    },
    generatedAt: new Date(opts.now || Date.now()).toISOString(),
    metrics,
    funnel: buildFunnel(ctx),
    status: buildStatusBreakdown(ctx),
    todo: buildTodo(ctx),
    channels: finance ? buildChannels(ctx) : [],
    escorts: buildEscortLoad(ctx),
    reconcile: finance ? reconcile : { rows: [], unbalanced: [], totals: null, balanced: null },
    hiddenPermissions: [...new Set(hidden)],
    counts: {
      leads: ctx.leads.length,
      orders: ctx.ordersCreated.length,
      receivableOrders: ctx.receivableOrders.length,
    },
  };
}

module.exports = { assemble, buildContext, buildFunnel, buildStatusBreakdown, buildReconcile, KPI_IDS, STAGE_OF, STAGE_LABEL };
