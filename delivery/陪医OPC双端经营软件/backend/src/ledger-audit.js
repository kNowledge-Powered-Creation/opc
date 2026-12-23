'use strict';
/**
 * 全局账目审计：把「解决"这一单收没收钱"之外的所有账目命题」收敛成一份可执行、可复核清单。
 *
 * 单笔对平（settlement.reconcileOrder）回答的是「这一单应收与实收是否相等」；
 * 本模块回答的是「整套账能否对平」：同一笔事实在多份账上口径必须一致，任何不一致都要能指名道姓。
 *
 * 账本（每本账只从一类事实聚合，不做任何手工补记）：
 *   ORD   订单账        ：非取消订单的收费单合计（应收口径，与订单落盘快照同源）
 *   RCPT  收款流水账    ：有效收款流水合计（收款/退款/冲正均落在同一流水表）
 *   RECON 对账结果账    ：最近一次对账快照的应收/实收/差额（对账页与导出文件展示的数字）
 *   STAT  经营统计账    ：经营总览与数据统计的应收/实收/差额（统计装配模块输出）
 *   SALES 销售纪实账    ：订单收款字段（payment.receivable/paid）与结算状态（settlement.ledgerState）
 *   ACC  会计科目账     ：按科目过账后的借贷发生额（费用、收入、成本、留存收益）
 *
 * 勾稽（五组，每组给出两侧数字、差额与判据原文）：
 *   B1 订单账 ⇄ 流水账         应收 = 有效收款
 *   B2 流水账 ⇄ 对账结果账     实收 = 对账快照实收；应收 = 对账快照应收
 *   B3 对账结果账 ⇄ 经营统计账 应收/实收/差额逐项相等
 *   B4 销售纪实账 ⇄ 订单/流水账 每单 payment 字段与收费单、流水一致，结算状态标签与单笔对平结果一致
 *   B5 会计科目账 ⇄ 流水账/订单账 借方合计 = 贷方合计；收入发生额 = 有效收款；成本 = 应付陪诊员
 *
 * 校验（六条，任一不通过即账目未对平）：
 *   C1 订单编号唯一          C2 收费单可重算且等于落盘金额      C3 每一条流水都取得到凭据（收款方式/时间/经办人/来源）
 *   C4 无孤儿流水            C5 重复收款不重复计入实收            C6 每笔完成单都已有对账结论
 *
 * 所有金额一律「分」整数相加；出口转元由调用方完成，比较只在分上进行。
 */
const contract = require('../../contract/status-contract');
const D = require('./domains');
const S = require('./settlement');
const M = require('./metrics');

/**
 * 逐笔税拆分：按单笔收款计算，保证「各单税额之和 = 合计税额 = 收入与税合计 − 收款合计」，不留分位尾差。
 * 简易计税：税额 = 含税收款 × 征收率 ÷ (1 + 征收率)，四舍五入到分。
 */
function splitTax(amountCents, applies) {
  if (!applies || amountCents <= 0) return 0;
  return Math.round((amountCents * VAT_RATE_BP) / (10000 + VAT_RATE_BP));
}

const ACCOUNTS = Object.freeze({
  RECEIVABLE: Object.freeze({ code: '1122', name: '应收账款', type: 'asset', direction: 'debit' }),
  CASH: Object.freeze({ code: '1002', name: '银行存款', type: 'asset', direction: 'debit' }),
  REVENUE: Object.freeze({ code: '6001', name: '主营业务收入', type: 'revenue', direction: 'credit' }),
  COST: Object.freeze({ code: '5401', name: '主营业务成本', type: 'cost', direction: 'debit' }),
  PAYABLE: Object.freeze({ code: '2241', name: '应付职工薪酬', type: 'liability', direction: 'credit' }),
  TAX: Object.freeze({ code: '2221', name: '应交税费', type: 'liability', direction: 'credit' }),
  RETAINED: Object.freeze({ code: '4103', name: '本年利润', type: 'equity', direction: 'credit' }),
});

/** 陪诊员分成：来源为订单落盘的 escortFee（分）；演示名册默认 60%，未落盘时单独计数不外推 */
const DEFAULT_ESCORT_SHARE_BP = 6000;
/** 增值税简易计税征收率（现代服务业小规模纳税人 3%，2023 年起减按 1% 征收，按不含税销售额计） */
const VAT_RATE_BP = 100;
const VAT_CUTOFF = '2027-12-31';

const RULE_TEXT = Object.freeze({
  B1: '应收口径：非取消订单的收费单合计（服务明细目录价 + 交通通讯固定费）；实收口径：收款流水表中未冲正且非退款记录的金额合计。两者对同一批订单必须相等。',
  B2: '对账结果只能等于本次重算结果：对账快照取值时点必须晚于最后一次账目变动，且应收、实收、差额三项与订单账、流水账逐项相等。',
  B3: '经营统计的应收/实收/差额必须与对账结果同源：统计装配只读订单与流水，不得二次加工。',
  B4: '订单上登记的收款字段与结算状态必须与流水账、单笔对平结果一致；结算状态标签只能由对平结果派生。',
  B5: '按「借：应收账款（应收）；贷：主营业务收入、应交税费（简易计税）；借：银行存款，贷：应收账款（实收核销）；借：主营业务成本，贷：应付职工薪酬（陪诊员分成）」过账后，借方合计必须等于贷方合计；收入与税额合计等于挂在有效订单上的应收（无主流水只计入实收、不计收入，须由 C4 清理）。',
  C1: '订单编号在下单落盘成功时占用，取消订单不释放编号；编号重复即说明两次落盘写入了同一编号。',
  C2: '收费单必须可由品项目录与交通通讯标准重算得到，重算结果与落盘金额不一致即为定价被绕过。',
  C3: '每一笔收款、退款、冲正都必须带收款方式、发生时间、经办人与来源，缺一即无法复核。',
  C4: '流水必须挂在存在的订单上；取消、作废的订单不删除流水，靠冲正标记失效。无主流水始终计入实收（与银行到账对得上），但不得成为收入，也不得计入任何订单的应收核销。',
  C5: '同一订单同一渠道同额、5 秒内的两笔有效流水视为重复登记，只计一次并列出待冲正的流水编号。',
  C6: '已提供服务的订单（已完成/已收款/已结清）必须有对账结论：已对平，或已被差异台账按类型记录在案。',
});

/** 单侧差异：金额或条数不为 0 即列入差异项 */
function pair(key, label, left, right, rule, unit) {
  const diff = (Number(left) || 0) - (Number(right) || 0);
  return { key, label, left: Number(left) || 0, right: Number(right) || 0, diff, equal: diff === 0, rule, unit: unit || '分' };
}

function check(key, label, ok, rule, detail) {
  return { key, label, passed: !!ok, rule, detail: detail || '' };
}

/**
 * 会计科目过账：一张订单 → 收入与税、收款核销、成本三组分录，外加一份「应收挂账」。
 *
 * 确认应收与确认收入按同一金额入账：服务已提供、金额已定，收入即实现；
 * 「收入与税额合计 = 应收」保证订单账、流水账、科目账三本账用同一个数。
 * 应收未收的部分留在应收账款余额上（挂账），由收款逐笔核销，而不是把差额直接抵在收入里。
 */
function postings(order, receipts) {
  const rows = [];
  if (order.status === contract.STATUS.CANCELLED) return rows;
  const receivable = order.charges ? Number(order.charges.subtotal) || 0 : 0;
  const paid = receipts.filter((r) => r.reversed !== true && r.kind !== 'REFUND')
    .reduce((s, r) => s + Number(r.amount), 0);
  const basis = order.updatedAt || order.createdAt || new Date().toISOString();
  const vatApplies = M.dayKey(basis) <= VAT_CUTOFF;
  if (receivable > 0) {
    const tax = splitTax(receivable, vatApplies);
    rows.push({ account: 'RECEIVABLE', side: 'debit', amount: receivable, memo: `确认应收 ${order.orderNo}` });
    rows.push({ account: 'REVENUE', side: 'credit', amount: receivable - tax, memo: `确认收入 ${order.orderNo}` });
    if (tax > 0) rows.push({ account: 'TAX', side: 'credit', amount: tax, memo: `简易计税 ${VAT_RATE_BP / 100}% ${order.orderNo}` });
  }
  if (paid > 0) {
    rows.push({ account: 'RECEIVABLE', side: 'credit', amount: paid, memo: `收款核销 ${order.orderNo}` });
    rows.push({ account: 'CASH', side: 'debit', amount: paid, memo: `收到服务费 ${order.orderNo}` });
  }
  const feeCents = Number.isFinite(order.escortFeeCents) ? Number(order.escortFeeCents) : null;
  const cost = feeCents === null ? Math.round((receivable * DEFAULT_ESCORT_SHARE_BP) / 10000) : feeCents;
  if (paid > 0 && cost > 0) {
    const memo = feeCents === null ? `陪诊员分成 ${order.orderNo}（按默认 60% 计提）` : `陪诊员分成 ${order.orderNo}（按派单成本约定 ${(feeCents / receivable * 100).toFixed(0)}%）`;
    rows.push({ account: 'COST', side: 'debit', amount: cost, memo });
    rows.push({ account: 'PAYABLE', side: 'credit', amount: cost, memo: `应付 ${order.escortName || order.escortId || '陪诊员'}` });
  }
  return rows;
}

/** 科目余额表：期初 0，借贷发生额滚动，余额方向跟随科目性质 */
function trialBalance(entries) {
  const byCode = new Map();
  for (const code of Object.keys(ACCOUNTS)) {
    const a = ACCOUNTS[code];
    byCode.set(a.code, { code: a.code, name: a.name, type: a.type, direction: a.direction, debit: 0, credit: 0, balance: 0 });
  }
  for (const e of entries) {
    const a = ACCOUNTS[e.account];
    if (!a) continue;
    const row = byCode.get(a.code);
    if (e.side === 'debit') row.debit += e.amount;
    else row.credit += e.amount;
  }
  const rows = [...byCode.values()].map((r) => ({
    ...r,
    balance: r.direction === 'debit' ? r.debit - r.credit : r.credit - r.debit,
  }));
  const debitSum = rows.reduce((s, r) => s + r.debit, 0);
  const creditSum = rows.reduce((s, r) => s + r.credit, 0);
  return { rows, debitSum, creditSum, diff: debitSum - creditSum };
}

/**
 * 全量审计。
 * @param {object} input {orders, receipts, recons?, stats?, period?, now?}
 * @returns 审计报告（可直接作为接口响应与页面数据源）
 */
function audit({ orders, receipts, recons, stats, period, now }) {
  const at = (now || new Date()).toISOString();
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const active = orders.filter((o) => o.status !== contract.STATUS.CANCELLED);
  const orderCents = (o) => (o.charges ? Number(o.charges.subtotal) || 0 : 0);
  const effective = (r) => r.reversed !== true && r.kind !== 'REFUND';
  const receiptsByOrder = new Map();
  for (const r of receipts) {
    if (!receiptsByOrder.has(r.orderId)) receiptsByOrder.set(r.orderId, []);
    receiptsByOrder.get(r.orderId).push(r);
  }
  const reconsOf = (o) => receiptsByOrder.get(o.id) || [];

  // ---- 三本主力账 ----
  const ordReceivable = active.reduce((s, o) => s + orderCents(o), 0);
  const rcptPaid = receipts.filter(effective).reduce((s, r) => s + Number(r.amount), 0);
  // 服务性收入：只认挂在有效订单上的流水。无主流水照实计入实收（便于与银行流水对），
  // 但不得成为「收入」——孤儿流水本身就是账目缺陷，由 C4 与 B1 同时点名。
  const orphanPaid = receipts.filter((r) => effective(r) && !orderById.has(r.orderId))
    .reduce((s, r) => s + Number(r.amount), 0);
  const servicePaid = rcptPaid - orphanPaid;
  const rcptRefunded = receipts.filter((r) => r.kind === 'REFUND' && r.reversed !== true)
    .reduce((s, r) => s + Number(r.amount), 0);

  // 对账快照：默认取最近一次（按时间），可由调用方传入指定批次
  const reconRows = (recons || []).slice().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const latestRecon = reconRows.length ? reconRows[reconRows.length - 1] : null;

  // 经营统计：与经营总览同口径的装配结果（调用方传入，避免重复计算）
  const statsSummary = stats || null;

  // ---- 差异项 ----
  const pairs = [];
  pairs.push(pair('B1', '订单账应收 ⇄ 收款流水账实收', ordReceivable, rcptPaid, RULE_TEXT.B1));
  if (latestRecon) {
    pairs.push(pair('B2', '收款流水账实收 ⇄ 对账结果实收', rcptPaid, latestRecon.stat.paid, RULE_TEXT.B2));
    pairs.push(pair('B2', '订单账应收 ⇄ 对账结果应收', ordReceivable, latestRecon.stat.receivable, RULE_TEXT.B2));
    pairs.push(pair('B2', '订单账差额 ⇄ 对账结果差额', ordReceivable - rcptPaid, latestRecon.stat.diff, RULE_TEXT.B2));
  }
  if (statsSummary) {
    const st = latestRecon ? latestRecon.stat : { receivable: ordReceivable, paid: rcptPaid, diff: ordReceivable - rcptPaid };
    pairs.push(pair('B3', '对账结果应收 ⇄ 经营统计应收', st.receivable, statsSummary.receivable, RULE_TEXT.B3));
    pairs.push(pair('B3', '对账结果实收 ⇄ 经营统计实收', st.paid, statsSummary.income, RULE_TEXT.B3));
    pairs.push(pair('B3', '对账结果差额 ⇄ 经营统计差额', st.diff, statsSummary.diff, RULE_TEXT.B3));
  }

  // B4 销售纪实账：逐单 payment 字段与结算标签
  const salesDiffs = [];
  for (const o of active) {
    const rs = reconsOf(o);
    const paid = rs.filter(effective).reduce((s, r) => s + Number(r.amount), 0);
    const rec = S.reconcileOrder(o, rs);
    if (rec.applicable === false) continue;
    const p = o.payment || {};
    if (p.receivable !== undefined && Number(p.receivable) !== rec.receivable) {
      salesDiffs.push({ orderNo: o.orderNo, field: 'payment.receivable', stored: Number(p.receivable), expected: rec.receivable });
    }
    if (p.paid !== undefined && Number(p.paid) !== paid) {
      salesDiffs.push({ orderNo: o.orderNo, field: 'payment.paid', stored: Number(p.paid), expected: paid });
    }
    const labelState = rec.balanced ? 'BALANCED' : 'DIFF';
    if (o.settlement && o.settlement.ledgerState && o.settlement.ledgerState !== labelState) {
      salesDiffs.push({ orderNo: o.orderNo, field: 'settlement.ledgerState', stored: o.settlement.ledgerState, expected: labelState });
    }
  }
  pairs.push(pair('B4', '销售纪实账与流水账不一致的字段', 0, salesDiffs.length, RULE_TEXT.B4, '条'));

  // B5 会计科目账
  const entries = [];
  let agreedOrders = 0;
  let defaultCostOrders = 0;
  for (const o of orders) {
    if (o.status === contract.STATUS.CANCELLED) continue;
    if (Number.isFinite(o.escortFeeCents)) agreedOrders += 1; else defaultCostOrders += 1;
    for (const p of postings(o, reconsOf(o))) entries.push({ ...p, orderNo: o.orderNo, at: o.updatedAt || o.createdAt });
  }
  const tb = trialBalance(entries);
  const costTotal = tb.rows.find((r) => r.code === ACCOUNTS.COST.code).debit;
  const revTotal = tb.rows.find((r) => r.code === ACCOUNTS.REVENUE.code).credit;
  const taxTotal = tb.rows.find((r) => r.code === ACCOUNTS.TAX.code).credit;
  pairs.push(pair('B5', '会计科目借方发生额 ⇄ 贷方发生额', tb.debitSum, tb.creditSum, RULE_TEXT.B5));
  pairs.push(pair('B5', '收入与税额合计 ⇄ 挂单应收', revTotal + taxTotal, ordReceivable, RULE_TEXT.B5));

  // 利润：收入 − 成本 − 税（分）
  const profit = revTotal - costTotal;

  // ---- 校验 ----
  const checks = [];
  const seenNo = new Map();
  for (const o of orders) seenNo.set(o.orderNo, (seenNo.get(o.orderNo) || 0) + 1);
  const dupNos = [...seenNo.entries()].filter(([, n]) => n > 1).map(([no, n]) => `${no}×${n}`);
  checks.push(check('C1', '订单编号唯一', dupNos.length === 0, RULE_TEXT.C1, dupNos.length ? `重复编号：${dupNos.join('、')}` : `共 ${orders.length} 单编号无重复`));

  // C2 重算：明细逐行 = 目录价 × 数量，合计 = 明细 + 交通通讯
  const repriceDiffs = [];
  for (const o of active) {
    if (!o.charges || !Array.isArray(o.charges.lines)) { repriceDiffs.push({ orderNo: o.orderNo, note: '缺少收费单' }); continue; }
    const items = o.charges.lines.filter((l) => l.kind === 'service').map((l) => ({ code: l.code, qty: l.qty }));
    let recalc;
    try { recalc = D.buildCharges({ items }).subtotal; }
    catch (e) { repriceDiffs.push({ orderNo: o.orderNo, note: `品项无法重算：${e.message}` }); continue; }
    const stored = Number(o.charges.subtotal);
    const linesSum = o.charges.lines.reduce((s, l) => s + Number(l.amount), 0);
    const lineMismatch = o.charges.lines.filter((l) => {
      if (l.kind !== 'service') return false;
      const def = D.SERVICE_ITEMS.find((x) => x.code === l.code);
      return !def || Number(l.amount) !== D.cents(def.price) * Math.max(1, Math.min(9, Number(l.qty) || 1));
    }).map((l) => l.code);
    if (recalc !== stored || linesSum !== stored || lineMismatch.length) {
      repriceDiffs.push({ orderNo: o.orderNo, stored, recalc, linesSum, lineMismatch });
    }
  }
  checks.push(check('C2', '收费单可重算且与落盘金额一致', repriceDiffs.length === 0, RULE_TEXT.C2,
    repriceDiffs.length ? `${repriceDiffs.length} 单定价异常：${repriceDiffs.slice(0, 5).map((d) => d.orderNo).join('、')}` : `${active.length} 单逐单重算一致`));

  // C3 凭据完整
  const noEvidence = receipts.filter((r) => !r.payMethod || !r.paidAt || !(r.source || r.kind) || !r.by || !r.by.uid);
  checks.push(check('C3', '每条流水凭据齐全（渠道/时间/经办人/来源）', noEvidence.length === 0, RULE_TEXT.C3,
    noEvidence.length ? `缺凭据流水：${noEvidence.slice(0, 5).map((r) => r.id).join('、')}` : `${receipts.length} 条流水凭据齐全`));

  // C4 无孤儿流水
  const orphans = receipts.filter((r) => !orderById.has(r.orderId));
  checks.push(check('C4', '无无主收款流水', orphans.length === 0, RULE_TEXT.C4,
    orphans.length ? `无主流水 ${orphans.length} 笔：${orphans.slice(0, 5).map((r) => r.id).join('、')}` : '全部流水均挂到存在的订单'));

  // C5 重复收款不重复计入
  const dupReceipts = [];
  const countedOnce = [];
  for (const o of active) {
    const rs = reconsOf(o).filter(effective);
    const consumed = new Set();
    const sorted = rs.slice().sort((a, b) => String(a.paidAt).localeCompare(String(b.paidAt)));
    for (let i = 0; i < sorted.length; i += 1) {
      if (consumed.has(sorted[i].id)) continue;
      for (let j = i + 1; j < sorted.length; j += 1) {
        const a = sorted[i];
        const b = sorted[j];
        if (consumed.has(b.id)) continue;
        if (a.payMethod === b.payMethod && Number(a.amount) === Number(b.amount)
          && Math.abs(new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime()) <= 5000) {
          consumed.add(b.id);
          dupReceipts.push({ orderNo: o.orderNo, keep: a.id, reversedCandidate: b.id, amount: Number(b.amount) });
        }
      }
    }
    for (const id of consumed) countedOnce.push(id);
  }
  const dupAmount = dupReceipts.reduce((s, d) => s + d.amount, 0);
  if (dupAmount > 0) {
    pairs.push(pair('B1', '重复收款未冲正的金额（应从实收中剔除）', ordReceivable, rcptPaid - dupAmount, RULE_TEXT.C5));
  }
  checks.push(check('C5', '重复收款已冲正、未重复计入实收', dupReceipts.length === 0, RULE_TEXT.C5,
    dupReceipts.length ? `疑似重复 ${dupReceipts.length} 笔，金额 ${D.yuan(dupAmount)} 元：${dupReceipts.slice(0, 5).map((d) => d.reversedCandidate).join('、')}` : '无重复登记'));

  // C6 完成单须有对账结论
  const serviced = active.filter((o) => [contract.STATUS.COMPLETED, contract.STATUS.PAID, contract.STATUS.SETTLED].indexOf(o.status) !== -1);
  const noConclusion = serviced.filter((o) => {
    const rec = S.reconcileOrder(o, reconsOf(o));
    if (rec.applicable === false) return false;
    return !rec.balanced && !rec.difference;
  });
  checks.push(check('C6', '已完成服务订单均有对账结论', noConclusion.length === 0, RULE_TEXT.C6,
    noConclusion.length ? `${noConclusion.length} 单既未对平也无差异记录：${noConclusion.slice(0, 5).map((o) => o.orderNo).join('、')}` : `${serviced.length} 单均已对平或已登记差异`));

  // 差异项：只列不等的勾稽（B5 的科目明细行单列，便于财务对表）
  const differences = pairs.filter((p) => !p.equal).map((p) => ({
    id: `${p.key}-${pairs.filter((x) => x.key === p.key).indexOf(p) + 1}`,
    key: p.key, label: p.label, left: p.left, right: p.right, diff: p.diff, unit: p.unit, rule: p.rule,
    leftYuan: D.yuan(p.left), rightYuan: D.yuan(p.right), diffYuan: D.yuan(p.diff),
  }));
  const failedChecks = checks.filter((c) => !c.passed);

  const statement = {
    revenue: revTotal,
    revenueYuan: D.yuan(revTotal),
    tax: taxTotal,
    taxYuan: D.yuan(taxTotal),
    cost: costTotal,
    costYuan: D.yuan(costTotal),
    profit,
    profitYuan: D.yuan(profit),
    profitMargin: revTotal ? Number((profit / revTotal).toFixed(4)) : 0,
    refunded: rcptRefunded,
    refundedYuan: D.yuan(rcptRefunded),
    receiptCount: receipts.filter(effective).length,
    costBasis: {
      agreedOrders,
      defaultCostOrders,
      defaultShareBp: DEFAULT_ESCORT_SHARE_BP,
      note: agreedOrders ? '有成本约定的订单按约定金额计提，其余按默认 60% 计提' : '全部订单按默认 60% 计提（陪诊员分成约定可后续逐单登记）',
    },
    refundCount: receipts.filter((r) => r.kind === 'REFUND' && r.reversed !== true).length,
  };

  const trial = {
    rows: tb.rows.map((r) => ({
      ...r,
      debitYuan: D.yuan(r.debit), creditYuan: D.yuan(r.credit), balanceYuan: D.yuan(r.balance),
    })),
    debitSum: tb.debitSum,
    creditSum: tb.creditSum,
    debitSumYuan: D.yuan(tb.debitSum),
    creditSumYuan: D.yuan(tb.creditSum),
    diff: tb.diff,
    diffYuan: D.yuan(tb.diff),
  };

  const balanced = differences.length === 0 && failedChecks.length === 0;
  return {
    generatedAt: at,
    period: period || null,
    state: balanced ? 'BALANCED' : 'DEFECT',
    stateLabel: balanced ? '账目已对平' : `账目存在 ${differences.length + failedChecks.length} 项待处理`,
    books: {
      ORD: { id: 'ORD', name: '订单账', receivable: ordReceivable, receivableYuan: D.yuan(ordReceivable), orders: active.length },
      RCPT: {
        id: 'RCPT', name: '收款流水账', paid: rcptPaid, paidYuan: D.yuan(rcptPaid),
        servicePaid, servicePaidYuan: D.yuan(servicePaid), orphanPaid, orphanPaidYuan: D.yuan(orphanPaid),
        refunded: rcptRefunded, refundedYuan: D.yuan(rcptRefunded), receipts: receipts.filter(effective).length,
      },
      RECON: latestRecon ? {
        id: 'RECON', name: '对账结果账', snapshotId: latestRecon.id, at: latestRecon.createdAt,
        status: latestRecon.status, receivable: latestRecon.stat.receivable, paid: latestRecon.stat.paid,
        diff: latestRecon.stat.diff, receivableYuan: D.yuan(latestRecon.stat.receivable),
        paidYuan: D.yuan(latestRecon.stat.paid), diffYuan: D.yuan(latestRecon.stat.diff),
        stale: String(latestRecon.createdAt) < String(now || at) && latestRecon.stat.receivable - ordReceivable !== 0,
      } : { id: 'RECON', name: '对账结果账', snapshotId: null, missing: true },
      STAT: statsSummary ? {
        id: 'STAT', name: '经营统计账', receivable: statsSummary.receivable, income: statsSummary.income,
        diff: statsSummary.diff, receivableYuan: D.yuan(statsSummary.receivable),
        incomeYuan: D.yuan(statsSummary.income), diffYuan: D.yuan(statsSummary.diff),
      } : { id: 'STAT', name: '经营统计账', missing: true },
      SALES: { id: 'SALES', name: '销售纪实账', mismatches: salesDiffs.length, rows: salesDiffs.slice(0, 50) },
      ACC: { id: 'ACC', name: '会计科目账', entries: entries.length, agreedOrders, defaultCostOrders },
    },
    pairs: pairs.map((p) => ({ ...p, leftYuan: D.yuan(p.left), rightYuan: D.yuan(p.right), diffYuan: D.yuan(p.diff) })),
    differences,
    checks,
    statement,
    trial,
    summary: {
      differences: differences.length,
      failedChecks: failedChecks.length,
      orphanReceipts: orphans.length,
      duplicateReceipts: dupReceipts.length,
      repricedOrders: repriceDiffs.length,
      salesMismatches: salesDiffs.length,
      receiptsChecked: receipts.length,
      ordersChecked: orders.length,
    },
  };
}

module.exports = {
  ACCOUNTS,
  RULE_TEXT,
  DEFAULT_ESCORT_SHARE_BP,
  VAT_RATE_BP,
  splitTax,
  postings,
  trialBalance,
  audit,
};
