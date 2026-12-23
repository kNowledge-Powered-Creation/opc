'use strict';
/**
 * 客户档案域：档案仓库 + 派生视图（管理后台客户档案视图与小程序资料页共用同一实现）。
 *
 * 落盘：profiles.jsonl，每条档案一行，变更即追加新版本（version 递增），启动回放取最新版本，旧版本保留可追溯。
 * 编号：CL-<东八区日期>-<当日流水三位>，与统一视图规范的档案编号规则一致。
 *
 * 三件事不另存、只派生：
 *   - 档案状态（LEAD → FIRST_ORDER → ACTIVE → DORMANT）由订单事实派生；
 *   - 历史订单按客户账号实时汇总，金额与实际收款流水同源；
 *   - 陪诊记录关联按订单编号实时汇总，节点时间线取陪诊过程记录契约。
 * 因此订单流转、现场留痕、收款登记之后，档案视图下一次读取即同步，不存在第二份账。
 *
 * 唯一映射键：档案编号 = 客户账号 userId（如 C01）。订单 customerId 存客户账号，档案读取时同一键，
 * 保证「客户在小程序看到的是经营者维护的同一条档案」。
 */
const fs = require('fs');
const path = require('path');
const contract = require('../../contract/status-contract');
const dataRule = require('../../contract/data_rule');
const VR = require('../../contract/visit-record');
const core = require('../../auth/rbac-core');
const D = require('./domains');
const S = require('./settlement');

const PROFILE_STATE = Object.freeze({
  LEAD: 'LEAD',
  FIRST_ORDER: 'FIRST_ORDER',
  ACTIVE: 'ACTIVE',
  DORMANT: 'DORMANT',
});

const PROFILE_STATE_LABEL = Object.freeze({
  LEAD: '已登记',
  FIRST_ORDER: '首单进行中',
  ACTIVE: '在服务',
  DORMANT: '沉默客户',
});

/** 沉默判定：最后一笔完成单距今超过该天数 */
const DORMANT_DAYS = 180;

/** 字段分组：管理后台表单与小程序资料页按同一分组渲染 */
const FIELD_GROUPS = Object.freeze([
  Object.freeze({ key: 'basic', label: '客户联系人', fields: Object.freeze(['name', 'phone', 'relation', 'address', 'channel', 'note']) }),
  Object.freeze({ key: 'patient', label: '服务对象（就诊人）', fields: Object.freeze(['patientName', 'patientGender', 'patientBirthYear', 'patientIdCard', 'patientPhone', 'chronic', 'mobility']) }),
  Object.freeze({ key: 'service', label: '服务偏好', fields: Object.freeze(['hospitals', 'preferItems']) }),
  Object.freeze({ key: 'finance', label: '结算约定', fields: Object.freeze(['payMode', 'priceRate']) }),
]);

/**
 * 字段语义：必填、长度 / 取值域 / 区间、谁能写。
 * sensitive=true 的字段由 contract/data_rule.js 的角色遮蔽清单剔除（陪诊员/客户视图不出现证件号原文）。
 */
const PROFILE_FIELDS = Object.freeze({
  name: Object.freeze({ label: '客户姓名', required: true, max: 40 }),
  phone: Object.freeze({ label: '联系电话', required: true, max: 20, pattern: '^1\\d{10}$' }),
  relation: Object.freeze({ label: '下单人与服务对象关系', required: true, values: Object.freeze(['本人', '子女', '配偶', '亲属', '其他']) }),
  address: Object.freeze({ label: '常住区域', max: 60 }),
  channel: Object.freeze({ label: '获客渠道', values: Object.freeze(['社区推广', '老客转介', '线上留资', '陪诊员自带', '自有']) }),
  note: Object.freeze({ label: '服务备注', max: 300 }),

  patientName: Object.freeze({ label: '就诊人姓名', required: true, max: 40 }),
  patientGender: Object.freeze({ label: '就诊人性别', values: Object.freeze(['男', '女', '未填写']) }),
  patientBirthYear: Object.freeze({ label: '就诊人出生年份', number: true, min: 1900, max: 2030 }),
  patientIdCard: Object.freeze({ label: '就诊人证件号', max: 18, sensitive: true }),
  patientPhone: Object.freeze({ label: '就诊人电话', max: 20, sensitive: true }),
  chronic: Object.freeze({ label: '慢病与用药注意', max: 200 }),
  mobility: Object.freeze({ label: '行动能力', values: Object.freeze(['自理', '需搀扶', '轮椅', '卧床']) }),

  hospitals: Object.freeze({ label: '常去医院', list: true, maxItems: 3 }),
  preferItems: Object.freeze({ label: '常用服务品项', list: true, maxItems: 4 }),

  payMode: Object.freeze({ label: '结算方式', values: Object.freeze(['单次结清', '次卡预付', '月结']), by: Object.freeze(['opc']) }),
  priceRate: Object.freeze({ label: '协议价率', number: true, min: 0.5, max: 1.5, sensitive: true, by: Object.freeze(['opc']) }),
});

const FIELD_KEYS = Object.freeze(FIELD_GROUPS.reduce((acc, g) => acc.concat(g.fields.slice()), []));
const CREATE_REQUIRED = Object.freeze(['name', 'phone', 'relation', 'patientName']);

/** 档案动作：权限点 + 可执行角色（前端按钮显隐与服务端门禁同源） */
const PROFILE_ACTIONS = Object.freeze({
  create: Object.freeze({ permission: 'customer.edit', label: '新建档案', roles: Object.freeze(['opc', 'escort']) }),
  edit: Object.freeze({ permission: 'customer.edit', label: '编辑档案', roles: Object.freeze(['opc', 'escort']) }),
  editSelf: Object.freeze({ permission: 'customer.editSelf', label: '修改本人资料', roles: Object.freeze(['customer']) }),
});

/** 档案页默认回看窗口 */
const TIMELINE_WINDOW = Object.freeze({ orders: 50, visits: 20 });

const PROFILE_STATES = Object.freeze(Object.keys(PROFILE_STATE));
const VISIT_STATES = Object.freeze([contract.STATUS.IN_SERVICE, contract.STATUS.COMPLETED, contract.STATUS.PAID, contract.STATUS.SETTLED]);

function todayKey(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600_000);
  return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCDate()).padStart(2, '0')}`;
}

class ProfileRepo {
  constructor(dir) {
    this.file = path.join(dir, 'profiles.jsonl');
    fs.mkdirSync(dir, { recursive: true });
    this.map = new Map();
    this.history = new Map();
    this.dayKey = todayKey();
    this.dailySeq = 0;
    if (fs.existsSync(this.file)) {
      for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
        if (!line) continue;
        let rec;
        try { rec = JSON.parse(line); } catch (e) { continue; /* 半截行（进程被强杀）忽略 */ }
        this.apply(rec);
      }
      this.dailySeq = this.recomputeSeq();
    }
    this.fd = fs.openSync(this.file, 'a');
  }

  recomputeSeq() {
    let max = 0;
    for (const p of this.map.values()) {
      const n = Number(String(p.id).split('-').pop());
      if (Number.isFinite(n) && n > max) max = n;
    }
    return max;
  }

  apply(rec) {
    const prev = this.map.get(rec.id);
    if (prev) {
      const arr = this.history.get(rec.id) || [];
      arr.push(prev);
      this.history.set(rec.id, arr);
    }
    this.map.set(rec.id, rec);
  }

  nextId() {
    const day = todayKey();
    if (day !== this.dayKey) {
      this.dayKey = day;
      this.dailySeq = 0;
    }
    this.dailySeq += 1;
    return `CL-${day}-${String(this.dailySeq).padStart(3, '0')}`;
  }

  get(id) { return this.map.get(id) || null; }
  list(pred) {
    const arr = [...this.map.values()];
    return pred ? arr.filter(pred) : arr;
  }

  /** 追加一条新版本：先 fsync 再返回 */
  put(rec) {
    fs.writeSync(this.fd, `${JSON.stringify(rec)}\n`);
    fs.fsyncSync(this.fd);
    this.apply(rec);
    return rec;
  }

  versionsOf(id) {
    const cur = this.map.get(id);
    if (!cur) return [];
    return (this.history.get(id) || []).concat([cur]);
  }

  close() { try { fs.closeSync(this.fd); } catch (e) { /* 已关闭 */ } }
}

/** 只取契约登记的字段，未知键丢弃，防止前端塞入并列字段名 */
function pickProfileFields(src) {
  const out = {};
  for (const k of FIELD_KEYS) {
    if (src && Object.prototype.hasOwnProperty.call(src, k)) out[k] = src[k];
  }
  return out;
}

function maskPhone(phone) {
  const s = String(phone || '');
  return s.length >= 7 ? `${s.slice(0, 3)}****${s.slice(-4)}` : s;
}

/** 单字段校验：必填 / 长度 / 取值域 / 数字区间 / 列表项数 */
function validateField(k, v) {
  const def = PROFILE_FIELDS[k];
  if (!def) return `未知字段：${k}`;
  if (v === undefined || v === null || v === '') {
    return def.required ? `缺少必填项：${def.label}` : null;
  }
  if (def.values && def.values.indexOf(v) === -1) return `${def.label}只能取：${def.values.join(' / ')}`;
  if (def.number && typeof v !== 'number') return `${def.label}必须是数字`;
  if (def.number && def.min !== undefined && v < def.min) return `${def.label}不能小于 ${def.min}`;
  if (def.number && def.max !== undefined && v > def.max) return `${def.label}不能大于 ${def.max}`;
  if (typeof v === 'string') {
    if (def.max && v.length > def.max) return `${def.label}不能超过 ${def.max} 个字`;
    if (def.pattern && !new RegExp(def.pattern).test(v)) return `${def.label}格式不正确（11 位手机号）`;
  }
  if (Array.isArray(v)) {
    if (def.maxItems && v.length > def.maxItems) return `${def.label}最多 ${def.maxItems} 项`;
    if (!v.every((x) => typeof x === 'string' && x.length <= 40)) return `${def.label}格式不正确`;
  } else if (def.list) {
    return `${def.label}必须是列表`;
  }
  return null;
}

/** 字段级写权限：结算约定仅经营者可改 */
function assertCanWrite(actor, patch) {
  for (const k of Object.keys(patch)) {
    const def = PROFILE_FIELDS[k];
    if (!def) throw new D.DomainError('BAD_FIELD', `未知字段：${k}`, { field: k });
    if (def.by && def.by.indexOf(actor.role) === -1) {
      throw new D.DomainError('FORBIDDEN', `${def.label}仅经营者可维护`, { field: k });
    }
  }
}

/** 动作权限点：与 auth/rbac-core.js 的角色矩阵同源 */
function requiresPerm(actor, action) {
  const act = PROFILE_ACTIONS[action];
  if (!act) throw new D.DomainError('BAD_REQUEST', `未知档案动作：${action}`);
  if (act.roles.indexOf(actor.role) === -1) throw new D.DomainError('FORBIDDEN', `当前角色不能执行「${act.label}」`);
  const c = core.checkPermission(actor, act.permission);
  if (!c.allowed) throw new D.DomainError('FORBIDDEN', `当前账号未被授予「${act.label}」权限`, { reason: c.reason });
}

/**
 * 档案归属：opc 全量；客户只看自己（档案编号 = 客户账号）；陪诊员只看有派单往来的客户或自己建档的客户。
 */
function canSeeProfile(profile, actor, orders) {
  if (!actor) return false;
  if (actor.role === 'opc') return true;
  if (actor.role === 'customer') return profile.id === actor.userId;
  if (profile.createdBy === actor.userId) return true;
  return orders.list((o) => o.customerId === profile.id && o.escortId === actor.userId).length > 0;
}

/** 档案状态派生：无单 LEAD；有单无完成单 FIRST_ORDER；有完成单 ACTIVE；最后一笔完成单距今超 DORMANT_DAYS 为 DORMANT */
function deriveState(stats, now) {
  if (stats.total === 0) return PROFILE_STATE.LEAD;
  if (!stats.lastCompletedAt) return PROFILE_STATE.FIRST_ORDER;
  const days = (now.getTime() - new Date(stats.lastCompletedAt).getTime()) / 86400000;
  return days > DORMANT_DAYS ? PROFILE_STATE.DORMANT : PROFILE_STATE.ACTIVE;
}

/** 某客户账号的全部订单 */
function ordersOf(profile, orders) {
  return orders.list((o) => o.customerId === profile.id);
}

/** 订单统计：单量、完成 / 取消、在途、应收 / 实收 / 欠收（内部按分累加，出口转元） */
function statOrders(rows, ledger) {
  let total = 0;
  let completed = 0;
  let cancelled = 0;
  let inFlight = 0;
  let receivable = 0;
  let paid = 0;
  let lastOrderAt = null;
  let lastCompletedAt = null;
  for (const o of rows) {
    total += 1;
    const t = o.createdAt || o.updatedAt;
    if (!lastOrderAt || String(t) > String(lastOrderAt)) lastOrderAt = t;
    if (o.status === contract.STATUS.CANCELLED) cancelled += 1;
    if (VISIT_STATES.indexOf(o.status) !== -1) {
      completed += 1;
      const c = o.updatedAt || o.appointmentAt;
      if (!lastCompletedAt || String(c) > String(lastCompletedAt)) lastCompletedAt = c;
    }
    if (!contract.isTerminal(o.status)) inFlight += 1;
    const rec = S.reconcileOrder(o, ledger.listReceipts((r) => r.orderId === o.id));
    if (rec.applicable !== false) {
      receivable += Number(rec.receivable) || 0;
      paid += Number(rec.paid) || 0;
    }
  }
  const yuan = (c) => Number((c / 100).toFixed(2));
  return {
    total,
    completed,
    cancelled,
    inFlight,
    receivableYuan: yuan(receivable),
    paidYuan: yuan(paid),
    outstandingYuan: yuan(receivable - paid),
    lastOrderAt,
    lastCompletedAt,
  };
}

/** 历史订单行（档案页订单表的一行，字段与订单台同源） */
function orderRow(o, ledger) {
  const rec = S.reconcileOrder(o, ledger.listReceipts((r) => r.orderId === o.id));
  return {
    entity: 'order',
    id: o.id,
    version: o.version,
    updatedAt: o.updatedAt,
    state: o.status,
    orderNo: o.orderNo,
    appointmentAt: o.appointmentAt,
    hospital: o.hospital,
    items: (o.items || []).map((i) => i.code),
    channel: o.channel,
    escortName: o.escortName,
    receivableYuan: Number(((o.charges ? o.charges.subtotal : 0) / 100).toFixed(2)),
    paidYuan: Number((rec.paid / 100).toFixed(2)),
    ledgerState: rec.applicable === false ? 'NA' : (rec.balanced ? 'BALANCED' : 'DIFF'),
    statusLabel: contract.label(o.status),
  };
}

/** 陪诊记录关联块：节点时间线取陪诊过程记录契约，空缺节点明确标注 */
function visitSummary(order, records) {
  const t = VR.timelineOf(records, order.status);
  return {
    orderId: order.id,
    orderNo: order.orderNo,
    appointmentAt: order.appointmentAt,
    hospital: order.hospital,
    escortName: order.escortName,
    orderState: order.status,
    progress: t.progress,
    timeline: t.timeline.map((n) => ({
      node: n.node,
      label: n.label,
      required: n.required,
      done: n.done,
      occurredAt: n.occurredAt,
      content: n.content,
      photos: n.photos,
      operatorRole: n.operatorRole,
      operatorName: n.operatorName,
      source: n.source,
    })),
  };
}

/**
 * 档案完整视图（管理后台客户档案视图与小程序资料页共用）。
 * 统一实体视图（entity/id/version/updatedAt/state/path/data）为底，附加派生区块：
 *   orders（历史订单）、visits（陪诊记录关联）、linked（关联完整性自检）。
 */
function buildProfileView(profile, ctx, role, opts) {
  const { orders, records, ledger } = ctx;
  const win = opts || {};
  const myOrders = ordersOf(profile, orders).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const stats = statOrders(myOrders, ledger);
  const state = deriveState(stats, new Date());
  const recordsByOrder = records.groupByOrder();

  const visited = myOrders.filter((o) => recordsByOrder.has(o.id));
  const awaitingRecord = myOrders.filter((o) => !recordsByOrder.has(o.id) && VISIT_STATES.indexOf(o.status) !== -1);
  const visitOrders = visited.concat(awaitingRecord);
  const visits = visitOrders.slice(0, win.visits || TIMELINE_WINDOW.visits).map((o) => visitSummary(o, recordsByOrder.get(o.id) || []));

  const settledAt = myOrders.filter((o) => o.status === contract.STATUS.SETTLED)
    .map((o) => o.settledAt || o.updatedAt)
    .sort()
    .pop() || null;

  const data = {
    name: profile.name,
    phone: profile.phone,
    relation: profile.relation,
    address: profile.address || '',
    channel: profile.channel,
    note: profile.note || '',
    patientName: profile.patientName,
    patientGender: profile.patientGender,
    patientBirthYear: profile.patientBirthYear,
    patientIdCard: profile.patientIdCard || '',
    patientPhone: profile.patientPhone || '',
    chronic: profile.chronic || '',
    mobility: profile.mobility,
    hospitals: profile.hospitals.slice(),
    preferItems: profile.preferItems.slice(),
    payMode: profile.payMode,
    priceRate: profile.priceRate,
    createdBy: profile.createdBy,
    createdAt: profile.createdAt,
    lastSettledAt: settledAt,
    stats,
  };

  const entity = {
    entity: 'client',
    id: profile.id,
    version: profile.version,
    updatedAt: profile.updatedAt,
    state,
    path: (profile.path || [PROFILE_STATE.LEAD]).slice(),
    data,
  };
  const view = dataRule.projectEntity(entity, role);
  // 陪诊员侧联系电话脱敏（有派单往来的客户仍可经订单查看联系方式）；客户本人看自己的号码不脱敏。
  if (role === 'escort') view.data.phone = maskPhone(view.data.phone);

  const actions = [];
  if (role === 'opc' || role === 'escort') actions.push('edit');
  if (role === 'customer') actions.push('editSelf');

  return {
    ...view,
    stateLabel: PROFILE_STATE_LABEL[state],
    fieldGroups: FIELD_GROUPS,
    fields: PROFILE_FIELDS,
    actions,
    orders: win.orders === 0 ? [] : myOrders.slice(0, win.orders || TIMELINE_WINDOW.orders).map((o) => orderRow(o, ledger)),
    visits: win.visits === 0 ? [] : visits,
    linked: {
      ordersTotal: stats.total,
      ordersWithRecord: visited.length,
      awaitingRecordOrders: awaitingRecord.map((o) => ({ orderId: o.id, orderNo: o.orderNo, orderState: o.status })),
      incompleteVisits: visits
        .filter((v) => v.progress.state !== 'READY' && v.progress.missing.length > 0)
        .map((v) => ({ orderId: v.orderId, orderNo: v.orderNo, missing: v.progress.missing.map((m) => m.label) })),
    },
  };
}

/** 列表行（档案列表；历史订单与留痕不展开，避免列表期做全量汇总） */
function buildProfileRow(profile, ctx, role) {
  const view = buildProfileView(profile, ctx, role, { orders: 0, visits: 0 });
  return {
    entity: view.entity,
    id: view.id,
    version: view.version,
    updatedAt: view.updatedAt,
    state: view.state,
    stateLabel: view.stateLabel,
    name: view.data.name,
    phone: view.data.phone,
    relation: view.data.relation,
    patientName: view.data.patientName,
    hospitals: view.data.hospitals,
    channel: view.data.channel,
    stats: view.data.stats,
  };
}

/** 从订单补建档案：客户经小程序下单但经营者尚未建档时，保证订单必有档案可回看 */
function ensureFromOrder(ctx, order) {
  if (!order || !order.customerId) return null;
  const exist = ctx.profiles.get(order.customerId);
  if (exist) return exist;
  const now = new Date().toISOString();
  const rec = {
    id: order.customerId,
    version: 1,
    updatedAt: now,
    createdAt: order.createdAt || now,
    createdBy: 'system:order',
    path: [PROFILE_STATE.FIRST_ORDER],
    name: order.customerName || order.customerId,
    phone: String(order.customerPhone || ''),
    relation: '本人',
    address: '',
    channel: order.channel || '自有',
    note: '随首单自动建档，待经营者补全就诊人信息',
    patientName: order.customerName || order.customerId,
    patientGender: '未填写',
    patientBirthYear: null,
    patientIdCard: '',
    patientPhone: '',
    chronic: '',
    mobility: '自理',
    hospitals: order.hospital ? [order.hospital] : [],
    preferItems: [],
    payMode: '单次结清',
    priceRate: 1,
  };
  ctx.profiles.put(rec);
  return rec;
}

/** 建档 */
function createProfile(ctx, actor, body) {
  requiresPerm(actor, 'create');
  const input = pickProfileFields((body && body.payload) || {});
  for (const k of CREATE_REQUIRED) {
    const err = validateField(k, input[k]);
    if (err) throw new D.DomainError('MISSING_FIELD', err, { field: k });
  }
  for (const [k, v] of Object.entries(input)) {
    const err = validateField(k, v);
    if (err) throw new D.DomainError('BAD_FIELD', err, { field: k });
  }
  assertCanWrite(actor, input);
  const now = new Date().toISOString();
  const id = String((body && body.profileId) || '').trim() || ctx.profiles.nextId();
  if (ctx.profiles.get(id)) throw new D.DomainError('CONFLICT', '档案已存在：同一客户账号只能建一份档案');
  const rec = {
    id,
    version: 1,
    updatedAt: now,
    createdAt: now,
    createdBy: actor.userId,
    path: [PROFILE_STATE.LEAD],
    name: input.name,
    phone: input.phone,
    relation: input.relation,
    address: input.address || '',
    channel: input.channel || '自有',
    note: input.note || '',
    patientName: input.patientName,
    patientGender: input.patientGender || '未填写',
    patientBirthYear: typeof input.patientBirthYear === 'number' ? input.patientBirthYear : null,
    patientIdCard: input.patientIdCard || '',
    patientPhone: input.patientPhone || '',
    chronic: input.chronic || '',
    mobility: input.mobility || '自理',
    hospitals: input.hospitals || [],
    preferItems: input.preferItems || [],
    payMode: input.payMode || '单次结清',
    priceRate: typeof input.priceRate === 'number' ? input.priceRate : 1,
  };
  ctx.profiles.put(rec);
  return { profile: rec, created: true };
}

/** 编辑（乐观并发：携带 version 与库内不一致即 409） */
function updateProfile(ctx, actor, body) {
  const id = String((body && body.profileId) || '').trim();
  if (!id) throw new D.DomainError('BAD_REQUEST', '缺少档案编号');
  const cur = ctx.profiles.get(id);
  if (!cur) throw new D.DomainError('NOT_FOUND', '档案不存在');
  if (!canSeeProfile(cur, actor, ctx.orders)) throw new D.DomainError('FORBIDDEN', '无权修改该档案');
  requiresPerm(actor, actor.role === 'customer' ? 'editSelf' : 'edit');

  const vc = dataRule.versionConflict(cur, body && body.version);
  if (!vc.ok) throw new D.DomainError('CONFLICT', vc.message, { reason: vc.reason, currentVersion: cur.version });

  const patch = pickProfileFields((body && body.payload) || {});
  if (!Object.keys(patch).length) throw new D.DomainError('BAD_REQUEST', '没有可保存的字段');
  assertCanWrite(actor, patch);
  for (const [k, v] of Object.entries(patch)) {
    const err = validateField(k, v);
    if (err) throw new D.DomainError('BAD_FIELD', err, { field: k });
  }
  const merged = { ...cur, ...patch };
  for (const k of CREATE_REQUIRED) {
    const err = validateField(k, merged[k]);
    if (err) throw new D.DomainError('MISSING_FIELD', err, { field: k });
  }
  const next = {
    ...merged,
    version: dataRule.nextVersion(cur),
    updatedAt: new Date().toISOString(),
  };
  ctx.profiles.put(next);
  return { profile: next, changedFields: Object.keys(patch) };
}

/** 档案列表统计（管理后台顶部） */
function profileOverview(profiles, ctx) {
  const out = { total: 0, LEAD: 0, FIRST_ORDER: 0, ACTIVE: 0, DORMANT: 0 };
  const now = new Date();
  for (const p of profiles) {
    const st = deriveState(statOrders(ordersOf(p, ctx.orders), ctx.ledger), now);
    out.total += 1;
    out[st] += 1;
  }
  return out;
}

module.exports = {
  ProfileRepo,
  PROFILE_STATE,
  PROFILE_STATE_LABEL,
  PROFILE_STATES,
  PROFILE_FIELDS,
  FIELD_GROUPS,
  FIELD_KEYS,
  CREATE_REQUIRED,
  PROFILE_ACTIONS,
  DORMANT_DAYS,
  pickProfileFields,
  validateField,
  maskPhone,
  canSeeProfile,
  deriveState,
  ordersOf,
  statOrders,
  orderRow,
  visitSummary,
  buildProfileView,
  buildProfileRow,
  createProfile,
  updateProfile,
  profileOverview,
  ensureFromOrder,
};