'use strict';
/**
 * 收款流水的写入口：订单动作侧（登记收款、取消退款）只经此文件记账，
 * 保证「订单状态」与「收款流水」在同一次动作里成对写入，不出现只改一边的中间态。
 */

function writeReceipt(repos, input) {
  const id = repos.ledger.nextReceiptId(new Date(input.paidAt));
  const rec = {
    id,
    orderId: input.orderId,
    orderNo: input.orderNo,
    customerId: input.customerId || null,
    customerName: input.customerName || null,
    escortId: input.escortId || null,
    amount: Number(input.amount),
    payMethod: input.payMethod,
    paidAt: input.paidAt,
    businessPeriod: require('./settlement').periodOf(input.paidAt),
    kind: input.kind || 'RECEIPT',
    reversed: false,
    source: input.source || 'manual',
    by: input.actor ? { role: input.actor.role, uid: input.actor.userId } : null,
    note: input.note || '',
  };
  repos.ledger.putReceipt(rec);
  return rec;
}

/**
 * 取消带款订单：把该订单有效收款全额登记退款，并把被冲减的流水标记 reversed（不删除）。
 * 返回退款流水；无有效收款时返回 null。
 */
function refundOnCancel(repos, order, actor, at) {
  const active = repos.ledger.listReceipts((r) => r.orderId === order.id && r.reversed !== true && r.kind !== 'REFUND');
  if (!active.length) return null;
  const total = active.reduce((s, r) => s + Number(r.amount), 0);
  for (const r of active) {
    repos.ledger.putReceipt({ ...r, reversed: true, reversedAt: at, reversedBy: 'cancel' });
  }
  return writeReceipt(repos, {
    orderId: order.id,
    orderNo: order.orderNo,
    customerId: order.customerId,
    customerName: order.customerName,
    escortId: order.escortId,
    amount: total,
    payMethod: active.length === 1 ? active[0].payMethod : '其他',
    paidAt: at,
    kind: 'REFUND',
    source: 'cancel',
    actor,
    note: `订单取消退款，冲减收款 ${active.map((r) => r.id).join('、')}`,
  });
}

module.exports = { writeReceipt, refundOnCancel };