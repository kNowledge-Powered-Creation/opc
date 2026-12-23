'use strict';
/**
 * 收入分账口径（唯一实现）：应收 → 渠道分成 / 税费 / 纠纷准备金 / 陪诊员报酬 / 经营者留存。
 *
 * 分账是「一笔钱分给谁」的记账口径，不改订单应收，也不改收款流水：结算收费仍按应收与实收对平，
 * 分账只回答经营者最关心的两个问题——这一单陪诊员拿多少、自己留多少。
 *   渠道分成 = 应收 × 渠道分成率（含平台佣金与转介答谢的加权口径）
 *   税费     = 应收 × 税费率
 *   准备金   = 应收 × 纠纷准备金率
 *   陪诊员报酬 = （应收 − 渠道分成）× 陪诊员比例
 *   经营者留存 = 应收 − 以上四项
 * 全部四舍五入到分，并做闭合校验：五项之和必须等于应收。
 */
const RATES = Object.freeze({
  channelFeeRate: 0.109,
  taxRate: 0.032,
  disputeReserveRate: 0.03,
  escortShareRate: 0.6,
  tolerance: 0.01,
});

const RATE_LABEL = Object.freeze({
  channelFeeRate: '渠道分成率（含平台佣金与转介答谢，加权）',
  taxRate: '税费率',
  disputeReserveRate: '纠纷准备金率',
  escortShareRate: '陪诊员报酬占（应收−渠道分成）的比例',
});

function r2(x) { return Math.round(x * 100) / 100; }

/**
 * @param {number} payable 应收（元）
 * @param {{escortShareRate?:number}} [opts] 覆盖陪诊员比例（用于与陪诊员约定特殊单）
 */
function split(payable, opts) {
  const amount = Number(payable);
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: 'bad_payable' };
  const rate = Number.isFinite(opts && opts.escortShareRate) ? opts.escortShareRate : RATES.escortShareRate;
  if (rate < 0 || rate > 1) return { ok: false, reason: 'bad_escort_share_rate' };
  const channelFee = r2(amount * RATES.channelFeeRate);
  const tax = r2(amount * RATES.taxRate);
  const disputeReserve = r2(amount * RATES.disputeReserveRate);
  const escortPay = r2((amount - channelFee) * rate);
  const ownerKeep = r2(amount - channelFee - tax - disputeReserve - escortPay);
  const sum = r2(channelFee + tax + disputeReserve + escortPay + ownerKeep);
  return {
    ok: Math.abs(sum - r2(amount)) <= RATES.tolerance,
    payable: r2(amount),
    escortShareRate: rate,
    breakdown: { channelFee, tax, disputeReserve, escortPay, ownerKeep },
    sum,
  };
}

/** 批量分账合计：陪诊员应发、经营者应留、渠道与税费合计 */
function splitTotal(payables, opts) {
  const acc = { payable: 0, channelFee: 0, tax: 0, disputeReserve: 0, escortPay: 0, ownerKeep: 0, count: 0, unbalanced: 0 };
  for (const p of payables || []) {
    const s = split(p, opts);
    if (!s.ok) { acc.unbalanced += 1; continue; }
    acc.count += 1;
    acc.payable = r2(acc.payable + s.payable);
    for (const k of Object.keys(s.breakdown)) acc[k] = r2(acc[k] + s.breakdown[k]);
  }
  return acc;
}

module.exports = { RATES, RATE_LABEL, split, splitTotal };
