'use strict';
/**
 * 订单状态取值域与流转白名单（双端、权限层、状态机、事件通道共用的唯一来源）。
 *
 * 八个状态：CREATED → ASSIGNED → ACCEPTED → IN_SERVICE → COMPLETED → PAID → SETTLED，另设 CANCELLED 终态。
 * 取值：大写下划线；标签：中文；业务日期按东八区。
 *
 * 三层一致性由本文件收敛：
 *   1) 角色命名：opc(经营者) / escort(陪诊员) / customer(客户)；
 *   2) 动作命名：dispatch / accept / reject / start / complete / settle / cancel；
 *   3) 状态命名：见 STATUS。
 * 任一层新增名称必须同时在本文件登记，否则契约校验直接失败。
 */

const STATUS = Object.freeze({
  CREATED: 'CREATED',             // 已下单（客户已建单，待派单）
  ASSIGNED: 'ASSIGNED',           // 已派单（已指派陪诊员，等待其确认接单）
  ACCEPTED: 'ACCEPTED',           // 已接单（陪诊员确认，进入行程）
  IN_SERVICE: 'IN_SERVICE',       // 陪诊中（到院签到开始服务）
  COMPLETED: 'COMPLETED',         // 已完成（服务结束，等待结算）
  PAID: 'PAID',                   // 已收款（收款记录已登记）
  SETTLED: 'SETTLED',             // 已结清（账目对平，订单闭环）
  CANCELLED: 'CANCELLED',         // 已取消（不可逆终态）
});

const STATUS_LABEL = Object.freeze({
  CREATED: '已下单',
  ASSIGNED: '已派单',
  ACCEPTED: '已接单',
  IN_SERVICE: '陪诊中',
  COMPLETED: '已完成',
  PAID: '已收款',
  SETTLED: '已结清',
  CANCELLED: '已取消',
});

const STATUS_VALUES = Object.freeze(Object.keys(STATUS));
const INITIAL_STATUS = STATUS.CREATED;
const TERMINAL = Object.freeze([STATUS.SETTLED, STATUS.CANCELLED]);

const ROLES = Object.freeze({ OPC: 'opc', ESCORT: 'escort', CUSTOMER: 'customer' });
const ROLE_LABEL = Object.freeze({ opc: 'OPC 经营者', escort: '陪诊员', customer: '客户' });
const ROLE_VALUES = Object.freeze(Object.keys(ROLES));

/**
 * 动作表。每行一个动作，服务端校验、前端按钮、权限点派生全部读这一张表。
 *   from：允许的起始状态；roles：可执行角色；to：目标状态；
 *   requires：必填载荷；permission：权限点（由状态派生，避免两处命名）；
 *   risk：服务端要求二次确认；evidence：该动作必须附带的可核实业务凭据。
 */
const ACTIONS = Object.freeze({
  dispatch: {
    from: [STATUS.CREATED],
    roles: [ROLES.OPC],
    to: STATUS.ASSIGNED,
    label: '指派陪诊员',
    requires: ['escortId'],
    permission: 'order.transition.assigned',
    evidence: [],
  },
  accept: {
    from: [STATUS.ASSIGNED],
    roles: [ROLES.ESCORT],
    to: STATUS.ACCEPTED,
    label: '确认接单',
    requires: [],
    permission: 'order.transition.accepted',
    evidence: [],
  },
  reject: {
    from: [STATUS.ASSIGNED],
    roles: [ROLES.ESCORT],
    to: STATUS.CREATED,
    label: '无法接单（退回派单池）',
    requires: ['rejectReason'],
    permission: 'order.transition.created',
    evidence: [],
  },
  start: {
    from: [STATUS.ACCEPTED],
    roles: [ROLES.ESCORT],
    to: STATUS.IN_SERVICE,
    label: '到院签到·开始陪诊',
    requires: ['location'],
    permission: 'order.transition.in_service',
    evidence: ['location'],
  },
  complete: {
    from: [STATUS.IN_SERVICE],
    roles: [ROLES.ESCORT],
    to: STATUS.COMPLETED,
    label: '结束陪诊',
    requires: ['summary'],
    permission: 'order.transition.completed',
    evidence: ['summary', 'photos'],
  },
  settle: {
    from: [STATUS.COMPLETED],
    roles: [ROLES.OPC],
    to: STATUS.PAID,
    label: '登记收款',
    requires: ['paidAmount', 'payMethod'],
    permission: 'order.transition.paid',
    evidence: ['paidAmount'],
  },
  cancel: {
    from: [STATUS.CREATED, STATUS.ASSIGNED, STATUS.ACCEPTED],
    roles: [ROLES.OPC, ROLES.CUSTOMER],
    to: STATUS.CANCELLED,
    label: '取消订单',
    requires: ['cancelReason'],
    permission: 'order.transition.cancelled',
    evidence: [],
    risk: true,
  },
});

const ACTION_IDS = Object.freeze(Object.keys(ACTIONS));

/** 目标状态 → 动作编号（事件与权限点共用） */
const ACTION_BY_TARGET = Object.freeze(
  ACTION_IDS.reduce((acc, id) => { acc[ACTIONS[id].to] = id; return acc; }, {}),
);

/** 状态流转白名单：state → [{ to, action, roles }] */
const TRANSITIONS = Object.freeze(
  STATUS_VALUES.reduce((acc, s) => {
    acc[s] = ACTION_IDS
      .filter((id) => ACTIONS[id].from.includes(s))
      .map((id) => Object.freeze({ to: ACTIONS[id].to, action: id, roles: ACTIONS[id].roles }));
    return acc;
  }, {}),
);

/** 状态机规格中的守卫条件（与 ACTIONS 同步维护，供文档与校验器读取） */
const GUARDS = Object.freeze({
  CREATED: '客户已提交下单且必填项（联系方式、就诊时间、服务品项）齐全；派单前须选择持证陪诊员且当日无在办订单',
  ASSIGNED: '仅被指派的陪诊员可确认接单或退回派单池',
  ACCEPTED: '须完成到院定位打卡才可开始服务',
  IN_SERVICE: '结束服务须提交陪诊小结（服务内容、医嘱转述、下次复诊时间），可附拍照留痕',
  COMPLETED: '登记收款须填写实收金额与收款方式',
  PAID: '实收 = 应收且账目核对通过才可结清',
  SETTLED: '终态，不可再流转',
  CANCELLED: '终态，取消单不计入收入，须记录取消原因',
});

/** 字段语义：状态切换时由服务端写入的系统字段（客户端不可写） */
const FIELD_SEMANTICS = Object.freeze({
  acceptedAt: 'ACCEPTED 时写入（陪诊员确认接单时间）',
  checkinAt: 'IN_SERVICE 时写入（到院签到时间）',
  checkoutAt: 'COMPLETED 时写入（服务结束时间）',
  paidAt: 'PAID 时写入（收款登记时间；SETTLED 保留）',
  settledAt: 'SETTLED 时写入（账目结清时间）',
  cancelReason: '仅 CANCELLED 非空，取自取消记录最近一条',
});

function isStatus(value) {
  return STATUS_VALUES.indexOf(value) !== -1;
}

function label(status) {
  return STATUS_LABEL[status] || String(status);
}

function isTerminal(status) {
  return TERMINAL.indexOf(status) !== -1;
}

/** 目标状态是否可达（只看状态机，不看角色） */
function reachable(from, to) {
  return (TRANSITIONS[from] || []).some((t) => t.to === to);
}

/**
 * 是否为合法流转（含收款对平的自动续接）。
 *
 * 契约里派发到「已收款」的 settle 动作，在应收与实收对平后由同一动作续接一步到「已结清」——
 * 这是收款与结清的唯一衔接路径（收款流水入账即对平，订单随账目闭环）。除此之外的一切跳步都不合法。
 */
function reachableStep(from, to) {
  if (reachable(from, to)) return true;
  return from === STATUS.PAID && to === STATUS.SETTLED;
}

/** 动作能否在给定状态下由给定角色执行 */
function canAct(actionId, status, role) {
  const a = ACTIONS[actionId];
  if (!a) return false;
  return a.from.indexOf(status) !== -1 && a.roles.indexOf(role) !== -1;
}

/** 某角色在某状态下可执行的动作（前端按钮集合的唯一来源） */
function actionsFor(status, role) {
  return ACTION_IDS
    .filter((id) => canAct(id, status, role))
    .map((id) => ({ id, label: ACTIONS[id].label, to: ACTIONS[id].to, risk: !!ACTIONS[id].risk }));
}

module.exports = {
  STATUS,
  STATUS_LABEL,
  STATUS_VALUES,
  INITIAL_STATUS,
  TERMINAL,
  ROLES,
  ROLE_LABEL,
  ROLE_VALUES,
  ACTIONS,
  ACTION_IDS,
  ACTION_BY_TARGET,
  TRANSITIONS,
  GUARDS,
  FIELD_SEMANTICS,
  isStatus,
  label,
  isTerminal,
  reachable,
  reachableStep,
  canAct,
  actionsFor,
};
