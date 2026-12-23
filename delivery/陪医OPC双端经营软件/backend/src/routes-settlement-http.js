'use strict';
/**
 * 结算收费接口的 HTTP 适配层：参数解析、响应封装、错误码映射。
 * 业务判定全部在 routes-settlement.js，本文件不含任何账目计算。
 */
const R = require('./routes-settlement');

/**
 * @returns {Promise<boolean>} true 表示已由本层处理（未命中时返回 false，交回主路由）
 */
async function handleSettlementRoutes(ctx) {
  const { actor, url: p, search, repos, bus, readJSON, settlementStatusCode } = ctx;
  const send = (code, obj) => ctx.send(ctx.res, code, obj);
  if (!p.startsWith('/api/settlement')) return false;

  const run = async () => {
    if (p === '/api/settlement/overview' && ctx.method === 'GET') {
      R.requireAny(actor, R.ADMIN_PERMS);
      return send(200, { ok: true, ...R.overview(actor, repos, R.checkPeriod(search.get('period'))) });
    }
    if (p === '/api/settlement/summary' && ctx.method === 'GET') {
      R.requireAny(actor, R.ADMIN_PERMS);
      const granularity = search.get('granularity') === 'day' ? 'day' : 'month';
      const from = search.get('from') || null;
      const to = search.get('to') || null;
      const S = require('./settlement');
      const st = { orders: repos.orders.list(), receipts: repos.ledger.listReceipts() };
      return send(200, { ok: true, ...S.summarize({ ...st, granularity, from, to }) });
    }
    if (p === '/api/settlement/orders' && ctx.method === 'GET') {
      R.requireAny(actor, R.ADMIN_PERMS);
      const period = search.get('period') || null;
      const filter = search.get('ledger') || 'ALL';
      return send(200, { ok: true, rows: R.orderRows(actor, repos, period, filter) });
    }
    let m = p.match(/^\/api\/settlement\/orders\/([A-Za-z0-9-]+)$/);
    if (m && ctx.method === 'GET') {
      return send(200, { ok: true, ...R.drilldown(actor, repos, m[1]) });
    }
    if (p === '/api/settlement/reconcile') {
      R.requireAny(actor, R.ADMIN_PERMS);
      if (ctx.method === 'POST') {
        const S = require('./settlement');
        const period = R.checkPeriod((ctx.body && ctx.body.period) || search.get('period'));
        const st = { orders: repos.orders.list(), receipts: repos.ledger.listReceipts() };
        const rec = S.reconcileAll({ ...st, period });
        repos.ledger.putRecon(rec);
        return send(200, { ok: true, reconcile: rec });
      }
      const S = require('./settlement');
      const period = R.checkPeriod(search.get('period'));
      const st = { orders: repos.orders.list(), receipts: repos.ledger.listReceipts() };
      return send(200, { ok: true, reconcile: S.reconcileAll({ ...st, period }) });
    }
    if (p === '/api/settlement/reconciliations' && ctx.method === 'GET') {
      R.requireAny(actor, R.ADMIN_PERMS);
      const list = repos.ledger.listRecons().slice(-20).reverse();
      return send(200, { ok: true, rows: list });
    }
    if (p === '/api/settlement/receipts' && ctx.method === 'POST') {
      const body = await readJSON(ctx.req);
      return send(201, { ok: true, ...R.addReceipt({ repos, bus }, actor, body) });
    }
    m = p.match(/^\/api\/settlement\/receipt\/([A-Za-z0-9-]+)\/reverse$/);
    if (m && ctx.method === 'POST') {
      const body = await readJSON(ctx.req);
      return send(200, { ok: true, ...R.reverseReceipt({ repos, bus }, actor, m[1], body) });
    }
    if (p === '/api/settlement/differences' && ctx.method === 'GET') {
      R.requireAny(actor, R.ADMIN_PERMS);
      const period = search.get('period') || null;
      const state = search.get('state') || 'ALL';
      return send(200, { ok: true, ...R.differences(repos, period, state) });
    }
    m = p.match(/^\/api\/settlement\/differences\/([A-Za-z0-9-]+)\/readjust$/);
    if (m && ctx.method === 'POST') {
      const body = await readJSON(ctx.req);
      return send(201, { ok: true, ...R.requestReadjust({ repos, bus }, actor, m[1], body) });
    }
    m = p.match(/^\/api\/settlement\/readjustments\/([A-Za-z0-9-]+)\/review$/);
    if (m && ctx.method === 'POST') {
      const body = await readJSON(ctx.req);
      return send(200, { ok: true, ...R.reviewReadjust({ repos, bus }, actor, m[1], body) });
    }
    if (p === '/api/settlement/meta' && ctx.method === 'GET') {
      const S = require('./settlement');
      const P = require('./pricing');
      return send(200, {
        ok: true,
        payMethods: S.PAY_METHODS,
        readjustReasons: R.READJUST_REASONS,
        diffTypes: S.DIFF_TYPE_LABEL,
        addons: P.ADDON_ITEMS,
        maxDiscountPct: P.DISCOUNT_MAX_PCT,
        priceBasis: '应收 = 服务品项目录价 × 数量 + 交通与通讯 22 元/单 + 现场加时/加项 − 优惠（≤ 应收费的 50%）',
      });
    }
    if (p === '/api/settlement/charge' && ctx.method === 'GET') {
      // 费用试算：与建单取同一函数，逐分一致；非法品项 400，无权限 403
      R.requireAny(actor, R.ADMIN_PERMS);
      const items = (search.get('items') || '').split(',').filter(Boolean).map((sv) => {
        const [code, qty] = sv.split(':');
        return { code, qty: Number(qty) || 1 };
      });
      const P = require('./pricing');
      try {
        const quote = P.quote({
          items,
          extraHours: Number(search.get('extraHours')) || 0,
          discount: Number(search.get('discount')) || 0,
          freeTransport: search.get('freeTransport') === '1',
        });
        return send(200, { ok: true, quote });
      } catch (e) {
        if (e instanceof P.PriceError) return send(400, { ok: false, code: e.code, error: e.message });
        throw e;
      }
    }
    return send(404, { ok: false, error: '接口不存在' });
  };

  try {
    await run();
  } catch (e) {
    if (e instanceof R.SettleError) {
      return send(settlementStatusCode(e.code), { ok: false, code: e.code, error: e.message });
    }
    throw e;
  }
  return true;
}

module.exports = handleSettlementRoutes;