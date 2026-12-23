'use strict';
/**
 * 账目审计与对平接口。
 *
 *   GET  /api/audit/ledger?period=&from=&to=   账目审计：账本、勾稽、差异项、校验、科目余额表、成本构成
 *   GET  /api/audit/trial-balance?period=     科目余额表（借贷平衡表）
 *   GET  /api/audit/statement?from=&to=       经营成果简表：收入 / 成本 / 利润 / 退款，与账目审计同源
 *   GET  /api/audit/export.csv                审计清单导出（差异项 + 校验 + 科目余额，可直接归档）
 *   GET  /api/audit/meta                      口径说明：每一条勾稽与校验的判据原文

 * 口径：所有金额取自订单收费单与收款流水，与结算收费、经营总览同源；本层只做勾稽，不写任何账。
 * 权限：仅持有 settlement.reconcile 的经营者可读；陪诊员与客户一律 403。
 */
const D = require('./domains');
const S = require('./settlement');
const M = require('./metrics');
const V = require('./stats-view');
const core = require('../../auth/rbac-core');
const A = require('./ledger-audit');

const ADMIN_PERMS = Object.freeze(['settlement.viewAll', 'settlement.reconcile']);

class AuditError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function requireAdmin(actor) {
  for (const p of ADMIN_PERMS) {
    if (core.can(actor, p)) return;
  }
  throw new AuditError('FORBIDDEN', '当前账号无权查看账目审计');
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function checkTimeRange(from, to) {
  if (from && !DAY_RE.test(from)) throw new AuditError('BAD_PERIOD', '起始日期格式应为 YYYY-MM-DD');
  if (to && !DAY_RE.test(to)) throw new AuditError('BAD_PERIOD', '结束日期格式应为 YYYY-MM-DD');
  if (from && to && from > to) throw new AuditError('BAD_PERIOD', '起始日期不能晚于结束日期');
  return { from: from || null, to: to || null };
}

/** 统计装配的上下文（与经营总览同一份仓库引用） */
function statsCtx(repos) {
  return {
    orders: repos.orders.list(),
    receipts: repos.ledger.listReceipts(),
    records: repos.records,
    escorts: repos.escorts.list(),
    leads: repos.leads.list(),
    profiles: repos.profiles.list(),
  };
}

/** 经营统计同口径汇总：审核时只取「应收/实收/差额」三项与对账结果对拍 */
function statsSummary(actor, repos, from, to) {
  const caps = V.statsCapabilities(actor);
  if (!caps.view) return null;
  const range = M.parseRange(from, to);
  if (!range.ok) throw new AuditError('BAD_PERIOD', range.reason);
  const view = V.buildView(statsCtx(repos), range, caps);
  return {
    range: view.range,
    receivable: view.summary.receivable,
    income: view.summary.income,
    diff: view.summary.diff,
    settledAmount: view.summary.settledAmount,
  };
}

function buildReport(actor, repos, { period, from, to }) {
  requireAdmin(actor);
  const orders = repos.orders.list();
  const receipts = repos.ledger.listReceipts();
  const recons = repos.ledger.listRecons((r) => !period || r.period === period);
  const stats = statsSummary(actor, repos, from, to);
  const report = A.audit({ orders, receipts, recons, stats, period: period || null });
  return report;
}

function trialBalance(actor, repos, period) {
  requireAdmin(actor);
  const orders = repos.orders.list();
  const receipts = repos.ledger.listReceipts();
  const report = A.audit({
    orders, receipts, recons: repos.ledger.listRecons((r) => !period || r.period === period), period: period || null,
  });
  return { trial: report.trial, statement: report.statement, generatedAt: report.generatedAt };
}

function statement(actor, repos, from, to) {
  const report = buildReport(actor, repos, { from, to });
  return {
    range: report.books.STAT && report.books.STAT.range ? report.books.STAT.range : { from: from || null, to: to || null },
    statement: report.statement,
    trial: report.trial,
    state: report.state,
    stateLabel: report.stateLabel,
    generatedAt: report.generatedAt,
  };
}

/** 审计清单导出：差异项、校验、科目余额各一段，UTF-8 BOM 便于 Excel 直接打开 */
function exportCsv(actor, repos, period) {
  const report = buildReport(actor, repos, { period });
  const lines = [];
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  lines.push(`账目审计清单（账期 ${period || '全部'}，生成于 ${report.generatedAt}）`);
  lines.push('');
  lines.push('一、勾稽差异');
  lines.push(['编号', '勾稽组', '项目', '左侧', '右侧', '差额', '单位', '判据'].join(','));
  for (const d of report.differences) {
    lines.push([d.id, d.key, d.label, d.left, d.right, d.diff, d.unit, d.rule].map(esc).join(','));
  }
  lines.push('');
  lines.push('二、校验');
  lines.push(['编号', '项目', '结果', '说明', '判据'].join(','));
  for (const c of report.checks) {
    lines.push([c.key, c.label, c.passed ? '通过' : '未通过', c.detail, c.rule].map(esc).join(','));
  }
  lines.push('');
  lines.push('三、科目余额（元）');
  lines.push(['科目编码', '科目', '类别', '借方发生', '贷方发生', '余额'].join(','));
  for (const r of report.trial.rows) {
    lines.push([r.code, r.name, r.type, r.debitYuan, r.creditYuan, r.balanceYuan].map(esc).join(','));
  }
  lines.push(['合计', '', '', report.trial.debitSumYuan, report.trial.creditSumYuan, report.trial.diffYuan].map(esc).join(','));
  return { csv: lines.join('\n'), generatedAt: report.generatedAt };
}

function meta() {
  return {
    rules: A.RULE_TEXT,
    accounts: A.ACCOUNTS,
    vat: { rateBp: A.VAT_RATE_BP, cutoff: '2027-12-31', note: '简易计税按不含税销售额计征，减按税率随政策到期，过期后按增值税普适税率另开票申报' },
    costShareBp: A.DEFAULT_ESCORT_SHARE_BP,
  };
}

module.exports = {
  AuditError,
  ADMIN_PERMS,
  requireAdmin,
  checkTimeRange,
  buildReport,
  trialBalance,
  statement,
  exportCsv,
  meta,
};
