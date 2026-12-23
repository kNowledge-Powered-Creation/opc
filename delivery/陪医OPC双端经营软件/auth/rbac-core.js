'use strict';
/**
 * 陪医经营软件 · 角色上下文与权限规则层（服务端 / 前端 / 小程序共用同一份规则）
 *
 * 设计口径：
 * - 角色三档：OPC 经营者(opc)、陪诊员(escort)、客户(customer)。
 * - 权限点按「动作」粒度声明，动作名统一 `模块.操作`；订单状态流转动作 `order.transition.<目标状态>`。
 * - 状态取值域、流转白名单、动作表一律取 contract/status-contract.js，本文件不另立第二套名称。
 * - Web 管理后台与小程序加载同一份 PERMISSIONS/ROLE_PERMISSIONS，
 *   前端用 can() 决定按钮显隐，服务端用卫兵(guard) 在状态变更前强制执行，双端判据一致。
 *
 * 本文件无外部依赖，可直接在 Node 服务端 require，也可经 rbac-client.js 在浏览器/小程序内使用。
 */

const contract = require('../contract/status-contract');

const ROLES = Object.freeze({
  OPC: 'opc',
  ESCORT: 'escort',
  CUSTOMER: 'customer'
});

const ROLE_LABELS = Object.freeze({
  opc: 'OPC 经营者',
  escort: '陪诊员',
  customer: '客户'
});

/** 订单状态（取值域与标签直接取统一契约，禁止本文件自建名称） */
const ORDER_STATUS = contract.STATUS;
const ORDER_STATUS_LABELS = contract.STATUS_LABEL;

/**
 * 权限点登记表。新增功能时只在两处登记：本表 + PERMISSION_GROUPS，再挂到角色上。
 * risk=true 的动作服务端要求二次确认（前端据此弹确认框）。
 */
const PERMISSIONS = Object.freeze({
  // 经营总览
  'dashboard.view': { group: 'dashboard', label: '查看经营总览' },
  'dashboard.viewFinance': { group: 'dashboard', label: '查看营收与利润明细' },

  // 获客
  'lead.view': { group: 'lead', label: '查看客户线索' },
  'lead.viewAll': { group: 'lead', label: '查看全部线索（含他人来源）' },
  'lead.create': { group: 'lead', label: '登记客户线索' },
  'lead.followup': { group: 'lead', label: '记录线索跟进' },
  'lead.convert': { group: 'lead', label: '线索转客户' },
  'lead.discard': { group: 'lead', label: '标记线索无效', risk: true },
  'channel.view': { group: 'lead', label: '查看获客渠道数据' },
  'channel.manage': { group: 'lead', label: '维护获客渠道与推广素材' },
  'promotion.manage': { group: 'lead', label: '维护渠道推广活动与客户自助登记入口' },

  // 客户档案
  'customer.view': { group: 'customer', label: '查看本人相关客户档案' },
  'customer.viewAll': { group: 'customer', label: '查看全部客户档案' },
  'customer.edit': { group: 'customer', label: '新建/编辑客户档案' },
  'customer.export': { group: 'customer', label: '导出客户档案', risk: true },
  'customer.erase': { group: 'customer', label: '客户信息删除请求处理', risk: true },
  'customer.viewSelf': { group: 'customer', label: '查看本人资料' },
  'customer.editSelf': { group: 'customer', label: '修改本人资料（含就诊人）' },

  // 订单 / 派单
  'order.create': { group: 'order', label: '为客户下单' },
  'order.createSelf': { group: 'order', label: '本人下单（小程序客户端）' },
  'order.view': { group: 'order', label: '查看本人相关订单' },
  'order.viewAll': { group: 'order', label: '查看全部订单' },
  'order.viewAssigned': { group: 'order', label: '查看派给自己的订单' },
  'order.assign': { group: 'order', label: '派单给陪诊员' },
  'order.reassign': { group: 'order', label: '改派陪诊员', risk: true },
  'order.markPaid': { group: 'order', label: '登记客户已付款', risk: true },
  'order.contactCustomer': { group: 'order', label: '查看客户联系方式', risk: true },
  'order.transition.created': { group: 'order', label: '订单退回待派单（无法接单）' },
  'order.transition.assigned': { group: 'order', label: '派单（转已派单）' },
  'order.transition.accepted': { group: 'order', label: '确认接单' },
  'order.transition.in_service': { group: 'order', label: '到院签到·开始陪诊' },
  'order.transition.completed': { group: 'order', label: '结束陪诊·提交记录' },
  'order.transition.paid': { group: 'order', label: '登记收款', risk: true },
  'order.transition.settled': { group: 'order', label: '确认结清', risk: true },
  'order.transition.cancelled': { group: 'order', label: '取消订单', risk: true },
  'order.lifecycleView': { group: 'order', label: '查看订单生命周期台账与状态变化流水' },
  'order.export': { group: 'order', label: '导出订单状态变化流水', risk: true },

  // 陪诊流程留痕
  'visit.view': { group: 'visit', label: '查看陪诊记录' },
  'visit.viewAll': { group: 'visit', label: '查看全部陪诊记录' },
  'visit.viewOwn': { group: 'visit', label: '查看本人订单的陪诊过程记录' },
  'visit.write': { group: 'visit', label: '填写就诊流程/医嘱转述记录' },
  'visit.notify': { group: 'visit', label: '向家属同步进展' },
  'visit.upload': { group: 'visit', label: '上传凭证照片' },

  // 结算收费
  'settlement.view': { group: 'settlement', label: '查看收费单' },
  'settlement.viewOwn': { group: 'settlement', label: '查看本人订单收费单' },
  'settlement.viewAll': { group: 'settlement', label: '查看全部收费单' },
  'settlement.create': { group: 'settlement', label: '生成收费单' },
  'settlement.adjust': { group: 'settlement', label: '加项/折扣调整', risk: true },
  'settlement.recordReceipt': { group: 'settlement', label: '登记收款记录', risk: true },
  'settlement.void': { group: 'settlement', label: '作废收费单', risk: true },
  'settlement.reconcile': { group: 'settlement', label: '执行账目对账与查看对平结果', risk: true },
  'settlement.readjust': { group: 'settlement', label: '差异转账目调整并审核', risk: true },
  'settlement.settleCompanion': { group: 'settlement', label: '陪诊员结算发放', risk: true },

  // 数据统计
  'stats.view': { group: 'stats', label: '查看经营统计' },
  'stats.export': { group: 'stats', label: '导出统计报表', risk: true },

  // 系统设置
  'user.manage': { group: 'system', label: '管理员工账号（陪诊员）' },
  'role.manage': { group: 'system', label: '调整角色授权', risk: true },
  'pricing.manage': { group: 'system', label: '维护服务价目' },
  'audit.view': { group: 'system', label: '查看操作日志' },
  'report.view': { group: 'system', label: '查看服务报告' }
});

const PERMISSION_GROUPS = Object.freeze({
  dashboard: '经营总览',
  lead: '获客',
  customer: '客户档案',
  order: '订单/派单',
  visit: '陪诊流程',
  settlement: '结算收费',
  stats: '数据统计',
  system: '系统设置'
});

const ESCORT_PERMISSIONS = Object.freeze([
  'order.viewAssigned', 'order.contactCustomer',
  'order.transition.created', 'order.transition.accepted', 'order.transition.in_service', 'order.transition.completed',
  'order.lifecycleView',
  'visit.view', 'visit.write', 'visit.notify', 'visit.upload',
  'settlement.viewOwn',
  'customer.view', 'customer.edit',
  'lead.create', 'lead.followup',
  'dashboard.view', 'report.view'
]);

const CUSTOMER_PERMISSIONS = Object.freeze([
  'order.createSelf', 'order.view', 'order.lifecycleView',
  'order.transition.cancelled',
  'visit.view', 'visit.viewOwn',
  'settlement.viewOwn',
  'customer.viewSelf', 'customer.editSelf'
]);

/** 角色 → 权限矩阵。opc 显式全量登记，便于审计与导出。 */
const ROLE_PERMISSIONS = Object.freeze({
  opc: Object.freeze(Object.keys(PERMISSIONS)),
  escort: ESCORT_PERMISSIONS,
  customer: CUSTOMER_PERMISSIONS
});

// 旧称映射：历史账号数据里出现 owner/companion 时统一折算，避免双份名称并存
const ROLE_ALIASES = Object.freeze({ owner: 'opc', companion: 'escort' });

/** 订单状态机：直接由统一契约派生（状态 → 允许的目标状态） */
const ORDER_TRANSITIONS = Object.freeze(
  contract.STATUS_VALUES.reduce((acc, st) => {
    acc[st] = Object.freeze((contract.TRANSITIONS[st] || []).map((t) => t.to));
    return acc;
  }, {})
);

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeRole(role) {
  const r = typeof role === 'string' ? role.trim().toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(ROLE_ALIASES, r) ? ROLE_ALIASES[r] : r;
}

function roleExists(role) {
  return has(ROLE_PERMISSIONS, normalizeRole(role));
}

function permissionsOf(role) {
  const r = normalizeRole(role);
  return has(ROLE_PERMISSIONS, r) ? ROLE_PERMISSIONS[r].slice() : [];
}

function isActionRegistered(action) {
  return typeof action === 'string' && has(PERMISSIONS, action);
}

/**
 * 纯函数判权：只看角色与显式授权，不读外部状态。
 * @param {{role:string, permissions?:string[]}} identity
 * @param {string} action
 * @returns {{allowed:boolean, reason?:string}}
 */
function checkPermission(identity, action) {
  if (!identity || typeof identity !== 'object') {
    return { allowed: false, reason: 'no_identity' };
  }
  const role = normalizeRole(identity.role);
  if (!has(ROLE_PERMISSIONS, role)) {
    return { allowed: false, reason: 'unknown_role' };
  }
  if (!isActionRegistered(action)) {
    return { allowed: false, reason: 'unknown_action' };
  }
  const granted = identity.permissions;
  if (!Array.isArray(granted)) {
    return { allowed: false, reason: 'identity_missing_permissions' };
  }
  // 角色上限：holder 的显式授权不得越过角色矩阵（防止前端伪造超权令牌）
  if (ROLE_PERMISSIONS[role].indexOf(action) === -1) {
    return { allowed: false, reason: 'role_not_granted' };
  }
  if (granted.indexOf(action) === -1) {
    return { allowed: false, reason: 'not_granted' };
  }
  return { allowed: true };
}

function can(identity, action) {
  return checkPermission(identity, action).allowed;
}

/** 可展示按钮集合：按给定动作清单过滤（前端渲染时一次算出） */
function allowedActions(identity, actions) {
  if (!Array.isArray(actions)) return [];
  return actions.filter((a) => can(identity, a));
}

function deniedReasonText(reason) {
  const map = {
    no_identity: '未登录或身份失效，请重新登录',
    unknown_role: '账号角色异常，请联系经营者核对',
    unknown_action: '操作不存在，请刷新页面',
    identity_missing_permissions: '身份信息不完整，请重新登录',
    role_not_granted: '当前角色无此操作权限',
    not_granted: '当前账号未被授予该权限',
    invalid_status: '订单当前状态不允许该操作',
    not_transition: '订单状态流转路径不允许该操作',
    not_assignee: '该订单未派给你，无法执行',
    not_owner_of_record: '该订单不属于你，无法执行',
    no_resource: '订单不存在或已被删除',
    identity_mismatch: '身份信息与实际账号不一致'
  };
  return map[reason] || '操作被拒绝';
}

/**
 * 订单状态流转判权（状态变更前唯一入口）：
 * 1) 动作是否登记 2) 角色是否被授予 3) 当前状态 → 目标状态是否在状态机内
 * 4) 归属校验：陪诊员只能操作派给自己的单；客户只能操作自己的单
 * 归属由调用方以 resource 传入（{customerId, escortId}），身份从 identity 取。
 */
function checkTransition(identity, order, toStatus) {
  if (!order || typeof order !== 'object') {
    return { allowed: false, reason: 'no_resource' };
  }
  const target = String(toStatus || '');
  if (!has(ORDER_TRANSITIONS, order.status)) {
    return { allowed: false, reason: 'invalid_status' };
  }
  const reachable = ORDER_TRANSITIONS[order.status] || [];
  if (reachable.indexOf(target) === -1) {
    return { allowed: false, reason: 'not_transition' };
  }
  const perm = 'order.transition.' + target;
  const base = checkPermission(identity, perm);
  if (!base.allowed) return base;

  const role = normalizeRole(identity.role);
  if (role === ROLES.ESCORT) {
    if (!order.escortId || order.escortId !== identity.userId) {
      return { allowed: false, reason: 'not_assignee' };
    }
  } else if (role === ROLES.CUSTOMER) {
    if (!order.customerId || order.customerId !== identity.userId) {
      return { allowed: false, reason: 'not_owner_of_record' };
    }
  }
  return { allowed: true };
}

/** 有限字段（union）：按角色裁掉无权查看的字段，双端序列化共用 */
const SENSITIVE_FIELD_PERMISSION = Object.freeze({
  contactPhone: 'order.contactCustomer',
  contactName: 'order.contactCustomer',
  address: 'order.contactCustomer',
  amount: 'settlement.view',
  companionSettlement: 'settlement.viewOwn',
  commission: 'settlement.viewAll'
});

function projectFields(identity, resource, fields) {
  if (!resource || typeof resource !== 'object') return {};
  const out = {};
  Object.keys(fields).forEach((f) => {
    const need = fields[f];
    if (!need || can(identity, need)) {
      if (has(resource, f)) out[f] = resource[f];
    }
  });
  return out;
}

function identityPayload(identity) {
  const role = normalizeRole(identity && identity.role);
  return {
    role,
    roleLabel: ROLE_LABELS[role] || '',
    userId: identity ? identity.userId : null,
    displayName: identity ? identity.displayName || '' : '',
    permissions: permissionsOf(role)
  };
}

module.exports = {
  ROLES,
  ROLE_LABELS,
  ORDER_STATUS,
  ORDER_STATUS_LABELS,
  ORDER_TRANSITIONS,
  PERMISSIONS,
  PERMISSION_GROUPS,
  ROLE_PERMISSIONS,
  normalizeRole,
  roleExists,
  permissionsOf,
  isActionRegistered,
  checkPermission,
  can,
  allowedActions,
  deniedReasonText,
  checkTransition,
  projectFields,
  SENSITIVE_FIELD_PERMISSION,
  ROLE_ALIASES,
  identityPayload
};
