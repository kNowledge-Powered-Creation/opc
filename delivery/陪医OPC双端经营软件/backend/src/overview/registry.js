'use strict';
/**
 * 指标注册表：指标口径的唯一来源。
 *
 * 经营总览、数据统计、订单/结算台、小程序端脚注全部从这里取「指标名 + 计算函数 + 口径说明」，
 * 任何一个视图都不允许自行写一套算式。新增指标 = 在 METRICS 里加一行，
 * 页面、接口、对拍脚本自动获得该指标。
 *
 * 每个指标：
 *   id       稳定编码（接口与前端键）
 *   name     中文名（页面展示）
 *   scope       归属经营环节
 *   permission  查看该指标所需权限点（与角色权限矩阵同一套编码）
 *   unit        展示单位
 *   precision   小数位
 *   value(ctx)  纯函数计算，ctx 为已归一的数据快照
 *   rule        口径一句话（页面 tooltip 与文档同源）
 *   formula     算式（可复算）
 */

const money = (cents) => Number((cents / 100).toFixed(2));
const div = (a, b) => (b === 0 ? null : a / b);
const round = (v, p) => (v === null || v === undefined ? null : Number(v.toFixed(p)));

const METRICS = [
  // ---------- 获客 ----------
  {
    id: 'lead.total',
    name: '线索总数',
    scope: '获客',
    permission: 'lead.view',
    unit: '条',
    precision: 0,
    rule: '统计期内 created 落在区间内的登记线索条数，已作废线索也计入（作废不计入转化）。',
    formula: 'count(leads where inRange(created))',
    value: (c) => c.leads.length,
  },
  {
    id: 'lead.converted',
    name: '线索转化数',
    scope: '获客',
    permission: 'lead.view',
    unit: '条',
    precision: 0,
    rule: '线索状态为已转客户的条数，按 convertedAt 落在统计期内计。',
    formula: 'count(leads where status=CONVERTED and inRange(convertedAt))',
    value: (c) => c.leads.filter((l) => l.status === 'CONVERTED' && inRange(l.convertedAt, c.range)).length,
  },
  {
    id: 'lead.conversionRate',
    name: '线索转化率',
    scope: '获客',
    permission: 'lead.view',
    unit: '%',
    precision: 1,
    rule: '统计期内转客户数 ÷ 统计期内登记线索数；分母为 0 时显示「—」而不是 0。转客户按转化时刻归期，因此可能出现大于 100%（上期登记的线索在本期转化）。',
    formula: 'lead.converted / lead.total * 100',
    value: (c) => {
      const total = c.leads.length;
      const conv = c.leads.filter((l) => l.status === 'CONVERTED' && inRange(l.convertedAt, c.range)).length;
      return round(div(conv, total) === null ? null : div(conv, total) * 100, 1);
    },
  },
  {
    id: 'lead.channelTop',
    name: '主要获客渠道',
    scope: '获客',
    permission: 'channel.view',
    unit: '渠道',
    precision: 0,
    rule: '统计期内线索数最多的渠道；线索数并列时按渠道名升序取第一个，结果与调用顺序无关。',
    formula: 'argmax(channel => count(leads))',
    value: (c) => {
      const by = groupCount(c.leads, (l) => l.channel);
      const rows = [...by.entries()]
        .map(([k, v]) => ({ channel: k, leads: v, conv: c.leads.filter((l) => l.channel === k && l.status === 'CONVERTED' && inRange(l.convertedAt, c.range)).length }))
        .sort((a, b) => b.leads - a.leads || a.channel.localeCompare(b.channel));
      return rows.length ? { channel: rows[0].channel, leads: rows[0].leads } : null;
    },
  },

  // ---------- 订单 ----------
  {
    id: 'order.created',
    name: '下单量',
    scope: '订单',
    permission: 'order.viewAll',
    unit: '单',
    precision: 0,
    rule: '统计期内创建的全部订单，含后续取消的单（下单行为发生即计）。',
    formula: 'count(orders where inRange(createdAt))',
    value: (c) => c.ordersCreated.length,
  },
  {
    id: 'order.effective',
    name: '有效订单数',
    scope: '订单',
    permission: 'order.viewAll',
    unit: '单',
    precision: 0,
    rule: '统计期内创建且当前状态不属于「待派单/已取消」的订单，即已进入履约的订单。',
    formula: 'count(orders where inRange(createdAt) and status in {DISPATCHED,ACCEPTED,IN_SERVICE,COMPLETED,SETTLED})',
    value: (c) => c.ordersCreated.filter((o) => EFFECTIVE.has(o.status)).length,
  },
  {
    id: 'order.dispatchRate',
    name: '派单率',
    scope: '订单',
    permission: 'order.viewAll',
    unit: '%',
    precision: 1,
    rule: '有效订单数 ÷ 新增订单数，衡量下单后能否及时派出。',
    formula: 'order.effective / order.created * 100',
    value: (c) => {
      const created = c.ordersCreated.length;
      const eff = c.ordersCreated.filter((o) => EFFECTIVE.has(o.status)).length;
      return round(div(eff, created) === null ? null : div(eff, created) * 100, 1);
    },
  },
  {
    id: 'order.inService',
    name: '在办订单数',
    scope: '订单',
    permission: 'order.viewAll',
    unit: '单',
    precision: 0,
    rule: '当前时点处于「已派单/已接单/陪诊中」的订单数，不受统计期限制（看的是此刻在手工作）。不含尚未派出与已取消的单。',
    formula: 'count(orders where status in {DISPATCHED,ACCEPTED,IN_SERVICE})',
    value: (c) => c.orders.filter((o) => IN_FLIGHT.has(o.status)).length,
  },
  {
    id: 'order.awaitSettle',
    name: '待结算订单数',
    scope: '订单',
    permission: 'order.viewAll',
    unit: '单',
    precision: 0,
    rule: '当前时点已完单但尚未结清的订单数（含收款差额未对平的单）。',
    formula: 'count(orders where status=COMPLETED)',
    value: (c) => c.orders.filter((o) => o.status === 'COMPLETED').length,
  },
  {
    id: 'order.cancelRate',
    name: '取消率',
    scope: '订单',
    permission: 'order.viewAll',
    unit: '%',
    precision: 1,
    rule: '统计期内创建且已取消的订单 ÷ 统计期内新增订单。',
    formula: 'count(orders where inRange(createdAt) and status=CANCELLED) / order.created * 100',
    value: (c) => {
      const created = c.ordersCreated.length;
      const cancelled = c.ordersCreated.filter((o) => o.status === 'CANCELLED').length;
      return round(div(cancelled, created) === null ? null : div(cancelled, created) * 100, 1);
    },
  },

  // ---------- 陪诊过程 ----------
  {
    id: 'visit.completion',
    name: '陪诊完成率',
    scope: '陪诊',
    permission: 'visit.view',
    unit: '%',
    precision: 1,
    rule: '统计期内预约就诊时间已过且未取消的订单中，已走到「已完单/已结算」的比例。',
    formula: 'count(orders where due and status in {COMPLETED,SETTLED}) / count(orders where due and status<>CANCELLED) * 100',
    value: (c) => {
      const due = c.ordersDue.filter((o) => o.status !== 'CANCELLED');
      const done = due.filter((o) => o.status === 'COMPLETED' || o.status === 'SETTLED');
      return round(div(done.length, due.length) === null ? null : div(done.length, due.length) * 100, 1);
    },
  },
  {
    id: 'visit.trailRate',
    name: '过程记录齐全率',
    scope: '陪诊',
    permission: 'visit.view',
    unit: '%',
    precision: 1,
    rule: '统计期内完成（已完单/已结算）的订单中，到院签到、服务小结、家属同步三项记录齐全的比例（缺项单在明细里标出）。',
    formula: 'count(records all present) / count(period completed) * 100',
    value: (c) => {
      const closed = c.completedOrders;
      const full = closed.filter((o) => recordGaps(o).length === 0);
      return round(div(full.length, closed.length) === null ? null : div(full.length, closed.length) * 100, 1);
    },
  },
  {
    id: 'visit.onTime',
    name: '准点到院率',
    scope: '陪诊',
    permission: 'visit.view',
    unit: '%',
    precision: 1,
    rule: '统计期内完成的订单中，到院签到与预约就诊时间相差不超过 30 分钟的比例。',
    formula: 'count(|checkinAt - appointmentAt| <= 30min) / count(period completed with checkinAt) * 100',
    value: (c) => {
      const withCheckin = c.completedOrders.filter((o) => o.checkinAt);
      const ok = withCheckin.filter((o) => Math.abs(new Date(o.checkinAt) - new Date(o.appointmentAt)) <= 30 * 60_000);
      return round(div(ok.length, withCheckin.length) === null ? null : div(ok.length, withCheckin.length) * 100, 1);
    },
  },

  // ---------- 收款 ----------
  {
    id: 'money.receivable',
    name: '应收合计',
    scope: '收款',
    permission: 'dashboard.viewFinance',
    unit: '元',
    precision: 2,
    rule: '统计期内完成（按完单时刻归期）的订单票面应收合计，取消单不计。',
    formula: 'sum(receivable where status in {COMPLETED,SETTLED})',
    value: (c) => money(c.receivableOrders.reduce((s, o) => s + o.receivable, 0)),
  },
  {
    id: 'money.received',
    name: '实收合计',
    scope: '收款',
    permission: 'dashboard.viewFinance',
    unit: '元',
    precision: 2,
    rule: '统计期内完成订单的实收合计：已结算单按应收全额，已完单按已登记收款额（未登记为 0）。',
    formula: 'sum(paid where status in {COMPLETED,SETTLED})',
    value: (c) => money(c.receivableOrders.reduce((s, o) => s + o.paid, 0)),
  },
  {
    id: 'money.diff',
    name: '应收差额',
    scope: '收款',
    permission: 'dashboard.viewFinance',
    unit: '元',
    precision: 2,
    rule: '应收 − 实收。>0 为少收（需补差），<0 为多收（需退还或冲抵）。',
    formula: 'money.receivable - money.received',
    value: (c) => {
      const r = c.receivableOrders.reduce((s, o) => s + o.receivable, 0);
      const p = c.receivableOrders.reduce((s, o) => s + o.paid, 0);
      return money(r - p);
    },
  },
  {
    id: 'money.diffOrders',
    name: '差额订单数',
    scope: '收款',
    permission: 'dashboard.viewFinance',
    unit: '单',
    precision: 0,
    rule: '实收与应收不一致的订单数，是「对平」这件事唯一需要人处理的清单长度。',
    formula: 'count(paid != receivable)',
    value: (c) => c.receivableOrders.filter((o) => o.paid !== o.receivable).length,
  },
  {
    id: 'money.reconcileRatio',
    name: '对平率',
    scope: '收款',
    permission: 'dashboard.viewFinance',
    unit: '%',
    precision: 1,
    rule: '实收与应收一致的订单 ÷ 已完单与已结算订单。',
    formula: '(1 - money.diffOrders / count(status in {COMPLETED,SETTLED})) * 100',
    value: (c) => {
      const n = c.receivableOrders.length;
      const bad = c.receivableOrders.filter((o) => o.paid !== o.receivable).length;
      return round(div(n - bad, n) === null ? null : div(n - bad, n) * 100, 1);
    },
  },
  {
    id: 'money.avgTicket',
    name: '单均实收',
    scope: '收款',
    permission: 'dashboard.viewFinance',
    unit: '元',
    precision: 2,
    rule: '实收金额 ÷ 产生收入的订单数。',
    formula: 'money.received / count(status in {COMPLETED,SETTLED})',
    value: (c) => {
      const n = c.receivableOrders.length;
      const p = c.receivableOrders.reduce((s, o) => s + o.paid, 0);
      return round(div(p, n) === null ? null : p / n / 100, 2);
    },
  },
  {
    id: 'money.commission',
    name: '陪诊员应结',
    scope: '收款',
    permission: 'settlement.settleCompanion',
    unit: '元',
    precision: 2,
    rule: '按各陪诊员结算比例对已入账单计提的应付合计，是经营者要付出的第二笔钱。',
    formula: 'sum(paid * companion.costRate where status in {COMPLETED,SETTLED})',
    value: (c) => money(Math.round(c.receivableOrders.reduce((s, o) => s + o.commission, 0))),
  },
  {
    id: 'money.netIn',
    name: '经营者净入',
    scope: '收款',
    permission: 'dashboard.viewFinance',
    unit: '元',
    precision: 2,
    rule: '实收金额 − 陪诊员应付；交通与通讯费视为已含在品项价内，不在本期另扣。',
    formula: 'money.received - money.commission',
    value: (c) => {
      const p = c.receivableOrders.reduce((s, o) => s + o.paid, 0);
      const cm = c.receivableOrders.reduce((s, o) => s + o.commission, 0);
      return money(Math.round(p - cm));
    },
  },
];

const EFFECTIVE = new Set(['DISPATCHED', 'ACCEPTED', 'IN_SERVICE', 'COMPLETED', 'SETTLED']);
const IN_FLIGHT = new Set(['DISPATCHED', 'ACCEPTED', 'IN_SERVICE']);

function inRange(iso, range) {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return t >= range.from && t <= range.to;
}

function groupCount(arr, keyFn) {
  const m = new Map();
  for (const x of arr) {
    const k = keyFn(x) || '未标注';
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

/** 过程记录缺项：到院签到 / 陪诊小结 / 家属同步。三项齐全才算记录完整。 */
function recordGaps(o) {
  const gaps = [];
  if (!o.checkinAt) gaps.push('checkinAt');
  if (!o.summary) gaps.push('summary');
  if (!o.familySyncedAt) gaps.push('familySyncedAt');
  return gaps;
}

const BY_ID = new Map(METRICS.map((m) => [m.id, m]));

function metric(id) {
  const m = BY_ID.get(id);
  if (!m) throw new Error(`未知指标：${id}`);
  return m;
}

/** 计算单个指标，返回 {id, name, value, unit, precision, scope, permission, rule, kpi} */
function compute(id, ctx, opts = {}) {
  const m = metric(id);
  const raw = m.value(ctx);
  const value = typeof raw === 'number' && m.precision !== null ? Number(raw.toFixed(m.precision)) : raw;
  return {
    id: m.id,
    name: m.name,
    scope: m.scope,
    permission: m.permission,
    unit: m.unit,
    precision: m.precision,
    value,
    rule: m.rule,
    formula: m.formula,
    kpi: !!opts.kpi,
  };
}

module.exports = { METRICS, BY_ID, metric, compute, recordGaps, inRange, groupCount, money, round, div, EFFECTIVE, IN_FLIGHT };
