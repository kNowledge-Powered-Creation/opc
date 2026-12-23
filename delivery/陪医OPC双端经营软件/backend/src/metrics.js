'use strict';
/**
 * 经营统计口径的唯一实现（经营总览 / 数据统计 / 结算台 / 订单台 / 小程序摘要共用）。
 *
 * 口径要点（任一条被违反，tools/check-stats.js 的交叉校验即失败）：
 *   - 全部指标只从订单明细与收款流水聚合，不做任何手工补录；
 *   - 金额一律以「分」为整数在内部累加，出口转元（两位小数）；
 *   - 业务日期一律按东八区自然日切分，时间段起止含端；
 *   - 一张订单的全部指标落在其「下单日」（createdAt），因此逐日之和 = 时间段合计 = 全量合计；
 *   - 取消单不计入任何营收与单量指标，单独计数；
 *   - 应收 = 非取消订单收费单合计；实收 = 有效收款流水合计；差额 = 应收 − 实收；
 *   - 结清金额 = 已结清订单的实收；对平 ⇔ 全部可见订单差额为 0 且无差异项。
 *
 * 陪诊员成本（分成）不在订单上预置，按「结算约定成本率」单列：未登记率时成本记 0 并单独计数，不虚增。
 */
const contract = require('../../contract/status-contract');
const S = require('./settlement');

const TZ_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 24 * 3600_000;
const CANCELLED = contract.STATUS.CANCELLED;
const COMPLETED_STATES = [contract.STATUS.COMPLETED, contract.STATUS.PAID, contract.STATUS.SETTLED];
const REVENUE_STATES = [contract.STATUS.PAID, contract.STATUS.SETTLED];

function dayKey(iso) {
  const d = new Date(new Date(iso).getTime() + TZ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function parseDay(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || ''));
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - TZ_OFFSET_MS;
}

function round4(x) {
  return x === null ? null : Math.round(x * 10000) / 10000;
}

/** 时间段：缺省本月；起止不合法或超 366 天直接拒绝（由调用方转 400） */
function parseRange(from, to, now = new Date()) {
  const todayKey = dayKey(now.toISOString());
  const end = to ? parseDay(to) : parseDay(todayKey);
  const start = from ? parseDay(from) : parseDay(`${todayKey.slice(0, 7)}-01`);
  if (end === null || start === null) return { ok: false, reason: '日期格式须为 YYYY-MM-DD' };
  if (start > end) return { ok: false, reason: '起始日期不能晚于结束日期' };
  const days = Math.round((end - start) / DAY_MS) + 1;
  if (days > 366) return { ok: false, reason: '统计时间段最长 366 天' };
  return { ok: true, from: dayKey(new Date(start)), to: dayKey(new Date(end)), startMs: start, endMs: end + DAY_MS - 1, days };
}

function inRange(iso, range) {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return t >= range.startMs && t <= range.endMs;
}

/** 该订单是否落在统计期内（按创建日） */
function orderInRange(order, range) {
  return inRange(order.createdAt || order.updatedAt, range);
}

/** 单笔订单在统计口径上的归属 */
function measure(order, receipts) {
  const cancelled = order.status === CANCELLED;
  const settled = order.status === contract.STATUS.SETTLED;
  const paidState = !cancelled && REVENUE_STATES.indexOf(order.status) !== -1;
  const completed = !cancelled && COMPLETED_STATES.indexOf(order.status) !== -1;
  const rec = S.reconcileOrder(order, receipts || []);
  const applicable = rec.applicable !== false;
  const receivable = cancelled ? 0 : (applicable ? rec.receivable : 0);
  const paidAmount = cancelled ? 0 : (applicable ? rec.paid : 0);
  return {
    cancelled,
    settled,
    paidState,
    completed,
    receivable,
    paidAmount,
    settledAmount: settled ? paidAmount : 0,
    diff: receivable - paidAmount,
  };
}

function emptyBucket() {
  return {
    orderCount: 0,
    completedCount: 0,
    paidCount: 0,
    settledCount: 0,
    cancelledCount: 0,
    receivable: 0,
    income: 0,
    settledAmount: 0,
    diff: 0,
    conversionRate: null,
    avgOrderValue: null,
  };
}

function add(bucket, m) {
  // 单量口径：已取消单独计数，除此之外一律计入下单量（与「取消单不计营收」是两件事）
  bucket.orderCount += 1;
  bucket.cancelledCount += m.cancelled ? 1 : 0;
  bucket.completedCount += m.completed ? 1 : 0;
  bucket.paidCount += m.paidState ? 1 : 0;
  bucket.settledCount += m.settled ? 1 : 0;
  bucket.receivable += m.receivable;
  bucket.income += m.paidAmount;
  bucket.settledAmount += m.settledAmount;
  bucket.diff += m.diff;
  return bucket;
}

function finalize(bucket) {
  bucket.receivable = Math.round(bucket.receivable);
  bucket.income = Math.round(bucket.income);
  bucket.settledAmount = Math.round(bucket.settledAmount);
  bucket.diff = Math.round(bucket.diff);
  bucket.conversionRate = bucket.orderCount ? round4(bucket.completedCount / bucket.orderCount) : null;
  bucket.avgOrderValue = bucket.paidCount ? Math.round(bucket.income / bucket.paidCount) : null;
  return bucket;
}

/** 主聚合：时间段内的单量、应收、实收、结清与转化；逐日明细之和恒等于合计 */
function aggregatePeriod(orders, receipts, range) {
  const total = emptyBucket();
  const byDay = new Map();
  for (const o of orders) {
    if (!orderInRange(o, range)) continue;
    const m = measure(o, receipts.filter((r) => r.orderId === o.id));
    add(total, m);
    const day = dayKey(o.createdAt || o.updatedAt);
    if (!byDay.has(day)) byDay.set(day, emptyBucket());
    add(byDay.get(day), m);
  }
  finalize(total);
  const daily = [];
  for (let t = range.startMs; t <= range.endMs; t += DAY_MS) {
    const day = dayKey(new Date(t));
    const b = byDay.get(day) || emptyBucket();
    finalize(b);
    daily.push({ date: day, ...b });
  }
  return { total, daily, receipts };
}

/** 转化漏斗：下单 → 派单 → 陪诊完成 → 收款 → 结清（取消单各步均不计） */
function funnel(orders, range) {
  let orderCount = 0;
  let dispatched = 0;
  let completed = 0;
  let paid = 0;
  let settled = 0;
  for (const o of orders) {
    if (!orderInRange(o, range)) continue;
    if (o.status === CANCELLED) continue;
    orderCount += 1;
    if (o.escortId) dispatched += 1;
    if (COMPLETED_STATES.indexOf(o.status) !== -1) completed += 1;
    if (REVENUE_STATES.indexOf(o.status) !== -1) paid += 1;
    if (o.status === contract.STATUS.SETTLED) settled += 1;
  }
  const steps = [
    { key: 'order', label: '下单', count: orderCount },
    { key: 'dispatch', label: '已派单', count: dispatched },
    { key: 'visit', label: '陪诊完成', count: completed },
    { key: 'paid', label: '已收款', count: paid },
    { key: 'settled', label: '已结清', count: settled },
  ];
  return steps.map((s, i) => ({
    ...s,
    ofOrders: orderCount ? round4(s.count / orderCount) : null,
    ofPrev: i === 0 ? 1 : (steps[i - 1].count ? round4(s.count / steps[i - 1].count) : null),
  }));
}

/** 各环节汇总：同一时间段内，五个环节视图的同一指标必须逐字段相等 */
function stageSummary(orders, receipts, range) {
  const relevant = orders.filter((o) => orderInRange(o, range));
  // 各环节观察的是同一批订单，差异只在「推进到哪一步」：环节视图只决定展示哪几列，
  // 不再按状态二次挑单——否则「这单算不算某环节」会出现两套口径（金额用全量、单量用子集）。
  const views = [
    { key: 'lead', label: '获客', rows: relevant },
    { key: 'order', label: '下单', rows: relevant },
    { key: 'dispatch', label: '派单', rows: relevant },
    { key: 'visit', label: '陪诊执行', rows: relevant },
    { key: 'settlement', label: '结算收费', rows: relevant },
  ];
  return views.map((v) => {
    const b = emptyBucket();
    for (const o of v.rows) add(b, measure(o, receipts.filter((r) => r.orderId === o.id)));
    finalize(b);
    return { key: v.key, label: v.label, ...b };
  });
}

/** 维度下钻：渠道 / 陪诊员。合计必须回到同一口径 */
function groupBy(orders, receipts, range, field) {
  const map = new Map();
  for (const o of orders) {
    if (!orderInRange(o, range)) continue;
    const key = (field === 'escort' ? (o.escortName || '未派单') : (o[field] || '未标注'));
    if (!map.has(key)) map.set(key, emptyBucket());
    add(map.get(key), measure(o, receipts.filter((r) => r.orderId === o.id)));
  }
  return [...map.entries()]
    .map(([key, b]) => ({ key, ...finalize(b) }))
    .sort((a, b) => b.income - a.income || b.orderCount - a.orderCount || String(a.key).localeCompare(String(b.key)));
}

/** 资金核对：应收 − 实收 − 在办未收 = 0；实收 − 结清 = 已收未结 */
function settlementBalance(orders, receipts, range) {
  let receivable = 0;
  let income = 0;
  let settledAmount = 0;
  let outstanding = 0;
  for (const o of orders) {
    if (!orderInRange(o, range)) continue;
    const m = measure(o, receipts.filter((r) => r.orderId === o.id));
    if (m.cancelled) continue;
    receivable += m.receivable;
    income += m.paidAmount;
    settledAmount += m.settledAmount;
    if (!m.paidState && !m.settled) outstanding += m.receivable;
  }
  return {
    receivable,
    income,
    settledAmount,
    outstanding,
    unpaidAfterPaid: income - settledAmount,
    balanced: receivable - income - outstanding === 0,
  };
}

module.exports = {
  TZ_OFFSET_MS,
  dayKey,
  parseDay,
  parseRange,
  inRange,
  orderInRange,
  measure,
  aggregatePeriod,
  funnel,
  stageSummary,
  groupBy,
  settlementBalance,
  round4,
  emptyBucket,
};