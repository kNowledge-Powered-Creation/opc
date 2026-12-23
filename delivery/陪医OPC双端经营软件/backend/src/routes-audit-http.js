'use strict';
/**
 * 账目审计接口的 HTTP 适配层：参数解析、响应封装、导出响应头、错误码映射。
 * 业务判定全部在 routes-audit.js，本文件不含任何金额计算。
 */
const R = require('./routes-audit');
const S = require('./settlement');

const statusCodeFor = (code) => ({ FORBIDDEN: 403, BAD_PERIOD: 400 }[code] || 400);

/**
 * @returns {Promise<boolean>} true 表示已由本层处理（未命中时返回 false，交回主路由）
 */
async function handleAuditRoutes(ctx) {
  const { actor, url: p, search, repos } = ctx;
  const send = (code, obj) => ctx.send(ctx.res, code, obj);
  if (!p.startsWith('/api/audit')) return false;

  const run = async () => {
    if (p === '/api/audit/ledger' && ctx.method === 'GET') {
      const period = search.get('period') || null;
      if (period && !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new R.AuditError('BAD_PERIOD', '账期格式应为 YYYY-MM');
      const { from, to } = R.checkTimeRange(search.get('from'), search.get('to'));
      return send(200, { ok: true, ...R.buildReport(actor, repos, { period, from, to }) });
    }
    if (p === '/api/audit/trial-balance' && ctx.method === 'GET') {
      const period = search.get('period') || null;
      if (period && !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new R.AuditError('BAD_PERIOD', '账期格式应为 YYYY-MM');
      return send(200, { ok: true, ...R.trialBalance(actor, repos, period) });
    }
    if (p === '/api/audit/statement' && ctx.method === 'GET') {
      const { from, to } = R.checkTimeRange(search.get('from'), search.get('to'));
      return send(200, { ok: true, ...R.statement(actor, repos, from, to) });
    }
    if (p === '/api/audit/export.csv' && ctx.method === 'GET') {
      const period = search.get('period') || S.currentPeriod();
      const { csv, generatedAt } = R.exportCsv(actor, repos, period);
      const body = Buffer.from(`\ufeff${csv}`, 'utf8');
      ctx.res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="ledger_audit_${period}.csv"`,
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      ctx.res.end(body);
      return true;
    }
    if (p === '/api/audit/meta' && ctx.method === 'GET') {
      R.requireAdmin(actor);
      return send(200, { ok: true, ...R.meta() });
    }
    return send(404, { ok: false, error: '接口不存在' });
  };

  try {
    await run();
  } catch (e) {
    if (e instanceof R.AuditError) {
      return send(statusCodeFor(e.code), { ok: false, code: e.code, error: e.message });
    }
    throw e;
  }
  return true;
}

module.exports = { handleAuditRoutes };