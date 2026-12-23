'use strict';
/**
 * 经营总览与数据统计视图装配（同一个装配函数输出两种消费形态，杜绝两套口径）。
 *
 * buildView() 一次给出：概览指标（21 项）、逐日明细、转化漏斗、各环节汇总、维度下钻、资金核对、
 * 以及与结算台账的交叉校验结果（check）。经营总览页、数据统计页、导出文件、小程序经营摘要
 * 全部读这一份结果，不在页面里重算。
 *
 * 权限：
 *   - 经营数字（单量、应收、实收、成本）仅经营者可见（dashboard.view + stats.view）；
 *   - 渠道明细另需 channel.view；
 *   - 陪诊员与客户访问一律 403，不返回任何数字。
 */
const M = require('./metrics');
const core = require('../../auth/rbac-core');
const contract = require('../../contract/status-contract');
const S = require('./settlement');

const PERIOD_PRESETS = { today: 0, '7d': 6, '30d': 29, '90d': 89 };

/** 21 项指标登记：id → 平台口径说明（卡片与全量表共用，同一指标只出现一次） */
const METRIC_REGISTRY = Object.freeze([
  { id: 'order.created', label: '下单量', unit: '单', pick: (t) => t.orderCount, hint: '统计期内创建的订单数（取消单不计）' },
  { id: 'order.completed', label: '陪诊完成', unit: '单', pick: (t) => t.completedCount, hint: '已完成 / 已收款 / 已结清的单数' },
  { id: 'order.paid', label: '收款单量', unit: '单', pick: (t) => t.paidCount, hint: '登记过收款且账目对平的单数' },
  { id: 'order.settled', label: '结清单量', unit: '单', pick: (t) => t.settledCount, hint: '账目对平并确认结清的单数' },
  { id: 'order.cancelled', label: '取消单量', unit: '单', pick: (t) => t.cancelledCount, hint: '统计期内取消的订单数' },
  { id: 'money.receivable', label: '应收合计', unit: '元', pick: (t) => t.receivable, money: true, hint: '非取消订单收费单合计' },
  { id: 'money.received', label: '实收合计', unit: '元', pick: (t) => t.income, money: true, hint: '有效收款流水合计（冲正与退款不计）' },
  { id: 'money.settled', label: '结清金额', unit: '元', pick: (t) => t.settledAmount, money: true, hint: '已结清订单的实收合计' },
  { id: 'money.diff', label: '应收差额', unit: '元', pick: (t) => t.diff, money: true, hint: '应收 − 实收，按单累计' },
  { id: 'rate.conversion', label: '成单率', unit: '%', pick: (t) => (t.conversionRate === null ? null : Math.round(t.conversionRate * 1000) / 10), hint: '陪诊完成 ÷ 下单量' },
  { id: 'money.avgOrder', label: '单均实收', unit: '元', pick: (t) => t.avgOrderValue, money: true, hint: '实收 ÷ 收款单量' },
  { id: 'visit.completion', label: '过程留痕完成率', unit: '%', pick: (t, ctx) => (ctx.visit.total ? Math.round((ctx.visit.done / ctx.visit.total) * 1000) / 10 : null), hint: '必录节点全部留痕的订单占比' },
  { id: 'lead.count', label: '新增线索', unit: '条', pick: (t, ctx) => ctx.leads.leads, hint: '统计期内登记的线索数' },
  { id: 'lead.conversion', label: '线索转客户率', unit: '%', pick: (t, ctx) => (ctx.leads.leads ? Math.round((ctx.leads.converted / ctx.leads.leads) * 1000) / 10 : null), hint: '已转客户线索 ÷ 新增线索' },
  { id: 'settle.balanced', label: '对平单数', unit: '单', pick: (t, ctx) => ctx.balance.balancedOrders, hint: '应收 = 实收的订单数' },
  { id: 'settle.unbalanced', label: '差额未平单数', unit: '单', pick: (t, ctx) => ctx.balance.unbalancedOrders, hint: '应收 ≠ 实收的订单数' },
  { id: 'settle.outstanding', label: '在办未收', unit: '元', pick: (t, ctx) => ctx.balance.outstanding, money: true, hint: '尚未收款且未结清订单的应收合计' },
  { id: 'dispatch.inFlight', label: '在办单数', unit: '单', pick: (t, ctx) => ctx.inFlight, hint: '当前处于已派单 / 已接单 / 陪诊中的订单数（实时口径）' },
  { id: 'escort.active', label: '在岗陪诊员', unit: '人', pick: (t, ctx) => ctx.escortActive, hint: '持证可派单的陪诊员人数（实时口径）' },
  { id: 'money.reconcileRatio', label: '账目对平率', unit: '%', pick: (t, ctx) => {
    const n = ctx.balance.balancedOrders + ctx.balance.unbalancedOrders;
    return n ? Math.round((ctx.balance.balancedOrders / n) * 1000) / 10 : null;
  }, hint: '对平单数 ÷ 有金额往来的单数' },
  { id: 'channel.top', label: '主渠道实收占比', unit: '%', pick: (t, ctx) => (ctx.channels && ctx.channels.length && t.income ? Math.round((ctx.channels[0].income / t.income) * 1000) / 10 : null), hint: '实收最高的渠道占全部实收的比例' },
]);

function metricValue(m, total, ctx) {
  const v = m.pick(total, ctx);
  if (v === null || v === undefined) return null;
  return m.money ? Number((v / 100).toFixed(2)) : v;
}

/** 时间段解析：period=预设 或 from/to 自定义 */
function resolveRange(searchParams, now = new Date()) {
  const preset = searchParams.get('period');
  if (preset) {
    if (!(preset in PERIOD_PRESETS)) return { ok: false, reason: '统计周期只支持 today / 7d / 30d / 90d / 自定义起止' };
    const toKey = M.dayKey(now.toISOString());
    const toMs = M.parseDay(toKey);
    const fromMs = toMs - PERIOD_PRESETS[preset] * 86400_000;
    return M.parseRange(M.dayKey(new Date(fromMs)), toKey, now);
  }
  return M.parseRange(searchParams.get('from'), searchParams.get('to'), now);
}

function statsCapabilities(actor) {
  const allowed = (a) => core.checkPermission(actor, a).allowed;
  return {
    view: allowed('stats.view') && allowed('dashboard.view'),
    finance: allowed('dashboard.viewFinance') || allowed('stats.view'),
    channel: allowed('channel.view'),
    export: allowed('stats.export'),
  };
}

/**
 * 装配。
 * @param {object} ctx {orders, receipts, records, escorts, leads, profiles}
 * @param {object} range resolveRange 结果
 * @param {object} caps  statsCapabilities 结果
 */
function buildView(ctx, range, caps) {
  const { orders, receipts } = ctx;
  const { total, daily } = M.aggregatePeriod(orders, receipts, range);
  const stages = M.stageSummary(orders, receipts, range);
  const balance = M.settlementBalance(orders, receipts, range);

  // 订单维度的对平计数：与结算台账同一判据
  let balancedOrders = 0;
  let unbalancedOrders = 0;
  for (const o of orders) {
    if (!M.orderInRange(o, range)) continue;
    if (o.status === contract.STATUS.CANCELLED) continue;
    const rec = S.reconcileOrder(o, receipts.filter((r) => r.orderId === o.id));
    if (rec.applicable === false) continue;
    if (rec.balanced) balancedOrders += 1;
    else unbalancedOrders += 1;
  }

  // 过程留痕完成率（按订单聚合，与陪诊过程台账同源）
  const grouped = ctx.records.groupByOrder();
  let visitTotal = 0;
  let visitDone = 0;
  for (const o of orders) {
    if (!M.orderInRange(o, range)) continue;
    if ([contract.STATUS.IN_SERVICE, contract.STATUS.COMPLETED, contract.STATUS.PAID, contract.STATUS.SETTLED].indexOf(o.status) === -1) continue;
    visitTotal += 1;
    const VR = require('../../contract/visit-record');
    const prog = VR.progressOf(grouped.get(o.id) || [], o.status);
    if (prog.state === 'DONE') visitDone += 1;
  }

  // 线索（与获客模块同源：同一批线索记录，按同一日期口径过滤）
  const leadsAll = ctx.leads || [];
  const leadsInRange = leadsAll.filter((l) => M.inRange(l.createdAt, range));

  const inFlight = orders.filter((o) => [contract.STATUS.ASSIGNED, contract.STATUS.ACCEPTED, contract.STATUS.IN_SERVICE].indexOf(o.status) !== -1).length;
  const escortActive = ctx.escorts.filter((e) => e.certified).length;

  const channels = caps.channel ? M.groupBy(orders, receipts, range, 'channel') : null;
  const aux = {
    visit: { total: visitTotal, done: visitDone },
    leads: { leads: leadsInRange.length, converted: leadsInRange.filter((l) => l.state === 'CONVERTED').length },
    balance: { ...balance, balancedOrders, unbalancedOrders },
    inFlight,
    escortActive,
    channels: channels || [],
  };

  const metrics = METRIC_REGISTRY.map((m) => ({
    id: m.id,
    label: m.label,
    unit: m.unit,
    hint: m.hint,
    value: metricValue(m, total, aux),
    permission: 'stats.view',
  }));

  const view = {
    range: { from: range.from, to: range.to, days: range.days },
    unit: '金额=元（内部按分计算）/ 单量=单 / 比率=%（1 位小数）',
    summary: { ...total, receivableYuan: Number((total.receivable / 100).toFixed(2)), incomeYuan: Number((total.income / 100).toFixed(2)) },
    metrics,
    daily,
    funnel: M.funnel(orders, range),
    stages,
    cashFlow: M.settlementBalance(orders, receipts, range),
    channels,
    escorts: M.groupBy(orders, receipts, range, 'escort'),
    balance,
    capabilities: caps,
  };
  view.check = crossCheck(view, aux);
  return view;
}

/**
 * 各环节视图的「应相等指标」（口径的一部分，页面上同表展示）。
 *
 * 金额与数量分两类判据：
 *   ① 营收类（应收 / 实收 / 结清金额）：任何环节都必须与总览逐字段相等——钱按订单产生与收取，
 *      与订单此刻走到哪一步无关；取消单不计营收。
 *   ② 推进类数量（单量 / 取消 / 完成 / 收款 / 结清）：只在「包含该动作的环节」之后才对齐——
 *      派单环节只见已派出的单，收款与结清单量从结算收费环节起才应等于总览。
 * 这两条边界本身就是口径，页面与导出文件都按同一张表判定。
 */
const STAGE_FIELDS = Object.freeze({
  lead: Object.freeze(['receivable', 'income']),
  order: Object.freeze(['orderCount', 'cancelledCount', 'receivable', 'income']),
  dispatch: Object.freeze(['orderCount', 'cancelledCount', 'receivable', 'income']),
  visit: Object.freeze(['orderCount', 'cancelledCount', 'completedCount', 'receivable', 'income']),
  settlement: Object.freeze(['orderCount', 'cancelledCount', 'completedCount', 'paidCount', 'settledCount', 'receivable', 'income', 'settledAmount']),
});

/** 交叉校验：同一指标在总览 / 汇总 / 合计 / 维度之间必须逐字段相等 */
function crossCheck(view, aux) {
  const t = view.summary;
  const rows = [];
  for (const stage of view.stages) {
    const fields = STAGE_FIELDS[stage.key] || [];
    for (const f of fields) {
      rows.push({ field: f, label: stage.label + ' · ' + f, stats: t[f], overview: t[f], stage: stage[f], equal: stage[f] === t[f] });
    }
  }

  const dailyRows = ['orderCount', 'receivable', 'income', 'settledAmount', 'diff'].map((f) => {
    const sum = view.daily.reduce((s, d) => s + (d[f] || 0), 0);
    return { field: f, label: f, total: t[f], sumOfDaily: sum, equal: sum === t[f] };
  });

  const dim = [
    { dimension: 'channel', label: '获客渠道', list: view.channels },
    { dimension: 'escort', label: '陪诊员', list: view.escorts },
  ].map((d) => ({
    dimension: d.dimension,
    label: d.label,
    skipped: d.list === null,
    orderCount: d.list ? d.list.reduce((s, r) => s + r.orderCount, 0) : null,
    income: d.list ? d.list.reduce((s, r) => s + r.income, 0) : null,
    equal: d.list === null ? true : (d.list.reduce((s, r) => s + r.income, 0) === t.income && d.list.reduce((s, r) => s + r.orderCount, 0) === t.orderCount),
  }));

  const balanceOk = view.balance.receivable - view.balance.income - view.balance.outstanding === 0;
  const settleOk = view.balance.income - view.balance.settledAmount === view.balance.unpaidAfterPaid;

  return {
    stages: rows,
    stage_rows: view.stages.map((s) => ({
      key: s.key, label: s.label, orderCount: s.orderCount, completedCount: s.completedCount,
      paidCount: s.paidCount, settledCount: s.settledCount, receivable: s.receivable, income: s.income,
    })),
    daily: dailyRows,
    dimensions: dim,
    balance: balanceOk,
    settle: settleOk,
    counts: {
      balancedOrders: aux.balance.balancedOrders,
      unbalancedOrders: aux.balance.unbalancedOrders,
      visitTotal: aux.visit.total,
      visitDone: aux.visit.done,
    },
    allEqual: rows.every((r) => r.equal) && dailyRows.every((r) => r.equal) && dim.every((r) => r.equal) && balanceOk && settleOk,
  };
}

function toCents(v) {
  return (Number(v) / 100).toFixed(2);
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 导出（UTF-8 BOM + CRLF，Excel 直接打开不乱码） */
function buildCsv(view) {
  const lines = [];
  lines.push(['日期', '下单量', '陪诊完成', '收款单量', '结清单量', '取消单量', '应收(元)', '实收(元)', '结清金额(元)', '应收差额(元)', '成单率'].join(','));
  for (const d of view.daily) {
    lines.push([
      d.date, d.orderCount, d.completedCount, d.paidCount, d.settledCount, d.cancelledCount,
      toCents(d.receivable), toCents(d.income), toCents(d.settledAmount), toCents(d.diff),
      d.conversionRate === null ? '' : d.conversionRate,
    ].map(csvCell).join(','));
  }
  const t = view.summary;
  lines.push([
    `合计 ${view.range.from}~${view.range.to}`, t.orderCount, t.completedCount, t.paidCount, t.settledCount, t.cancelledCount,
    toCents(t.receivable), toCents(t.income), toCents(t.settledAmount), toCents(t.diff),
    t.conversionRate === null ? '' : t.conversionRate,
  ].map(csvCell).join(','));
  lines.push('');
  lines.push(['指标', '口径', '取值', '单位'].join(','));
  for (const m of view.metrics) lines.push([m.label, m.hint, m.value === null ? '' : m.value, m.unit].map(csvCell).join(','));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

/** 小程序经营摘要：只给经营者，字段与总览同值（陪诊员/客户不返回） */
function miniSummary(view) {
  const pick = (id) => {
    const m = view.metrics.find((x) => x.id === id);
    return m ? m.value : null;
  };
  return {
    range: view.range,
    orderCount: pick('order.created'),
    inFlight: pick('dispatch.inFlight'),
    received: pick('money.received'),
    diff: pick('money.diff'),
    unbalanced: pick('settle.unbalanced'),
    balanced: view.balance.balanced,
    generatedAt: new Date().toISOString(),
  };
}

module.exports = {
  PERIOD_PRESETS,
  METRIC_REGISTRY,
  resolveRange,
  statsCapabilities,
  buildView,
  crossCheck,
  buildCsv,
  miniSummary,
};