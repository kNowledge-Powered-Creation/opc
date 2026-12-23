'use strict';
/**
 * 结算收费域：费用计算（收费单）、收款流水、账目对平结果、按订单/按时间段汇总。
 *
 * 金额口径：一律以「分」为整数在内部流转，对外展示时按元格式化；对平判据是差额为 0（分）。
 *
 * 对平模型（单笔）：
 *   应收 = 收费单 total（服务明细 + 交通通讯 − 优惠）
 *   实收 = 该订单全部有效收款流水之和（剔除已冲正的流水）
 *   差额 = 应收 − 实收
 *   对平 ⇔ 差额 = 0，且不存在「应入账未入账」的差异（例如已收款订单却查不到收款流水）
 *
 * 差异项必须携带可核验依据（difference.basis + evidence），据此给出差异原因与建议动作：
 *   NO_RECEIPT        已标记收款但无收款流水（手工改库/流水丢失）
 *   SHORT_PAYMENT     实收不足（差额为负方向：应收 > 实收）
 *   OVERPAYMENT       实收超出（含重复登记、客户多付）
 *   RECEIPT_WITHOUT_ORDER  有流水但订单不存在（历史数据迁移、串单）
 *   CANCELLED_WITH_RECEIPT 已取消订单仍有有效收款（应退款未退）
 *   DUPLICATE_RECEIPT 同一订单同一支付渠道同额收款登记两次
 *   MISSING_ORDER_ITEM 收费单无服务明细（费用未计算即登记收款）
 */
const contract = require('../../contract/status-contract');
const D = require('./domains');
const dataRule = require('../../contract/data_rule');

const PAID_STATES = Object.freeze([contract.STATUS.PAID, contract.STATUS.SETTLED]);
const RECEIVABLE_STATES = Object.freeze([
  contract.STATUS.ACCEPTED, contract.STATUS.IN_SERVICE, contract.STATUS.COMPLETED,
  contract.STATUS.PAID, contract.STATUS.SETTLED, contract.STATUS.CANCELLED,
]);

const DIFF_TYPE_LABEL = Object.freeze({
  NO_RECEIPT: '已收款但无收款记录',
  SHORT_PAYMENT: '实收不足',
  OVERPAYMENT: '实收超出',
  RECEIPT_WITHOUT_ORDER: '收款记录无对应订单',
  CANCELLED_WITH_RECEIPT: '取消订单仍有收款',
  DUPLICATE_RECEIPT: '同一订单重复收款',
  MISSING_ORDER_ITEM: '收费单缺少服务明细',
});

const DIFF_ACTION = Object.freeze({
  NO_RECEIPT: '补录收款流水并注明支付渠道；无法补录的走账目调整，冲减该笔应收',
  SHORT_PAYMENT: '向客户补收差额；若为让价，补录优惠并留存审批说明后重新对账',
  OVERPAYMENT: '核对是否重复登记；确认多付的，登记退款或冲正多余流水',
  RECEIPT_WITHOUT_ORDER: '核对收款日期与客户，补录对应订单；确属误记的冲正该流水',
  CANCELLED_WITH_RECEIPT: '登记退款并把原流水冲正；取消订单不应计入收入',
  DUPLICATE_RECEIPT: '保留一笔有效流水，冲正重复登记的一笔',
  MISSING_ORDER_ITEM: '补齐服务明细与服务价目后重新生成收费单',
});

const PAY_METHODS = Object.freeze(['微信', '支付宝', '线下转账', '现金', '其他']);

/** 账期：YYYY-MM（东八区） */
function periodOf(iso) {
  const t = new Date(new Date(iso).getTime() + 8 * 3600_000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`;
}

function dayOf(iso) {
  const t = new Date(new Date(iso).getTime() + 8 * 3600_000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}

function currentPeriod() {
  return periodOf(new Date().toISOString());
}

/** 可结账状态：IN_SERVICE 之后的服务已完成，才产生应收 */
function hasReceivable(order) {
  return RECEIVABLE_STATES.indexOf(order.status) !== -1;
}

/**
 * 收费单（费用计算结果的对外视图）：从订单品项与价目目录重算，与收款登记时的应收同源。
 */
function chargeSheet(order) {
  const lines = (order.charges && order.charges.lines) || [];
  const pick = (l) => ({ code: l.code, name: l.name, qty: l.qty, unit: l.unit, unitPrice: l.unitPrice, amount: l.amount });
  const items = lines.filter((l) => l.kind === 'service').map(pick);
  const fees = lines.filter((l) => l.kind === 'transport').map(pick);
  const addons = lines.filter((l) => l.kind === 'addon' || l.kind === 'discount').map(pick);
  const c = order.charges || {};
  const lineSum = lines.reduce((s, l) => s + Number(l.amount || 0), 0);
  return {
    orderId: order.id,
    orderNo: order.orderNo,
    customerId: order.customerId,
    customerName: order.customerName,
    escortId: order.escortId,
    escortName: order.escortName,
    items,
    fees,
    addons,
    transportFee: Number(c.transportFee || 0),
    transportFeeYuan: D.yuan(c.transportFee || 0),
    serviceTotal: Number(c.serviceTotal || 0),
    serviceTotalYuan: D.yuan(c.serviceTotal || 0),
    addonTotal: Number(c.addonTotal || 0),
    addonTotalYuan: D.yuan(c.addonTotal || 0),
    gross: Number(c.gross || 0),
    grossYuan: D.yuan(c.gross || 0),
    discount: Number(c.discount || 0),
    discountYuan: D.yuan(c.discount || 0),
    extraHours: Number(c.extraHours || 0),
    freeTransport: c.freeTransport === true,
    total: Number(c.subtotal || 0),
    totalYuan: D.yuan(c.subtotal || 0),
    lineSum,
    linesClosed: lineSum === Number(c.subtotal || 0),
    hours: Number(c.hours || 0),
    basis: '应收 = 服务品项目录价 × 数量 + 交通与通讯 22 元/单（可减免）+ 现场加时/加项 − 优惠（≤ 应收费 50%）；逐行金额之和等于合计',
  };
}

/**
 * 单笔对平。
 * @param {object} order 订单
 * @param {object[]} receipts 该订单全部收款流水（含冲正）
 * @returns {{orderId, orderNo, status, receivable, paid, diff, balanced, receiptsUsed, difference}}
 */
function reconcileOrder(order, receipts) {
  const effective = receipts.filter((r) => r.reversed !== true);
  const paid = effective.reduce((s, r) => s + Number(r.amount), 0);
  const receivable = order.charges ? Number(order.charges.subtotal) : 0;
  const diff = receivable - paid;
  const base = {
    orderId: order.id,
    orderNo: order.orderNo,
    customerId: order.customerId,
    customerName: order.customerName,
    escortId: order.escortId,
    status: order.status,
    statusLabel: contract.label(order.status),
    receivable,
    paid,
    diff,
    balanced: diff === 0,
    receiptsUsed: effective.map((r) => r.id),
    duplicates: [],
  };

  if (!hasReceivable(order) && [
    contract.STATUS.CREATED, contract.STATUS.ASSIGNED,
  ].indexOf(order.status) !== -1) {
    // 尚未提供服务的订单不产生应收；若已误收款，交由 OVERPAYMENT 命中
    if (paid === 0) return { ...base, applicable: false };
    return { ...base, applicable: true, balanced: false, difference: makeDifference('OVERPAYMENT', base, { note: '订单尚未进入服务，不应产生收款' }) };
  }

  if (order.status === contract.STATUS.CANCELLED && receipts.filter((r) => r.kind !== 'REFUND').length > 0
    && effective.filter((r) => r.kind !== 'REFUND').length > 0) {
    return {
      ...base,
      applicable: true,
      balanced: false,
      difference: makeDifference('CANCELLED_WITH_RECEIPT', base, {}),
    };
  }

  if (!order.charges || !Array.isArray(order.charges.lines) || !order.charges.lines.some((l) => l.kind === 'service')) {
    return { ...base, applicable: true, balanced: false, difference: makeDifference('MISSING_ORDER_ITEM', base, {}) };
  }

  if (PAID_STATES.indexOf(order.status) !== -1 && effective.length === 0) {
    return { ...base, applicable: true, balanced: false, difference: makeDifference('NO_RECEIPT', base, {}) };
  }

  // 重复登记：同订单、同渠道、同金额、同一时刻前后 5 秒内出现两笔有效流水
  const dup = findDuplicateReceipt(effective);
  if (dup) {
    return {
      ...base,
      applicable: true,
      balanced: false,
      duplicates: dup.ids,
      difference: makeDifference('DUPLICATE_RECEIPT', base, { receiptIds: dup.ids }),
    };
  }

  if (diff !== 0) {
    return {
      ...base,
      applicable: true,
      balanced: false,
      difference: makeDifference(diff > 0 ? 'SHORT_PAYMENT' : 'OVERPAYMENT', base, {}),
    };
  }
  return { ...base, applicable: true, balanced: true, difference: null };
}

function findDuplicateReceipt(effective) {
  const sorted = effective.slice().sort((a, b) => String(a.paidAt).localeCompare(String(b.paidAt)));
  for (let i = 1; i < sorted.length; i += 1) {
    const a = sorted[i - 1];
    const b = sorted[i];
    if (a.payMethod === b.payMethod && Number(a.amount) === Number(b.amount)
      && Math.abs(new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime()) <= 5000) {
      return { ids: [a.id, b.id] };
    }
  }
  return null;
}

/**
 * 差异项：类型 + 金额 + 逐字可核验的比对依据 + 处理建议。
 * basis 只陈述可复核的事实（数字、编号、时间），不做推断。
 */
function makeDifference(type, rec, extra) {
  const extraNote = extra && extra.note ? `；${extra.note}` : '';
  const receiptRef = extra && extra.receiptIds ? `涉及收款流水 ${extra.receiptIds.join('、')}` : '';
  const basisByType = {
    NO_RECEIPT: `订单 ${rec.orderNo} 当前状态为「${rec.statusLabel}」，应收 ${D.yuan(rec.receivable)} 元，有效收款流水 0 笔`,
    SHORT_PAYMENT: `订单 ${rec.orderNo} 应收 ${D.yuan(rec.receivable)} 元，有效收款 ${D.yuan(rec.paid)} 元，差额 ${D.yuan(rec.diff)} 元未收到`,
    OVERPAYMENT: `订单 ${rec.orderNo} 应收 ${D.yuan(rec.receivable)} 元，有效收款 ${D.yuan(rec.paid)} 元，超出 ${D.yuan(rec.diff < 0 ? -rec.diff : rec.paid - rec.receivable)} 元`,
    RECEIPT_WITHOUT_ORDER: `收款流水指向的订单 ${rec.orderNo || rec.orderId} 不存在`,
    CANCELLED_WITH_RECEIPT: `订单 ${rec.orderNo} 已取消，但仍有 ${D.yuan(rec.paid)} 元有效收款`,
    DUPLICATE_RECEIPT: `订单 ${rec.orderNo} 出现同渠道同额收款两笔（${receiptRef}）`,
    MISSING_ORDER_ITEM: `订单 ${rec.orderNo} 收费单无服务明细，无法计算应收`,
  };
  return {
    type,
    typeLabel: DIFF_TYPE_LABEL[type],
    amount: Math.abs(rec.diff || 0),
    amountYuan: D.yuan(Math.abs(rec.diff || 0)),
    direction: (rec.diff || 0) > 0 ? '应收大于实收' : (rec.diff || 0) < 0 ? '实收大于应收' : '差额为零但存在凭据缺失',
    basis: `${basisByType[type]}${receiptRef && type !== 'DUPLICATE_RECEIPT' ? `；${receiptRef}` : ''}${extraNote}`,
    action: DIFF_ACTION[type],
    orderId: rec.orderId,
    orderNo: rec.orderNo,
    status: rec.status,
    statusLabel: rec.statusLabel,
    receivable: rec.receivable,
    paid: rec.paid,
    diff: rec.diff,
    receiptIds: rec.receiptsUsed || [],
  };
}

/**
 * 全量对账：订单集合 + 收款流水 → 已对平清单、差异清单、纳账结果。
 * @param {object} input {orders, receipts, period?, now?}
 */
function reconcileAll({ orders, receipts, period, now }) {
  const createdAt = (now || new Date()).toISOString();
  const byOrder = new Map();
  for (const r of receipts) {
    if (period && r.businessPeriod !== period) continue;
    if (!byOrder.has(r.orderId)) byOrder.set(r.orderId, []);
    byOrder.get(r.orderId).push(r);
  }
  const orderIds = new Set(orders.map((o) => o.id));
  const items = [];
  const diffs = [];

  for (const o of orders) {
    if (period && periodOf(o.updatedAt || o.createdAt) !== period && !byOrder.has(o.id)) continue;
    const rec = reconcileOrder(o, byOrder.get(o.id) || []);
    if (rec.applicable === false) continue;
    items.push(rec);
    if (!rec.balanced) diffs.push(rec.difference);
  }

  // 流水指向不存在订单（含跨期迁移的单据）
  for (const [orderId, rs] of byOrder) {
    if (orderIds.has(orderId)) continue;
    const eff = rs.filter((r) => r.reversed !== true);
    if (!eff.length) continue;
    const paid = eff.reduce((s, r) => s + Number(r.amount), 0);
    const rec = {
      orderId, orderNo: eff[0].orderNo || null, customerName: eff[0].customerName || null,
      status: null, statusLabel: '订单不存在', receivable: 0, paid, diff: -paid, balanced: false, receiptsUsed: eff.map((r) => r.id),
    };
    items.push(rec);
    diffs.push(makeDifference('RECEIPT_WITHOUT_ORDER', rec, {}));
  }

  const balancedItems = items.filter((i) => i.balanced);
  const totals = {
    receivable: items.reduce((s, i) => s + (i.receivable || 0), 0),
    paid: items.reduce((s, i) => s + (i.paid || 0), 0),
    diff: items.reduce((s, i) => s + (i.diff || 0), 0),
  };
  const stat = {
    orders: items.length,
    balanced: balancedItems.length,
    differences: diffs.length,
    ...totals,
    balancedRate: items.length ? Number((balancedItems.length / items.length).toFixed(4)) : 1,
  };
  const result = {
    id: `RE-${createdAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${String(reconcileAll.counter = (reconcileAll.counter || 0) + 1).padStart(3, '0')}`,
    period: period || null,
    createdAt,
    status: diffs.length === 0 ? 'CLEAN' : 'DIFF',
    statusLabel: diffs.length === 0 ? '已对平' : `存在差异 ${diffs.length} 项`,
    stat,
    items,
    differences: diffs,
    ledger: {
      income: totals.paid,
      incomeYuan: D.yuan(totals.paid),
      writeOff: diffs.reduce((s, d) => s + (d.type === 'CANCELLED_WITH_RECEIPT' || d.type === 'RECEIPT_WITHOUT_ORDER' ? d.amount : 0), 0),
      note: diffs.length ? '纳账以有效收款流水为准；差异项不参与结清，待处理后再对账' : '收入与收款流水一致，可结账',
    },
  };
  return result;
}

/** 时间段汇总（日/月）：只有被承认的收款才计入收入（订单 PAID/SETTLED 且流水有效） */
function summarize({ orders, receipts, granularity = 'month', from, to }) {
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const bucket = (iso) => (granularity === 'day' ? dayOf(iso) : periodOf(iso));
  const rows = new Map();
  const inRange = (key) => (!from || key >= from) && (!to || key <= to);

  for (const r of receipts) {
    if (r.reversed === true) continue;
    const key = bucket(r.paidAt);
    if (!inRange(key)) continue;
    const o = orderById.get(r.orderId);
    const row = rows.get(key) || {
      key, receipts: 0, received: 0, refunded: 0, income: 0, orders: new Set(), byMethod: {},
    };
    row.receipts += 1;
    row.received += Number(r.amount);
    if (r.kind === 'REFUND') row.refunded += Number(r.amount);
    if (o && PAID_STATES.indexOf(o.status) !== -1) { row.income += Number(r.amount); row.orders.add(r.orderId); }
    row.byMethod[r.payMethod] = (row.byMethod[r.payMethod] || 0) + Number(r.amount);
    rows.set(key, row);
  }

  // 当月已提供服务但未登记收款的订单数（催收口径），只在订单时间段内统计
  const unreceived = new Map();
  for (const o of orders) {
    if (o.status !== contract.STATUS.COMPLETED) continue;
    const key = bucket(o.updatedAt || o.createdAt);
    if (!inRange(key)) continue;
    const has = receipts.some((r) => r.orderId === o.id && r.reversed !== true);
    if (!has) unreceived.set(key, (unreceived.get(key) || 0) + 1);
  }

  const series = [...rows.keys()].sort().map((k) => {
    const r = rows.get(k);
    return {
      key: k,
      receipts: r.receipts,
      received: r.received,
      receivedYuan: D.yuan(r.received),
      refunded: r.refunded,
      refundedYuan: D.yuan(r.refunded),
      income: r.income,
      incomeYuan: D.yuan(r.income),
      netReceivedYuan: D.yuan(r.received - r.refunded),
      orders: r.orders.size,
      unreceivedOrders: unreceived.get(k) || 0,
      byMethod: Object.keys(r.byMethod).reduce((acc, m) => { acc[m] = D.yuan(r.byMethod[m]); return acc; }, {}),
    };
  });
  const total = series.reduce((acc, r) => ({
    receipts: acc.receipts + r.receipts,
    received: acc.received + r.received,
    refunded: acc.refunded + r.refunded,
    income: acc.income + r.income,
    orders: acc.orders + r.orders,
    unreceivedOrders: acc.unreceivedOrders + r.unreceivedOrders,
  }), { receipts: 0, received: 0, refunded: 0, income: 0, orders: 0, unreceivedOrders: 0 });
  return {
    granularity,
    from: from || null,
    to: to || null,
    series,
    total: {
      ...total,
      receivedYuan: D.yuan(total.received),
      refundedYuan: D.yuan(total.refunded),
      incomeYuan: D.yuan(total.income),
      netReceivedYuan: D.yuan(total.received - total.refunded),
    },
  };
}

/** 计费口径：收费单 → 账目科目（仅做展示与导出，不产生第二次计算） */
function accountView({ orders, receipts, period }) {
  const rec = reconcileAll({ orders, receipts, period });
  const sheet = orders
    .filter((o) => hasReceivable(o) && (!period || periodOf(o.updatedAt || o.createdAt) === period))
    .map((o) => {
      const rs = receipts.filter((r) => r.orderId === o.id && r.reversed !== true);
      return {
        orderId: o.id,
        orderNo: o.orderNo,
        customerName: o.customerName,
        status: o.status,
        statusLabel: contract.label(o.status),
        receivableYuan: D.yuan(o.charges ? o.charges.subtotal : 0),
        paidYuan: D.yuan(rs.reduce((s, r) => s + Number(r.amount), 0)),
        receiptIds: rs.map((r) => r.id),
        reconcileType: (rec.items.find((i) => i.orderId === o.id) || {}).balanced === true ? 'BALANCED' : 'DIFF',
      };
    });
  return {
    period: period || null,
    state: rec.status === 'CLEAN' ? 'BALANCED' : 'DIFF',
    stateLabel: rec.status === 'CLEAN' ? '账目已对平' : '账目存在差异',
    stat: rec.stat,
    sheet,
    differences: rec.differences,
    reconcileId: rec.id,
  };
}

module.exports = {
  PAID_STATES,
  RECEIVABLE_STATES,
  DIFF_TYPE_LABEL,
  DIFF_ACTION,
  PAY_METHODS,
  periodOf,
  dayOf,
  currentPeriod,
  hasReceivable,
  chargeSheet,
  reconcileOrder,
  reconcileAll,
  summarize,
  accountView,
  makeDifference,
};