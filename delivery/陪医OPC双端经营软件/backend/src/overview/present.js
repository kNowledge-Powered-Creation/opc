'use strict';
/**
 * 可读性细化：
 *   卡片上的比率类指标带「分子/分母」小字，经营者能一眼看到 3/5 而不是只有一个 60%；
 *   对平行标注方向（少收/多收），便于直接照单补。
 * 不改变任何数值来源，只在装配结果上补展示字段。
 */
const R = require('./registry');

const RATIO_OF = {
  'order.dispatchRate': ['order.effective', 'order.created'],
  'order.cancelRate': ['order.cancelled', 'order.created'],
  'lead.conversionRate': ['lead.converted', 'lead.total'],
  'money.reconcileRatio': ['money.reconcileRatio', 'x'],
};

/** 给比率类卡片补 numerator/denominator（展示用，数值仍取原指标） */
function annotate(metrics, ctx) {
  const evidence = {
    'order.dispatchRate': { num: ctx.ordersCreated.filter((o) => R.EFFECTIVE.has(o.status)).length, den: ctx.ordersCreated.length },
    'order.cancelRate': { num: ctx.ordersCreated.filter((o) => o.status === 'CANCELLED').length, den: ctx.ordersCreated.length },
    'lead.conversionRate': { num: ctx.leads.filter((l) => l.status === 'CONVERTED').length, den: ctx.leads.length },
  };
  for (const m of metrics) {
    if (evidence[m.id]) {
      m.evidence = evidence[m.id];
    }
  }
  return metrics;
}

module.exports = { annotate };
