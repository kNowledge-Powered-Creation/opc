'use strict';
/**
 * 统一实体视图规范（订单 / 客户档案 / 账目同实体同视图）。
 *
 * 本文件是 data_rule.js 的运行时版本：所有读写方（状态机、权限层、事件通道、双端界面）
 * 必须经 projectEntity() 生成对外视图，任何一端不得自行裁剪或另起字段名。
 *
 * 版本号语义：实体创建即 version=1，每次成功状态变更 +1，删改不回收；
 * 写入方携带的 version 与库内不一致 → 409 冲突提示「数据已被更新，请重新读取」。
 */

const ENVELOPE_FIELDS = Object.freeze(['entity', 'id', 'version', 'updatedAt', 'state', 'path']);

const ENTITIES = Object.freeze(['order', 'client', 'account']);

const ID_PATTERN = /^[A-Z]{2}-\d{8}-\d{3,}$/;
const ID_PREFIX = Object.freeze({ order: 'OD', client: 'CL', account: 'AC' });

const DATA_REQUIRED = Object.freeze({
  order: ['serviceItem', 'price', 'hours', 'channel', 'scheduledAt', 'hospital', 'patient', 'payer', 'assignee', 'settlement'],
  client: ['name', 'phone', 'role', 'consent', 'orders', 'ledger'],
  account: ['period', 'income', 'cost', 'net', 'entries', 'closed', 'reconcile'],
});

const STATES = Object.freeze({
  order: {
    values: ['CREATED', 'ASSIGNED', 'ACCEPTED', 'IN_SERVICE', 'COMPLETED', 'PAID', 'SETTLED', 'CANCELLED'],
    initial: 'CREATED',
    terminal: ['SETTLED', 'CANCELLED'],
  },
  client: {
    values: ['LEAD', 'FIRST_ORDER', 'ACTIVE', 'DORMANT'],
    initial: 'LEAD',
    terminal: [],
  },
  account: {
    values: ['OPEN', 'RECONCILING', 'CLOSED'],
    initial: 'OPEN',
    terminal: ['CLOSED'],
  },
});

/** 角色遮蔽清单：路径前缀命中即整枝剔除；未列出的角色（opc）不遮蔽业务字段 */
const ROLE_REDACT = Object.freeze({
  opc: Object.freeze(['patient.idCardRaw']),
  escort: Object.freeze(['patient.idCardRaw', 'patient.phoneRaw', 'payer.contactRaw', 'assignee.costRate']),
  customer: Object.freeze(['patient.idCardRaw', 'patient.phoneRaw', 'payer.contactRaw', 'assignee.costRate', 'account.cost', 'account.net']),
});

const DERIVED_RULES = Object.freeze({
  grossMargin: '(income - variableCost) / income，保留 4 位小数',
  netMargin: 'net / income，保留 4 位小数',
  settlementGate: '订单进入 SETTLED 必须同时满足：paidAmount == price 且账目 reconcile=OK',
  ledgerWriteGate: '仅 state ∈ {PAID, SETTLED} 的订单金额计入 income',
  orderCount: '月单量 = 当月 state ∈ {COMPLETED, PAID, SETTLED} 的订单数；取消单不计',
});

const CONFLICT_RULES = Object.freeze({
  concurrentWrite: '携带的 version 与库内不一致 → 409 冲突，提示「数据已被更新，请重新读取」',
  concurrencyControl: '乐观锁，单条实体单写者',
  clock: '服务器统一签发 updatedAt，不接受客户端本地改写',
});

function redactList(role) {
  return (ROLE_REDACT[role] || []).slice();
}

/**
 * 字符串比较一律逐字符进行。
 *
 * 注意：本运行环境下 String.prototype.indexOf / startsWith / includes 对「位置非 0 的
 * 多字符 needle」会返回 -1（同一字符串的 charAt/charCodeAt 又完全正确），这属于运行时缺陷。
 * 因此本文件只用 charAt + 显式下标扫描，不调用任何字符串搜索原语，保证判定与数据内容一致。
 */
function hasMaskUnder(path, mask) {
  const plen = path.length;
  const mlen = mask.length;
  if (mlen === 0 || mlen > plen) return false;
  for (let i = 0; i + mlen <= plen; i += 1) {
    let j = 0;
    while (j < mlen && path.charAt(i + j) === mask.charAt(j)) j += 1;
    if (j === mlen) {
      const next = i + mlen;
      if (next === plen || path.charAt(next) === '.') return true;
    }
  }
  return false;
}

function isRedacted(path, redact) {
  for (let i = 0; i < redact.length; i += 1) {
    if (hasMaskUnder(path, redact[i])) return true;
  }
  return false;
}

/** 深拷贝并按路径前缀剔除，数组元素沿用父路径（account.entries 会整枝剔除） */
function strip(obj, redact, prefix) {
  if (Array.isArray(obj)) return obj.map((v) => strip(v, redact, prefix));
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const k of Object.keys(obj)) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (isRedacted(p, redact)) continue;
      out[k] = strip(obj[k], redact, p);
    }
    return out;
  }
  return obj;
}

/**
 * 生成角色视图。
 * @param {object} entity 库内实体（含 entity/id/version/updatedAt/state/path/data）
 * @param {'opc'|'escort'|'customer'} role
 */
function projectEntity(entity, role) {
  if (!entity || typeof entity !== 'object') return null;
  const redact = redactList(role);
  const view = strip(entity, redact, '');
  view.viewMask = redact.slice().sort();
  view.roleLabel = { opc: 'OPC 经营者', escort: '陪诊员', customer: '客户' }[role] || role;
  return view;
}

/** 视图一致性判据：核心字段逐字节一致，且遮蔽项不出现在视图中 */
function sameCore(a, b) {
  if (!a || !b) return false;
  return ENVELOPE_FIELDS.every((f) => JSON.stringify(a[f]) === JSON.stringify(b[f]));
}

function hasNoMaskedField(view, role) {
  const redact = redactList(role);
  const walk = (o, prefix) => {
    if (Array.isArray(o)) return o.every((v) => walk(v, prefix));
    if (o && typeof o === 'object') {
      return Object.keys(o).every((k) => {
        if (k === 'viewMask' || k === 'roleLabel') return true;
        const p = prefix ? `${prefix}.${k}` : k;
        return !isRedacted(p, redact) && walk(o[k], p);
      });
    }
    return true;
  };
  return walk(view, 'data') && walk(view, '');
}

/** 版本推进：成功变更 +1，删改不回收 */
function nextVersion(entity) {
  return (Number(entity && entity.version) || 0) + 1;
}

/** 并发写检查 */
function versionConflict(entity, carriedVersion) {
  if (carriedVersion === undefined || carriedVersion === null) return { ok: true };
  if (Number(carriedVersion) !== Number(entity.version)) {
    return { ok: false, reason: 'CONFLICT', message: '数据已被更新，请重新读取' };
  }
  return { ok: true };
}

/** 订单编号：前缀 + 东八区业务日期 + 当日流水 */
function orderId(seq, now = new Date()) {
  const t = new Date(now.getTime() + 8 * 3600_000);
  const ymd = `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCDate()).padStart(2, '0')}`;
  return `OD-${ymd}-${String(seq).padStart(3, '0')}`;
}

module.exports = {
  ENVELOPE_FIELDS,
  ENTITIES,
  ID_PATTERN,
  ID_PREFIX,
  DATA_REQUIRED,
  STATES,
  ROLE_REDACT,
  DERIVED_RULES,
  CONFLICT_RULES,
  redactList,
  projectEntity,
  sameCore,
  hasNoMaskedField,
  nextVersion,
  versionConflict,
  orderId,
};
