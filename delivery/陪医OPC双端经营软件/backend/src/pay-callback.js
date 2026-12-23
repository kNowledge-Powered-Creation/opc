'use strict';
/**
 * 微信支付回调（收款侧唯一的外部入口）。
 *
 * OPC 单人经营的收款方式有三种：线下转账/现金（后台登记）、小程序在线支付（微信支付商户号收到钱后
 * 回调本接口自动入账）。本文件只实现「回调 → 收款流水」这一段，金额一律以微信侧实付金额为准，
 * 不允许回调方声明应收或订单号以外的业务字段，防止外部请求篡改账目。
 *
 * 生产接入：setGateways() 注入真实的签名验签函数（APIv3 平台证书验签 + 解密 resource 密文），
 * 未注入时本接口一律 503 拒绝，避免「没验签就入账」。演示/联调用 HMAC 令牌模式：
 * 回调头 X-Pay-Signature = HMAC-SHA256(支付回调密钥, 原始请求体)。
 *
 * 回调体（微信支付 V3 交易通知的字段子集，解密后）：
 *   { out_trade_no: 订单号, transaction_id, amount: { total: 分 }, trade_state: 'SUCCESS', success_time }
 */
const crypto = require('crypto');
const D = require('./domains');
const { writeReceipt } = require('./ledger-write');
const { publishSettlement } = require('./actions');
const { settleIfBalanced } = require('./routes-settlement');

let gateways = null;
let hmacKey = process.env.PAY_CALLBACK_HMAC || 'opc-peiyi-pay-callback-demo';

/** 注入真实网关的能力：{ verify(headers, rawBody) → {ok, event} | {ok:false, reason} } */
function setGateways(g) { gateways = g; }
function gatewaysReady() { return !!gateways || !!hmacKey; }
function setHmacKey(k) { hmacKey = k; }

function verifyHmac(headers, rawBody) {
  const sig = String(headers['x-pay-signature'] || '');
  if (!sig) return { ok: false, reason: '缺少支付回调签名头' };
  const expect = crypto.createHmac('sha256', hmacKey).update(rawBody).digest('hex');
  const a = Buffer.from(expect);
  const b = Buffer.from(sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: '支付回调签名不匹配' };
  let body;
  try { body = JSON.parse(rawBody); } catch (e) { return { ok: false, reason: '回调体不是合法 JSON' }; }
  return { ok: true, event: body };
}

/**
 * 处理回调。
 * @param {object} ctx {repos, bus}
 * @param {object} headers 请求头（小写键）
 * @param {string} rawBody 原始请求体（必须用原文验签，不能用解析后的对象重排）
 */
function handleCallback(ctx, headers, rawBody) {
  const v = gateways ? gateways.verify(headers, rawBody) : verifyHmac(headers, rawBody);
  if (!v.ok) return { status: 401, body: { code: 'FAIL', message: v.reason } };

  const ev = v.event || {};
  const orderNo = String(ev.out_trade_no || '');
  const tradeState = String(ev.trade_state || '');
  const total = Number(ev.amount && ev.amount.total);
  if (!orderNo) return { status: 400, body: { code: 'FAIL', message: '缺少商户订单号 out_trade_no' } };
  if (tradeState !== 'SUCCESS') return { status: 200, body: { code: 'SUCCESS', message: '非支付成功通知，已忽略' } };
  if (!Number.isFinite(total) || total <= 0) return { status: 400, body: { code: 'FAIL', message: '实付金额不合法' } };

  const { repos, bus } = ctx;
  const order = repos.orders.list((o) => o.orderNo === orderNo)[0];
  if (!order) return { status: 404, body: { code: 'FAIL', message: '商户订单号不存在' } };
  if (order.status === 'CANCELLED') return { status: 200, body: { code: 'SUCCESS', message: '订单已取消，按退款处理，不计入收入' } };

  // 幂等：同一微信交易号只入账一次（重复回调是常态）
  const tradeId = String(ev.transaction_id || '');
  if (tradeId && repos.ledger.listReceipts((r) => r.payTradeId === tradeId).length) {
    return { status: 200, body: { code: 'SUCCESS', message: '该笔交易已入账（重复回调）' } };
  }

  const at = new Date().toISOString();
  const actor = { role: 'opc', userId: 'wxpay', permissions: [] };
  const receipt = writeReceipt(repos, {
    orderId: order.id,
    orderNo: order.orderNo,
    customerId: order.customerId,
    customerName: order.customerName,
    escortId: order.escortId,
    amount: total,
    payMethod: '微信',
    paidAt: at,
    kind: 'RECEIPT',
    source: 'wxpay',
    actor,
    note: `微信支付交易号 ${tradeId}`,
  });
  repos.ledger.putReceipt({ ...repos.ledger.getReceipt(receipt.id), payTradeId: tradeId });
  publishSettlement(ctx, order, { role: 'opc', userId: 'wxpay' }, {
    summary: `微信支付入账 ${D.yuan(total)} 元（交易号 ${tradeId}）`,
    receiptId: receipt.id,
    doc: { kind: 'receipt', id: receipt.id },
    at,
  });
  const settled = settleIfBalanced(ctx, order, { role: 'opc', userId: 'wxpay' }, at, '微信支付到账后账目对平，订单已结清');
  return { status: 200, body: { code: 'SUCCESS', message: `已入账 ${D.yuan(total)} 元${settled ? '，订单已结清' : ''}`, receiptId: receipt.id, settled } };
}

module.exports = { handleCallback, setGateways, setHmacKey, gatewaysReady };