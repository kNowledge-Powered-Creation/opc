'use strict';
/**
 * 费用计算（唯一实现）。
 *
 *   应收 = 服务品项目录价 × 数量 + 交通与通讯固定费 + 加项费 − 优惠
 *   加项限定在「可现场发生的成本」：加时（超出品项标准时长的每小时）、耗材、代购药械垫付。
 *   优惠以「元」录入、以「分」入账；折扣不得使应收低于 0，也不得超过应收费的 50%（超出走账目调整）。
 *
 * 调用方：建单（一步生成订单应收）、收费单（逐行回显）、费用试算接口。
 * 三者取同一函数，禁止任何一端自行再算一遍。
 */
const D = require('./domains');

const ADDON_ITEMS = Object.freeze([
  Object.freeze({ code: 'EXTRA_HOUR', name: '超时加时（每小时）', unit: '小时', price: 65 }),
  Object.freeze({ code: 'SUPPLY', name: '耗材（轮椅/口罩/尿垫等）', unit: '项', price: 30 }),
  Object.freeze({ code: 'MED_ADVANCE', name: '代购药械垫付（按实报）', unit: '笔', price: 0 }),
]);
const ADDON_BY_CODE = new Map(ADDON_ITEMS.map((i) => [i.code, i]));
const DISCOUNT_MAX_PCT = 0.5;

class PriceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * 费用试算：给定订单要素，算出逐行明细与应收合计（分）。
 * @param {{items?:object[], addons?:object[], extraHours?:number, discount?:number, freeTransport?:boolean}} input
 */
function calculateCharge(input = {}) {
  const lines = [];
  const items = Array.isArray(input.items) ? input.items : [];
  if (!items.length) throw new PriceError('MISSING_ORDER_ITEM', '请至少选择一个服务品项');
  let serviceTotal = 0;
  let hours = 0;
  for (const it of items) {
    const def = D.ITEM_BY_CODE.get(String(it.code || ''));
    if (!def) throw new PriceError('BAD_ITEM', `未知服务品项：${it.code}`);
    const qty = Math.max(1, Math.min(9, Number(it.qty) || 1));
    const amount = D.cents(def.price * qty);
    serviceTotal += amount;
    hours += def.hours * qty;
    lines.push({ kind: 'service', code: def.code, name: def.name, qty, unit: def.unit, unitPrice: D.cents(def.price), amount, standardHours: def.hours * qty });
  }
  const transport = input.freeTransport === true ? 0 : D.TRANSPORT_FEE;
  lines.push({ kind: 'transport', code: 'TRANSPORT', name: '交通与通讯', qty: 1, unit: '单', unitPrice: D.cents(transport), amount: D.cents(transport) });
  let addonTotal = 0;
  const extraHours = Number(input.extraHours) || 0;
  if (extraHours < 0 || extraHours > 12) throw new PriceError('BAD_EXTRA_HOURS', '加时须在 0–12 小时之间');
  if (extraHours > 0) {
    const amount = D.cents(ADDON_ITEMS[0].price * extraHours);
    addonTotal += amount;
    lines.push({ kind: 'addon', code: 'EXTRA_HOUR', name: ADDON_ITEMS[0].name, qty: extraHours, unit: '小时', unitPrice: D.cents(ADDON_ITEMS[0].price), amount });
  }
  for (const a of Array.isArray(input.addons) ? input.addons : []) {
    const def = ADDON_BY_CODE.get(String(a && a.code ? a.code : ''));
    if (!def || def.code === 'EXTRA_HOUR') throw new PriceError('BAD_ADDON', `未知加项：${a && a.code}`);
    const qty = Math.max(1, Math.min(9, Number(a.qty) || 1));
    const unitPrice = a.price !== undefined && a.price !== null && def.price === 0 ? D.cents(Number(a.price)) : D.cents(def.price);
    if (unitPrice < 0) throw new PriceError('BAD_ADDON', '加项金额不能为负');
    if (def.price === 0 && unitPrice === 0) throw new PriceError('BAD_ADDON', `${def.name}必须填写实际垫付金额`);
    const amount = unitPrice * qty;
    addonTotal += amount;
    lines.push({ kind: 'addon', code: def.code, name: def.name, qty, unit: def.unit, unitPrice, amount, note: String(a.note || '').slice(0, 100) });
  }
  const gross = serviceTotal + D.cents(transport) + addonTotal;
  const discountYuan = Number(input.discount) || 0;
  if (discountYuan < 0) throw new PriceError('BAD_DISCOUNT', '优惠金额不能为负');
  const discount = D.cents(discountYuan);
  if (discount > 0) {
    if (discount > gross) throw new PriceError('BAD_DISCOUNT', `优惠金额不能超过应收费 ${D.yuan(gross)} 元`);
    if (discount > Math.round(gross * DISCOUNT_MAX_PCT)) {
      throw new PriceError('BAD_DISCOUNT', `优惠不得超过应收费的 ${Math.round(DISCOUNT_MAX_PCT * 100)}%，超出部分请走账目调整并留存说明`);
    }
    lines.push({ kind: 'discount', code: 'DISCOUNT', name: '优惠减免', qty: 1, unit: '单', unitPrice: -discount, amount: -discount });
  }
  const subtotal = gross - discount;
  return {
    lines,
    items: lines.filter((l) => l.kind === 'service'),
    fees: lines.filter((l) => l.kind === 'transport'),
    addons: lines.filter((l) => l.kind === 'addon'),
    serviceTotal,
    transportFee: D.cents(transport),
    addonTotal,
    gross,
    discount,
    subtotal,
    hours: Number(hours.toFixed(2)),
    extraHours,
    freeTransport: transport === 0,
  };
}

/** 报价单（对客户展示的费用试算，未落库）：逐行明细 + 合计 + 计算依据 */
function quote({ items, addons, extraHours, discount, freeTransport }) {
  const calc = calculateCharge({ items, addons, extraHours, discount, freeTransport });
  return {
    lines: calc.lines.map((l) => ({ ...l, unitPriceYuan: D.yuan(l.unitPrice), amountYuan: D.yuan(l.amount) })),
    items: calc.items.map((l) => l.code),
    serviceTotalYuan: D.yuan(calc.serviceTotal),
    transportFeeYuan: D.yuan(calc.transportFee),
    addonTotalYuan: D.yuan(calc.addonTotal),
    grossYuan: D.yuan(calc.gross),
    discountYuan: D.yuan(calc.discount),
    total: calc.subtotal,
    totalYuan: D.yuan(calc.subtotal),
    hours: calc.hours,
    extraHours: calc.extraHours,
    basis: '服务品项按目录价，交通与通讯 22 元/单（可申请减免），加项按现场实际发生，优惠不超过应收费的 50%',
  };
}

module.exports = { ADDON_ITEMS, DISCOUNT_MAX_PCT, PriceError, calculateCharge, quote };
