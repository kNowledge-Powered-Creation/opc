'use strict';
/**
 * 陪诊过程记录契约（到院、就诊、检查、取药等节点时间与留痕内容）。
 *
 * 一条过程记录 = 一笔订单在某个陪诊节点上的留痕，硬约束：
 *   1) 归属：每条记录必须带 orderId，且 orderId 必须是已存在的订单（无订单归属的记录一律不落库）；
 *   2) 节点：节点类型只能取 VISIT_NODES 中登记的值；同一订单同一节点类型只允许一条有效记录（重录即覆盖，保留上次内容）；
 *   3) 时间：occurredAt 由服务端签发（不接受客户端改写），不早于订单创建时间、不晚于录入时刻 + 允许偏差；
 *   4) 录入：谁能录（角色 + 订单归属）、必填字段、留痕内容（文字 + 影像）由本文件唯一登记；
 *   5) 可见：opc 全量；客户只看自己单；陪诊员只看派给自己的单；敏感联系方式按角色遮蔽。
 *
 * 过程完成状态由「过程节点完成度」派生，不单独落库：
 *   READY(未开始) → IN_PROGRESS(进行中) → DONE(过程完成，全部必录节点已留痕)；
 *   订单进入终态（已结清/已取消）后不再派生 IN_PROGRESS。
 */

const NODE_TYPES = Object.freeze({
  ARRIVE: 'ARRIVE',             // 到院
  REGISTER: 'REGISTER',         // 挂号
  CONSULT: 'CONSULT',           // 就诊
  EXAM: 'EXAM',                 // 检查
  PAY: 'PAY',                   // 缴费
  PHARMACY: 'PHARMACY',         // 取药
  REPORT: 'REPORT',             // 取报告
  INSTRUCTION: 'INSTRUCTION',   // 医嘱转述
  LEAVE: 'LEAVE',               // 离院
});

const NODE_LABEL = Object.freeze({
  ARRIVE: '到院',
  REGISTER: '挂号',
  CONSULT: '就诊',
  EXAM: '检查',
  PAY: '缴费',
  PHARMACY: '取药',
  REPORT: '取报告',
  INSTRUCTION: '医嘱转述',
  LEAVE: '离院',
});

/** 节点登记：seq 决定时间线顺序；required 表示计入「过程完成」判据；needs 为留痕类型 */
const VISIT_NODES = Object.freeze({
  ARRIVE: Object.freeze({ seq: 1, required: true, needs: ['location'], label: NODE_LABEL.ARRIVE, hint: '到院定位打卡，记录到达院区的时间与位置' }),
  REGISTER: Object.freeze({ seq: 2, required: false, needs: [], label: NODE_LABEL.REGISTER, hint: '取号/挂号完成情况' }),
  CONSULT: Object.freeze({ seq: 3, required: true, needs: ['content'], label: NODE_LABEL.CONSULT, hint: '就诊科室、医生、主要诉求与结论' }),
  EXAM: Object.freeze({ seq: 4, required: false, needs: ['content'], label: NODE_LABEL.EXAM, hint: '检查项目、排队与完成情况' }),
  PAY: Object.freeze({ seq: 5, required: false, needs: ['content'], label: NODE_LABEL.PAY, hint: '院内缴费项目与金额' }),
  PHARMACY: Object.freeze({ seq: 6, required: false, needs: ['content'], label: NODE_LABEL.PHARMACY, hint: '取药窗口、药品种类与服用说明' }),
  REPORT: Object.freeze({ seq: 7, required: false, needs: ['content'], label: NODE_LABEL.REPORT, hint: '报告领取时间与去向' }),
  INSTRUCTION: Object.freeze({ seq: 8, required: true, needs: ['content'], label: NODE_LABEL.INSTRUCTION, hint: '医嘱原话转述、复诊时间、注意事项' }),
  LEAVE: Object.freeze({ seq: 9, required: false, needs: ['content'], label: NODE_LABEL.LEAVE, hint: '离院时间与交接方式' }),
});

const NODE_VALUES = Object.freeze(Object.keys(VISIT_NODES));
const REQUIRED_NODES = Object.freeze(NODE_VALUES.filter((k) => VISIT_NODES[k].required));
const NODE_ORDER = Object.freeze(NODE_VALUES.slice().sort((a, b) => VISIT_NODES[a].seq - VISIT_NODES[b].seq));

const RECORD_STATUS = Object.freeze({
  READY: 'READY',               // 未开始（订单未进入陪诊）
  IN_PROGRESS: 'IN_PROGRESS',   // 进行中（已到院，必录节点未齐）
  DONE: 'DONE',                 // 过程完成（必录节点全部留痕）
});

const RECORD_STATUS_LABEL = Object.freeze({
  READY: '未开始',
  IN_PROGRESS: '进行中',
  DONE: '过程完成',
});

/**
 * 录入动作表：谁能在什么订单状态下录哪个节点。
 *   roles：可录角色；fromStatus：允许录该节点的订单状态；requires：必填字段；
 *   evidence：必须附带的留痕（content=文字说明，photos=现场照片，location=定位）。
 */
const RECORD_ACTIONS = Object.freeze({
  ARRIVE: Object.freeze({ roles: ['escort'], fromStatus: ['ACCEPTED', 'IN_SERVICE'], requires: ['location'], evidence: ['location'] }),
  REGISTER: Object.freeze({ roles: ['escort'], fromStatus: ['IN_SERVICE'], requires: ['content'], evidence: ['content'] }),
  CONSULT: Object.freeze({ roles: ['escort'], fromStatus: ['IN_SERVICE'], requires: ['content'], evidence: ['content'] }),
  EXAM: Object.freeze({ roles: ['escort'], fromStatus: ['IN_SERVICE'], requires: ['content'], evidence: ['content', 'photos'] }),
  PAY: Object.freeze({ roles: ['escort'], fromStatus: ['IN_SERVICE'], requires: ['content'], evidence: ['content'] }),
  PHARMACY: Object.freeze({ roles: ['escort'], fromStatus: ['IN_SERVICE'], requires: ['content'], evidence: ['content', 'photos'] }),
  REPORT: Object.freeze({ roles: ['escort'], fromStatus: ['IN_SERVICE', 'COMPLETED'], requires: ['content'], evidence: ['content'] }),
  INSTRUCTION: Object.freeze({ roles: ['escort'], fromStatus: ['IN_SERVICE'], requires: ['content'], evidence: ['content'] }),
  LEAVE: Object.freeze({ roles: ['escort'], fromStatus: ['IN_SERVICE', 'COMPLETED'], requires: ['content'], evidence: ['content'] }),
  /** 订单流转自动留痕：不经过录入接口，由动作链路在状态变更成功后写入 */
  SYSTEM: Object.freeze({ roles: ['opc', 'escort', 'customer'], fromStatus: [], requires: [], evidence: [], system: true }),
});

/** 动作 → 自动留痕（订单状态流转成功后由服务端补写的过程节点） */
const AUTO_RECORDS = Object.freeze({
  start: Object.freeze({ node: 'ARRIVE', content: '到院签到·开始陪诊' }),
  reject: Object.freeze({ node: 'LEAVE', content: '陪诊员无法接单，订单退回派单池' }),
  cancel: Object.freeze({ node: 'LEAVE', content: '订单取消' }),
  complete: Object.freeze({ node: 'CONSULT', content: null }), // content 取自陪诊小结
});

const FIELD_LABEL = Object.freeze({
  content: '留痕内容',
  photos: '现场照片',
  location: '到院定位',
  orderId: '订单编号',
  occurredAt: '节点时间',
});

const CONTENT_MAX = 500;
const PHOTOS_MAX = 9;

function isNode(value) {
  return NODE_VALUES.indexOf(value) !== -1;
}

function label(nodeType) {
  return NODE_LABEL[nodeType] || String(nodeType);
}

function meta(nodeType) {
  return VISIT_NODES[nodeType] || null;
}

function fieldLabel(f) {
  return FIELD_LABEL[f] || f;
}

/**
 * 过程完成度：必录节点留痕数量 / 必录节点总数，并给出当前过程状态。
 * @param {Array<{nodeType:string}>} records 该订单的有效过程记录
 * @param {string|null} orderState 订单状态（用于判定「未开始」与终态）
 */
function progressOf(records, orderState) {
  const doneSet = new Set((records || []).map((r) => r.nodeType));
  const doneRequired = REQUIRED_NODES.filter((n) => doneSet.has(n));
  const missing = REQUIRED_NODES.filter((n) => !doneSet.has(n)).map((n) => ({ node: n, label: label(n) }));
  const doneOptional = NODE_VALUES.filter((n) => !VISIT_NODES[n].required && doneSet.has(n));
  let state;
  if (missing.length === 0) state = RECORD_STATUS.DONE;
  else if (orderState === 'IN_SERVICE' || orderState === 'COMPLETED' || doneSet.size > 0) state = RECORD_STATUS.IN_PROGRESS;
  else state = RECORD_STATUS.READY;
  return {
    state,
    stateLabel: RECORD_STATUS_LABEL[state],
    requiredTotal: REQUIRED_NODES.length,
    requiredDone: doneRequired.length,
    percent: Math.round((doneRequired.length / REQUIRED_NODES.length) * 100),
    missing,
    doneNodes: NODE_ORDER.filter((n) => doneSet.has(n)),
    optionalDone: doneOptional,
    nodeTotal: NODE_VALUES.length,
    recordedNodes: doneSet.size,
  };
}

/**
 * 节点时间线：把已留痕节点与未留痕的必录节点合并成可回溯视图（空缺节点明确标注）。
 */
function timelineOf(records, orderState) {
  const byNode = new Map();
  for (const r of records || []) byNode.set(r.nodeType, r);
  const prog = progressOf(records, orderState);
  const timeline = NODE_ORDER.map((n) => {
    const r = byNode.get(n);
    const def = VISIT_NODES[n];
    return {
      node: n,
      label: def.label,
      required: def.required,
      hint: def.hint,
      done: !!r,
      recordId: r ? r.id : null,
      version: r ? r.version : null,
      occurredAt: r ? r.occurredAt : null,
      content: r ? r.content : null,
      photos: r ? r.photos.slice() : [],
      operatorRole: r ? r.operatorRole : null,
      operatorName: r ? r.operatorName : null,
      location: r && r.location ? { latitude: r.location.latitude, longitude: r.location.longitude } : null,
      source: r ? r.source : null,
    };
  });
  return { progress: prog, timeline };
}

module.exports = {
  NODE_TYPES,
  NODE_LABEL,
  VISIT_NODES,
  NODE_VALUES,
  REQUIRED_NODES,
  NODE_ORDER,
  RECORD_STATUS,
  RECORD_STATUS_LABEL,
  RECORD_ACTIONS,
  AUTO_RECORDS,
  FIELD_LABEL,
  CONTENT_MAX,
  PHOTOS_MAX,
  isNode,
  label,
  meta,
  fieldLabel,
  progressOf,
  timelineOf,
};
