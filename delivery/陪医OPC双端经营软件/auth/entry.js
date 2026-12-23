'use strict';
/**
 * 登录身份判定与入口分配（服务端唯一实现，Web 管理后台与小程序共用）。
 *
 * 职责边界：
 * - 账号 → 业务属性：登录成功即按账号登记的角色判定「陪诊员」(escort) 还是「客户」(customer)，
 *   经营者(opc) 归入工作台侧。判定只认账号库里的角色，不认客户端传入的任何角色字段。
 * - 入口分配：一条会话只有一处落点（工作台 / 客户服务大厅 / Web 后台），由角色直接派生；
 *   同一个人若账号绑定多角色，可显式选择其一，但最终会话只留一个生效角色（单会话单身份）。
 * - 数据可见范围：按生效角色解出一句可执行的范围描述，供客户端首屏提示 + 服务端过滤复核。
 *
 * 与 auth/rbac-core.js 的分工：本文只做「身份 → 入口 / 范围」，逐动作的判权与结算仍归 rbac 层。
 */
const core = require('./rbac-core');

const SIDE = Object.freeze({ WORKBENCH: 'workbench', PORTAL: 'portal' });
const SIDE_LABEL = Object.freeze({ workbench: '陪同工作台', portal: '客户服务大厅' });

/** 角色 → 入口侧；未登记角色为 null（调用方须拒绝登录，而不是给一个默认入口） */
const ROLE_SIDE = Object.freeze({ opc: SIDE.WORKBENCH, escort: SIDE.WORKBENCH, customer: SIDE.PORTAL });

/** 入口侧 → 允许的角色（首屏请求带 side 时用于复核，防止前端改写侧别） */
const SIDE_ROLES = Object.freeze({ workbench: ['opc', 'escort'], portal: ['customer'] });

/**
 * 各角色的数据可见范围：只写「能看到谁的什么」，逐字段遮蔽仍由 rbac 的 projectFields 执行。
 * 每条都是可落到接口上的判据（all = 全部；self/assigned = 按归属键过滤）。
 */
const SCOPE = Object.freeze({
  opc: {
    orders: { filter: 'all', key: null, text: '全部订单（含未派单）' },
    customers: { filter: 'all', key: null, text: '全部客户档案' },
    settlement: { filter: 'all', key: null, text: '全部收费单与对账台账' },
    stats: { filter: 'all', key: null, text: '全量经营统计' },
  },
  escort: {
    orders: { filter: 'assigned', key: 'escortId', text: '仅派给本人的订单' },
    customers: { filter: 'assigned', key: 'escortId', text: '仅本人正在服务的客户档案' },
    settlement: { filter: 'own', key: 'orderId', text: '仅本人订单的收费单' },
    stats: { filter: 'none', key: null, text: '不提供经营统计' },
  },
  customer: {
    orders: { filter: 'self', key: 'customerId', text: '仅本人（含本人代订）订单' },
    customers: { filter: 'self', key: 'userId', text: '仅本人档案' },
    settlement: { filter: 'self', key: 'customerId', text: '仅本人订单的费用明细' },
    stats: { filter: 'none', key: null, text: '不提供经营统计' },
  },
});

function sideOf(role) {
  const r = core.normalizeRole(role);
  return Object.prototype.hasOwnProperty.call(ROLE_SIDE, r) ? ROLE_SIDE[r] : null;
}

function scopeOf(role) {
  const r = core.normalizeRole(role);
  return Object.prototype.hasOwnProperty.call(SCOPE, r) ? SCOPE[r] : null;
}

/**
 * 从账号登记信息构造可登录角色清单：roles 数组优先，单 role 兜底。
 * 顺序保持登记顺序，首项为默认生效角色。
 */
function declaredRoles(account) {
  const raw = Array.isArray(account && account.roles) && account.roles.length
    ? account.roles
    : [account && account.role];
  const out = [];
  raw.forEach((r) => {
    const n = core.normalizeRole(r);
    if (!n || !core.roleExists(n) || out.indexOf(n) !== -1) return;
    out.push(n);
  });
  return out;
}

/**
 * 登录后决定入口与生效角色。
 * @param {object} account 账号库记录（含 role / roles）
 * @param {string} [requestedRole] 客户端显式选择的角色（仅当该账号确实登记了此角色才生效）
 * @returns {{ok:true, role:string, side:string, sideLabel:string, alternatives:string[], scope:object}
 *          |{ok:false, reason:string}}
 */
function resolveEntry(account, requestedRole) {
  const roles = declaredRoles(account);
  if (!roles.length) return { ok: false, reason: 'account_without_role' };
  // 账号默认身份取登记的单角色（role）；仅当无默认时才取角色清单首项
  let role = core.normalizeRole(account && account.role);
  if (roles.indexOf(role) === -1) role = roles[0];
  if (requestedRole !== undefined && requestedRole !== null && requestedRole !== '') {
    const want = core.normalizeRole(requestedRole);
    if (roles.indexOf(want) === -1) return { ok: false, reason: 'role_not_bound_to_account' };
    role = want;
  }
  const side = sideOf(role);
  if (!side) return { ok: false, reason: 'unknown_role' };
  return {
    ok: true,
    role,
    side,
    sideLabel: SIDE_LABEL[side],
    alternatives: roles.filter((r) => r !== role),
    scope: scopeOf(role),
  };
}

/**
 * 首屏请求侧的复核：请求声明 side 时必须落在该侧允许的角色内；
 * 不声明则按会话角色推导（小程序两个页面同路径，用 side 区分首屏口径）。
 * @returns {{ok:true, side:string}|{ok:false, reason:string}}
 */
function checkSide(role, requestedSide) {
  const actual = sideOf(role);
  if (!actual) return { ok: false, reason: 'unknown_role' };
  const want = typeof requestedSide === 'string' && requestedSide ? requestedSide : actual;
  if (!Object.prototype.hasOwnProperty.call(SIDE_ROLES, want)) return { ok: false, reason: 'unknown_side' };
  if (SIDE_ROLES[want].indexOf(core.normalizeRole(role)) === -1) return { ok: false, reason: 'side_role_mismatch' };
  return { ok: true, side: want };
}

/** 归属过滤：订单是否在本人可见范围内（与 backend/src/domains.js 的 canSee 判据一致） */
function inScope(role, subject, resource) {
  const r = core.normalizeRole(role);
  if (r === 'opc') return true;
  if (!subject || !resource) return false;
  if (r === 'escort') return !!resource.escortId && resource.escortId === (subject.escortId || subject.userId);
  if (r === 'customer') return !!resource.customerId && resource.customerId === subject.userId;
  return false;
}

module.exports = {
  SIDE,
  SIDE_LABEL,
  SIDE_ROLES,
  ROLE_SIDE,
  SCOPE,
  sideOf,
  scopeOf,
  declaredRoles,
  resolveEntry,
  checkSide,
  inScope,
};
