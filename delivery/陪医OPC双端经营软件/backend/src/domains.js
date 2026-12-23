'use strict';
/**
 * 订单域：状态机行为、双端可见性、动作菜单、费用口径、落库结果提示。
 *
 * 状态取值与流转白名单不在此处定义，统一取 contract/status-contract.js；
 * 本文件只补充「业务侧」内容：谁能看到哪张单、按钮文案、费用如何算、回执怎么写。
 *
 * 费用口径（经营模式方案）：单均实收锚点 240 元、六品项建议价、交通与通讯 22 元/单、
 * 按次结算不预收、医嘱记录与家属同步为交付要件。
 */
const { randomUUID } = require('crypto');
const contract = require('../../contract/status-contract');

const STATUS = contract.STATUS;
const STATUS_LABEL = contract.STATUS_LABEL;

/** 兼容入口：动作以「编号」引用，权限点与目标状态由契约派生 */
const ACTIONS = contract.ACTIONS;

/** 某角色在某状态下可执行的动作（与权限层同一来源） */
function actionsFor(status, role) {
  return contract.actionsFor(status, role);
}

/** 端侧可见性：订单对哪些角色可见 */
function audienceOf(order) {
  const list = ['opc']; // 经营者在管理后台始终可见
  if (order.customerId) list.push('customer');
  if (order.escortId && [STATUS.ASSIGNED, STATUS.ACCEPTED, STATUS.IN_SERVICE, STATUS.COMPLETED, STATUS.PAID, STATUS.SETTLED].indexOf(order.status) !== -1) {
    list.push('escort');
  }
  return list;
}

/** 该角色能否看到此单 */
function canSee(order, actor) {
  if (!actor) return false;
  if (actor.role === 'opc') return true;
  if (audienceOf(order).indexOf(actor.role) === -1) return false;
  return matchesActor(order, actor);
}

function matchesActor(order, actor) {
  if (actor.role === 'escort') return order.escortId === actor.escortId;
  if (actor.role === 'customer') return order.customerId === actor.userId;
  return false;
}

// ---- 费用口径（元，含税，按次结算） ----
const SERVICE_ITEMS = Object.freeze([
  Object.freeze({ code: 'PRE_PLAN', name: '诊前规划与预约（远程）', unit: '次', price: 80, hours: 0.5 }),
  Object.freeze({ code: 'HALF_DAY', name: '院内陪同·半天（4 小时）', unit: '单', price: 260, hours: 4.0 }),
  Object.freeze({ code: 'FULL_DAY', name: '院内陪同·全天（8 小时）', unit: '单', price: 420, hours: 8.0 }),
  Object.freeze({ code: 'COMM_RECORD', name: '医患沟通协助与医嘱记录', unit: '单', price: 60, hours: 0.3 }),
  Object.freeze({ code: 'EXAM_ESCORT', name: '检查陪检（院内单项）', unit: '项', price: 100, hours: 1.5 }),
  Object.freeze({ code: 'PICKUP', name: '代取报告/代取药', unit: '次', price: 70, hours: 1.0 }),
  Object.freeze({ code: 'FOLLOWUP', name: '复诊提醒与随访（电话＋短信）', unit: '次', price: 30, hours: 0.2 }),
  Object.freeze({ code: 'REMOTE_CITY', name: '异地就医陪同（含接送）', unit: '单', price: 680, hours: 8.0 }),
]);
const ITEM_BY_CODE = new Map(SERVICE_ITEMS.map((i) => [i.code, i]));
const TRANSPORT_FEE = 22;
const EXTRA_HOUR_PRICE = 65;
const DISCOUNT_WARN = 0.9;

class DomainError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    this.extra = extra || {};
  }
}

function cents(yuan) {
  return Math.round(Number(yuan) * 100);
}

function yuan(c) {
  return (Number(c) / 100).toFixed(2);
}

/**
 * 应收明细：品项按目录价，交通通讯必收，现场加时/加项与优惠按同一口径计入；金额单位为分，避免浮点。
 * 计算唯一实现在 pricing.calculateCharge()，本函数只做入口转发。
 */
function buildCharges({ items, addons, extraHours, discount, freeTransport }) {
  // 延迟取用：pricing 反过来要用本文件的价目目录，加载期取会形成环
  return require('./pricing').calculateCharge({ items, addons, extraHours, discount, freeTransport });
}

/** 结算差额：应收 − 实收；为 0 才可结清 */
function settlementCheck(charges, paidCents) {
  const diff = charges.subtotal - paidCents;
  return { receivable: charges.subtotal, paid: paidCents, diff, balanced: diff === 0 };
}

/**
 * 服务端持久化结果的用户可读提示（双端一致）。
 * 成功：动作已被系统接受并落库；失败：未落库、可重试，不产生半截数据。
 */
function persistenceNotice(kind, payload) {
  if (kind === 'created') {
    return {
      tone: 'success',
      text: `订单已创建并落库（单号 ${payload.orderNo}），${payload.nextHint}`,
      persistedAt: payload.persistedAt,
      ticket: `DB#${payload.orderNo}/v${payload.version}`,
    };
  }
  if (kind === 'transition') {
    return {
      tone: 'success',
      text: `「${payload.label}」已提交并落库，当前状态：${STATUS_LABEL[payload.to]}`,
      persistedAt: payload.persistedAt,
      ticket: `DB#${payload.orderNo}/v${payload.version}`,
    };
  }
  if (kind === 'settled') {
    const { balanced, receivable, paid } = payload;
    if (!balanced) {
      return {
        tone: 'warning',
        text: `收款登记已保存，但账目未对平：应收 ${yuan(receivable)} 元、实收 ${yuan(paid)} 元，差额 ${yuan(receivable - paid)} 元，订单状态仍为「${STATUS_LABEL[STATUS.COMPLETED]}」`,
        persistedAt: payload.persistedAt,
        ticket: `DB#${payload.orderNo}/v${payload.version}`,
      };
    }
    return {
      tone: 'success',
      text: `订单已结清并落库：实收 ${yuan(paid)} 元，账目对平`,
      persistedAt: payload.persistedAt,
      ticket: `DB#${payload.orderNo}/v${payload.version}`,
    };
  }
  if (kind === 'rejected') {
    return {
      tone: 'error',
      text: `操作未生效（${payload.reason}），订单保持「${STATUS_LABEL[payload.status]}」，未产生数据变更`,
      persistedAt: null,
      ticket: null,
    };
  }
  throw new Error('unknown notice kind');
}

module.exports = {
  STATUS,
  STATUS_LABEL,
  ACTIONS,
  actionsFor,
  audienceOf,
  canSee,
  matchesActor,
  SERVICE_ITEMS,
  ITEM_BY_CODE,
  TRANSPORT_FEE,
  EXTRA_HOUR_PRICE,
  DISCOUNT_WARN,
  buildCharges,
  settlementCheck,
  persistenceNotice,
  DomainError,
  cents,
  yuan,
  randomUUID,
};
