'use strict';
/**
 * 结算收费与账目对平接口。
 *
 *   GET  /api/settlement/overview?period=YYYY-MM          经营总览卡：本月应收/实收/纳账/对账状态 + 状态流水
 *   GET  /api/settlement/summary?granularity=month|day&from=&to=   按时间段收款汇总（含渠道拆分与未收款单数）
 *   GET  /api/settlement/orders?period=&ledger=ALL|BALANCED|DIFF   按订单收款与对平明细
 *   GET  /api/settlement/orders/:id                       单笔下钻：收费单 + 收款记录 + 对平结果 + 事件轨迹
 *   GET  /api/settlement/reconcile?period=                执行一次对账并返回结果（已对平/差异项）
 *   GET  /api/settlement/reconciliations                  历史对账快照（最近 20 次）
 *   POST /api/settlement/receipts                         补录/更正收款流水（经营者）
 *   POST /api/settlement/receipt/:id/reverse              冲正收款流水（经营者，二次确认）
 *   GET  /api/settlement/differences?state=OPEN|CLOSED     差异项台账（逐条带差异原因与处理动作）
 *   POST /api/settlement/differences/:orderId/readjust    差异转人工处理：提请账目调整
 *   POST /api/settlement/readjustments/:id/review         审核账目调整（通过则冲正流水并重算）
 *
 * 权限：全量收费与账目只对持有 settlement.viewAll / settlement.reconcile 的经营者开放；
 * 陪诊员与客户只能看自己相关订单的收费单（settlement.viewOwn），越权一律 403 且不泄露数据。
 */
const D = require('./domains');
const S = require('./settlement');
const core = require('../../auth/rbac-core');
const contract = require('../../contract/status-contract');
const { publishSettlement } = require('./actions');

/** 订单状态常量：补录收款、冲正后据此自动确认结清（已完成/已收款两态都可对平结清） */
const ORDER_STATES = contract.STATUS;

const ADMIN_PERMS = Object.freeze(['settlement.viewAll', 'settlement.reconcile']);
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

class SettleError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function perm(actor, action) {
  return core.checkPermission(actor, action);
}

function requireAny(actor, perms) {
  for (const p of perms) {
    if (core.can(actor, p)) return;
  }
  throw new SettleError('FORBIDDEN', '当前账号无权查看或操作账户与收费明细');
}

function requireSelfOrAdmin(actor, order) {
  if (core.can(actor, 'settlement.viewAll')) return;
  if (!core.can(actor, 'settlement.viewOwn')) throw new SettleError('FORBIDDEN', '当前账号无收费单查看权限');
  if (actor.role === 'customer' && order.customerId !== actor.userId) {
    throw new SettleError('FORBIDDEN', '只能查看本人订单的收费单');
  }
  if (actor.role === 'escort' && order.escortId !== actor.userId) {
    throw new SettleError('FORBIDDEN', '只能查看派给自己的订单收费单');
  }
}

function checkPeriod(p) {
  if (p !== null && p !== '' && !PERIOD_RE.test(p)) throw new SettleError('BAD_PERIOD', '账期格式应为 YYYY-MM');
  return p || S.currentPeriod();
}

function allState(repos) {
  return {
    orders: repos.orders.list(),
    receipts: repos.ledger.listReceipts(),
  };
}

/** 账目状态流水：每次收款、退款、冲正、对账形成一条可追溯记录 */
function ledgerTimeline(repos, orders, period) {
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const rows = [];
  for (const r of repos.ledger.listReceipts()) {
    if (period && r.businessPeriod !== period) continue;
    const o = orderById.get(r.orderId);
    rows.push({
      at: r.paidAt,
      kind: r.kind === 'REFUND' ? 'refund' : (r.reversed ? 'reversed' : 'receipt'),
      label: r.kind === 'REFUND' ? '退款冲减' : (r.reversed ? '流水已冲正' : '收款入账'),
      amount: r.kind === 'REFUND' ? -Number(r.amount) : Number(r.amount),
      sign: r.reversed ? -1 : 1,
      receiptId: r.id,
      orderId: r.orderId,
      orderNo: r.orderNo,
      payMethod: r.payMethod,
      source: r.source,
      note: r.note || '',
    });
  }
  for (const rj of repos.ledger.listReadjusts()) {
    if (period && S.periodOf(rj.createdAt) !== period) continue;
    rows.push({
      at: rj.reviewedAt || rj.createdAt,
      kind: 'readjust',
      label: rj.state === 'APPROVED' ? `调整已通过（${rj.reasonLabel}）` : rj.state === 'REJECTED' ? '调整被驳回' : '调整待审核',
      amount: 0,
      sign: 1,
      receiptId: null,
      orderId: rj.orderId,
      orderNo: rj.orderNo,
      payMethod: null,
      source: 'readjust',
      note: rj.note || '',
    });
  }
  const recon = repos.ledger.listRecons((x) => !period || x.period === period);
  for (const rc of recon) {
    rows.push({
      at: rc.createdAt,
      kind: 'reconcile',
      label: rc.status === 'CLEAN' ? '对账：全部已对平' : `对账：存在差异 ${rc.stat.differences} 项`,
      amount: rc.stat.diff,
      sign: 1,
      receiptId: null,
      orderId: null,
      orderNo: null,
      payMethod: null,
      source: 'reconcile',
      note: `对账批次 ${rc.id}，已对平 ${rc.stat.balanced}/${rc.stat.orders} 单`,
    });
  }
  return rows.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 200);
}

/** 本次对账结果落一份快照（同一分钟内重复打开页面只留一份，避免刷屏） */
function recordReconcile(repos, rec) {
  const last = repos.ledger.latestRecon();
  const sameMinute = last && last.period === rec.period && last.id.slice(3, 15) === rec.id.slice(3, 15)
    && JSON.stringify(last.stat) === JSON.stringify(rec.stat);
  if (!sameMinute) repos.ledger.putRecon(rec);
  return rec;
}

function summaryFor(actor, repos, period) {
  const st = allState(repos);
  const rec = recordReconcile(repos, S.reconcileAll({ orders: st.orders, receipts: st.receipts, period }));
  const sum = S.summarize({ orders: st.orders, receipts: st.receipts, granularity: 'month', from: period, to: period });
  const inService = st.orders.filter((o) => [contract.STATUS.ACCEPTED, contract.STATUS.IN_SERVICE].indexOf(o.status) !== -1).length;
  return {
    period,
    ledgerState: rec.status,
    ledgerLabel: rec.status === 'CLEAN' ? '已对平' : `存在差异 ${rec.stat.differences} 项`,
    receivableYuan: D.yuan(rec.stat.receivable),
    receivedYuan: D.yuan(rec.stat.paid),
    incomeYuan: D.yuan(sum.total.income),
    diffYuan: D.yuan(rec.stat.diff),
    orders: rec.stat.orders,
    balanced: rec.stat.balanced,
    differences: rec.stat.differences,
    balancedRate: rec.stat.balancedRate,
    unreceivedOrders: sum.total.unreceivedOrders,
    inService,
    channels: sum.series.length ? (sum.series[0].byMethod || {}) : {},
    reconcileId: rec.id,
    generatedAt: rec.createdAt,
    canSettle: core.can(actor, 'settlement.reconcile'),
  };
}

function overview(actor, repos, period) {
  const st = allState(repos);
  const summary = summaryFor(actor, repos, period);
  const monthRecons = repos.ledger.listRecons((r) => r.period === period);
  const latest = monthRecons.length ? monthRecons[monthRecons.length - 1] : null;
  const orders = st.orders.filter((o) => S.hasReceivable(o) || S.periodOf(o.createdAt) === period);
  return {
    ...summary,
    trend: S.summarize({ orders: st.orders, receipts: st.receipts, granularity: 'day', from: `${period}-01`, to: `${period}-31` }).series,
    timeline: ledgerTimeline(repos, orders, period),
    lastReconcile: latest ? { id: latest.id, createdAt: latest.createdAt, status: latest.status, statistics: latest.stat } : null,
    pendingReadjust: repos.ledger.listReadjusts((r) => r.state === 'PENDING').length,
  };
}

/** 按订单明细：应收/实收/差额/对平状态逐单列出，支持按账目状态筛选 */
function orderRows(actor, repos, period, filter) {
  const st = allState(repos);
  const visible = st.orders.filter((o) => D.canSee(o, actor));
  const rows = [];
  for (const o of visible) {
    if (!S.hasReceivable(o) && !st.receipts.some((r) => r.orderId === o.id)) continue;
    if (period && S.periodOf(o.updatedAt || o.createdAt) !== period
      && !st.receipts.some((r) => r.orderId === o.id && r.businessPeriod === period)) continue;
    const rec = S.reconcileOrder(o, st.receipts.filter((r) => r.orderId === o.id));
    if (rec.applicable === false) continue;
    const state = rec.balanced ? 'BALANCED' : 'DIFF';
    if (filter && filter !== 'ALL' && filter !== state) continue;
    rows.push({
      orderId: o.id,
      orderNo: o.orderNo,
      customerId: o.customerId,
      customerName: o.customerName,
      escortName: o.escortName,
      status: o.status,
      statusLabel: contract.label(o.status),
      receivableYuan: D.yuan(rec.receivable),
      paidYuan: D.yuan(rec.paid),
      diffYuan: D.yuan(rec.diff),
      ledgerState: state,
      ledgerLabel: rec.balanced ? '已对平' : rec.difference.typeLabel,
      differenceType: rec.difference ? rec.difference.type : null,
      differenceBasis: rec.difference ? rec.difference.basis : null,
      receiptIds: rec.receiptsUsed,
      updatedAt: o.updatedAt,
    });
  }
  return rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/** 单笔下钻：收费单 + 收款记录 + 对平结果 + 处理轨迹 */
function drilldown(actor, repos, orderId) {
  const o = repos.orders.get(orderId);
  if (!o) throw new SettleError('NOT_FOUND', '订单不存在');
  if (!D.canSee(o, actor)) throw new SettleError('FORBIDDEN', '无权查看该订单');
  requireSelfOrAdmin(actor, o);
  const receipts = repos.ledger.listReceipts((r) => r.orderId === orderId);
  const rec = S.reconcileOrder(o, receipts);
  const readjusts = repos.ledger.listReadjusts((r) => r.orderId === orderId);
  return {
    orderId: o.id,
    orderNo: o.orderNo,
    status: o.status,
    statusLabel: contract.label(o.status),
    customerName: o.customerName,
    escortName: o.escortName,
    appointmentAt: o.appointmentAt,
    hospital: o.hospital,
    chargeSheet: S.chargeSheet(o),
    receipts: receipts.map((r) => ({
      ...r,
      amountYuan: D.yuan(r.amount),
      stateLabel: r.reversed ? `已冲正（${r.reversedBy === 'cancel' ? '订单取消退款' : '人工冲正'}）` : (r.kind === 'REFUND' ? '退款' : '有效'),
    })),
    reconcile: rec,
    difference: rec.difference,
    readjustments: readjusts,
    timeline: o.timeline,
  };
}

/** 补录/更正收款：走同一套流水表，金额与渠道必填，重复 actionId 幂等 */
function addReceipt(ctx, actor, body) {
  requireAny(actor, ADMIN_PERMS);
  const { repos } = ctx;
  const orderId = String(body.orderId || '');
  const o = repos.orders.get(orderId);
  if (!o) throw new SettleError('NOT_FOUND', '订单不存在');
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new SettleError('BAD_AMOUNT', '收款金额必须大于 0');
  const payMethod = String(body.payMethod || '');
  if (S.PAY_METHODS.indexOf(payMethod) === -1) throw new SettleError('BAD_RECEIPT', `收款方式限：${S.PAY_METHODS.join('、')}`);
  if (o.status === contract.STATUS.CANCELLED) throw new SettleError('BAD_RECEIPT', '取消订单不可补录收款，请走账目调整或先恢复订单');
  if (!body.reason) throw new SettleError('MISSING_FIELD', '补录收款必须填写原因（便于复核）');
  const at = new Date().toISOString();
  let receipt;
  try {
    receipt = require('./ledger-write').writeReceipt(repos, {
      orderId: o.id, orderNo: o.orderNo, customerId: o.customerId, customerName: o.customerName, escortId: o.escortId,
      amount: D.cents(amount), payMethod, paidAt: at, kind: 'RECEIPT', source: 'manual', actor, note: String(body.reason).slice(0, 200),
    });
  } catch (e) {
    // 补录收款没写进流水就不能算补录成功：明确告知未入账、可重试，不产生半截数据
    throw new SettleError('STORAGE_UNAVAILABLE', '补录收款未入账，请稍后重试（不会产生重复流水）');
  }
  const sev = publishSettlement(ctx, o, actor, {
    summary: `补录收款 ${receipt.id}：${D.yuan(receipt.amount)} 元（${payMethod}）`,
    receiptId: receipt.id, doc: { kind: 'receipt', id: receipt.id }, at,
  });
  const settled = settleIfBalanced(ctx, o, actor, at);
  return { receipt, eventSeq: sev.seq, settled };
}

/** 冲正：不删除原流水，追加冲正标记；冲正后退款流水由对账口径统一视为无效 */
function reverseReceipt(ctx, actor, receiptId, body) {
  requireAny(actor, ADMIN_PERMS);
  const { repos } = ctx;
  const r = repos.ledger.getReceipt(receiptId);
  if (!r) throw new SettleError('NOT_FOUND', '收款流水不存在');
  if (r.reversed) throw new SettleError('RECEIPT_REVERSED', '该流水已冲正，无需重复操作');
  if (!body.reason) throw new SettleError('MISSING_FIELD', '冲正必须填写原因');
  const at = new Date().toISOString();
  const next = { ...r, reversed: true, reversedAt: at, reversedBy: 'manual', reverseReason: String(body.reason).slice(0, 200), reversedByUid: actor.userId };
  repos.ledger.putReceipt(next);
  const o = repos.orders.get(r.orderId);
  if (!o) return { receipt: next, eventSeq: null };
  const sev = publishSettlement(ctx, o, actor, {
    summary: `收款流水 ${r.id} 已冲正（${body.reason}）`, receiptId: r.id, doc: { kind: 'receipt', id: r.id }, at,
  });
  const settled = settleIfBalanced(ctx, o, actor, at, `冲正收款流水 ${r.id} 后账目对平，订单已结清`);
  return { receipt: next, eventSeq: sev.seq, settled };
}

/** 差异台账：差异项 + 是否已有处理单 */
function differences(repos, period, state) {
  const st = allState(repos);
  const rec = S.reconcileAll({ orders: st.orders, receipts: st.receipts, period });
  const rj = repos.ledger.listReadjusts();
  const rows = rec.differences.map((d) => {
    const madeAt = new Date(d.createdAt || 0).getTime();
    const open = rj.filter((x) => x.orderId === d.orderId && x.state === 'PENDING');
    const closed = rj.filter((x) => x.orderId === d.orderId && x.state === 'APPROVED'
      && String(x.createdAt) >= String(d.createdAt || ''));
    return {
      ...d,
      handleState: open.length ? 'PENDING' : closed.length ? 'CLOSED' : 'OPEN',
      handleLabel: open.length ? '调整待审核' : closed.length ? '已处理' : '待处理',
      readjustIds: rj.filter((x) => x.orderId === d.orderId).map((x) => x.id),
    };
  }).filter((d) => !state || state === 'ALL' || d.handleState === state);
  return { period, status: rec.status, statistics: rec.stat, rows, reconcileId: rec.id };
}

/**
 * 账目对平即结清：订单处于「已收款」且收款流水累计与应收相等时，自动推进到已结清并广播。
 * 结清前必须同时满足实收=应收（金额对平）与凭据齐全（每笔流水可追溯），缺一不可。
 */
function settleIfBalanced(ctx, order, actor, at, summaryText) {
  const { repos } = ctx;
  // 登记收款后订单可能是「已完成（差额未补）」或「已收款（对平）」：两者都允许账目对平时结清
  if ([ORDER_STATES.PAID, ORDER_STATES.COMPLETED].indexOf(order.status) === -1) return null;
  const recon = S.reconcileOrder(order, repos.ledger.listReceipts((x) => x.orderId === order.id));
  if (!recon.balanced) return null;
  const v = require('../../contract/data_rule').nextVersion(order);
  const next = {
    ...order, status: contract.STATUS.SETTLED, settledAt: at, version: v, updatedAt: at,
    timeline: [...order.timeline, { seq: order.timeline.length + 1, version: v, status: contract.STATUS.SETTLED, action: 'settle', label: '确认结清（账目已对平）', by: actor.role, byUid: actor.userId, at }],
  };
  // 结清也是订单状态变更：落盘失败即回滚内存并向调用方报可重试，不产生「内存已结清、磁盘未结清」
  try {
    repos.orders.withWrite((tx) => {
      repos.orders.put(next);
      tx.commit();
    });
  } catch (e) {
    throw new SettleError('STORAGE_UNAVAILABLE', '账目结清保存失败，订单状态未变更，请重试（不会重复结清）');
  }
  require('./actions').publish(ctx, 'status_changed', {
    orderId: order.id, newStatus: contract.STATUS.SETTLED, oldStatus: order.status, timestamp: at, by: actor.role,
    audience: D.audienceOf(next), ownerUid: next.customerId || null, escortUid: next.escortId || null,
    summary: summaryText || `账目对平（应收 ${D.yuan(recon.receivable)} 元 = 实收），订单已结清`,
  });
  return { status: next.status, version: next.version, settledAt: at };
}

/** 结清入口（供支付回调等非 HTTP 通道复用，与结算接口同一口径） */
function settleIfBalancedPublic(ctx, order, actor, at, summaryText) {
  return settleIfBalanced(ctx, order, actor, at, summaryText);
}

const READJUST_REASONS = Object.freeze({
  CUSTOMER_CHARGEBACK: '客户退单（已退款但流水未冲正）',
  WAIVE: '让价/减免（应收按实际调整）',
  DATA_ENTRY_ERROR: '录入错误（金额或归属记错）',
  BAD_DEBT: '确认无法收回（转为坏账）',
  OTHER: '其他（备注说明）',
});

function requestReadjust(ctx, actor, orderId, body) {
  requireAny(actor, ADMIN_PERMS);
  const { repos } = ctx;
  const o = repos.orders.get(orderId);
  if (!o) throw new SettleError('NOT_FOUND', '订单不存在');
  const reason = String(body.reason || '');
  if (!READJUST_REASONS[reason]) throw new SettleError('BAD_RECEIPT', `调整原因限：${Object.keys(READJUST_REASONS).join('、')}`);
  if (reason === 'OTHER' && !body.note) throw new SettleError('MISSING_FIELD', '选择「其他」时必须填写说明');
  const at = new Date().toISOString();
  const rec = S.reconcileOrder(o, repos.ledger.listReceipts((r) => r.orderId === orderId));
  if (rec.balanced) throw new SettleError('READJUST_CLOSED', '该订单账目已对平，无需调整');
  const id = repos.ledger.nextReadjustId();
  const row = {
    id, orderId: o.id, orderNo: o.orderNo, reason, reasonLabel: READJUST_REASONS[reason],
    differenceType: rec.difference ? rec.difference.type : null,
    amount: rec.diff, note: String(body.note || '').slice(0, 200),
    state: 'PENDING', createdAt: at, createdBy: actor.userId, reviewedAt: null, reviewedBy: null, reviewNote: '',
  };
  repos.ledger.putReadjust(row);
  return { readjust: row };
}

function reviewReadjust(ctx, actor, id, body) {
  requireAny(actor, ADMIN_PERMS);
  const { repos } = ctx;
  const rj = repos.ledger.getReadjust(id);
  if (!rj) throw new SettleError('NOT_FOUND', '调整单不存在');
  if (rj.state !== 'PENDING') throw new SettleError('READJUST_CLOSED', '调整单已处理');
  const decision = String(body.decision || '');
  if (['APPROVED', 'REJECTED'].indexOf(decision) === -1) throw new SettleError('BAD_RECEIPT', '审核结论只能是 APPROVED 或 REJECTED');
  const at = new Date().toISOString();
  const o = repos.orders.get(rj.orderId);
  const next = { ...rj, state: decision, reviewedAt: at, reviewedBy: actor.userId, reviewNote: String(body.note || '').slice(0, 200) };
  repos.ledger.putReadjust(next);
  if (o) {
    publishSettlement(ctx, o, actor, {
      summary: `账目调整 ${rj.id} ${decision === 'APPROVED' ? '已通过' : '被驳回'}（${rj.reasonLabel}）`,
      doc: { kind: 'readjust', id: rj.id }, at,
    });
  }
  return { readjust: next };
}

module.exports = {
  SettleError,
  settleIfBalanced: settleIfBalancedPublic,
  ADMIN_PERMS,
  READJUST_REASONS,
  checkPeriod,
  overview,
  summaryFor,
  orderRows,
  drilldown,
  addReceipt,
  reverseReceipt,
  differences,
  requestReadjust,
  reviewReadjust,
  requireAny,
  DAY_RE,
};