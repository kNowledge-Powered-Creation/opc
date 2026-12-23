'use strict';
/**
 * 获客域：渠道与线索台账。
 *
 * 一条线索（lead）=「有人咨询/留资，但还没下单」，硬约束：
 *   1) 线索必带来源渠道与联系方式，否则无法跟进与归因；
 *   2) 线索状态 LEAD → CONTACTED → CONVERTED，或中途 DISCARDED（无效线索，须记原因）；
 *   3) 转客户后才产生档案与订单；线索本身不承载金额，收入一律以订单收款流水为准，防两本账；
 *   4) 渠道数据 = 各渠道线索数 / 转客户数 / 下单数 / 实收，分别取自线索台账与订单台账，同一时间口径。
 *
 * 落盘：leads.jsonl 追加写，进程启动回放取最新版本。
 * 编号：LD-<东八区日期>-<当日流水三位>。
 */
const fs = require('fs');
const path = require('path');
const D = require('./domains');

const LEAD_STATE = Object.freeze({
  LEAD: 'LEAD',
  CONTACTED: 'CONTACTED',
  CONVERTED: 'CONVERTED',
  DISCARDED: 'DISCARDED',
});

const LEAD_STATE_LABEL = Object.freeze({
  LEAD: '待跟进',
  CONTACTED: '已联系',
  CONVERTED: '已转客户',
  DISCARDED: '已无效',
});

const LEAD_ACTIONS = Object.freeze({
  contact: Object.freeze({ permission: 'lead.followup', label: '记录跟进', roles: Object.freeze(['opc', 'escort']), from: Object.freeze(['LEAD']), to: 'CONTACTED' }),
  convert: Object.freeze({ permission: 'lead.convert', label: '转为客户', roles: Object.freeze(['opc', 'escort']), from: Object.freeze(['LEAD', 'CONTACTED']), to: 'CONVERTED' }),
  discard: Object.freeze({ permission: 'lead.discard', label: '标记无效', roles: Object.freeze(['opc']), from: Object.freeze(['LEAD', 'CONTACTED']), to: 'DISCARDED', risk: true }),
});

/** 自助登记的服务端身份：客户还没登录，出处由登记入口（扫码/口令）给出，权限按平台约定给足 */
const FRONT_DESK_ACTOR = Object.freeze({
  role: 'opc',
  userId: 'self-service',
  displayName: '客户自助登记',
  // 只授予「登记线索」一个权限点：自助入口跑的是登记这一件事，不因共用角色而获得全部经营权
  permissions: Object.freeze(['lead.create']),
});

/** 渠道清单：系统五类（开箱即用，与客户档案取值域一致）；经营者自建的渠道走渠道台账，取值域随之扩展 */
const CHANNELS = Object.freeze(['社区推广', '老客转介', '线上留资', '陪诊员自带', '自有']);

function todayKey(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600_000);
  return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCDate()).padStart(2, '0')}`;
}

function isValidPhone(p) {
  return /^1\d{10}$/.test(String(p || ''));
}

class LeadRepo {
  constructor(dir) {
    this.file = path.join(dir, 'leads.jsonl');
    fs.mkdirSync(dir, { recursive: true });
    this.map = new Map();
    this.dayKey = todayKey();
    this.dailySeq = 0;
    if (fs.existsSync(this.file)) {
      for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
        if (!line) continue;
        let rec;
        try { rec = JSON.parse(line); } catch (e) { continue; /* 半截行忽略 */ }
        this.map.set(rec.id, rec);
      }
      this.dailySeq = this.recomputeSeq();
    }
    this.fd = fs.openSync(this.file, 'a');
  }

  recomputeSeq() {
    let max = 0;
    for (const l of this.map.values()) {
      const n = Number(String(l.id).split('-').pop());
      if (Number.isFinite(n) && n > max) max = n;
    }
    return max;
  }

  nextId() {
    const day = todayKey();
    if (day !== this.dayKey) {
      this.dayKey = day;
      this.dailySeq = 0;
    }
    this.dailySeq += 1;
    return `LD-${day}-${String(this.dailySeq).padStart(3, '0')}`;
  }

  get(id) { return this.map.get(id) || null; }
  list(pred) {
    const arr = [...this.map.values()];
    return pred ? arr.filter(pred) : arr;
  }

  put(rec) {
    fs.writeSync(this.fd, `${JSON.stringify(rec)}\n`);
    fs.fsyncSync(this.fd);
    this.map.set(rec.id, rec);
    return rec;
  }

  close() { try { fs.closeSync(this.fd); } catch (e) { /* 已关闭 */ } }
}

/** 线索对外视图（三角色同一结构，联系方式按角色遮蔽由调用方决定） */
function view(lead) {
  return {
    entity: 'lead',
    id: lead.id,
    version: lead.version,
    updatedAt: lead.updatedAt,
    state: lead.state,
    stateLabel: LEAD_STATE_LABEL[lead.state],
    data: {
      name: lead.name,
      phone: lead.phone,
      channel: lead.channel,
      intent: lead.intent,
      hospital: lead.hospital || '',
      appointmentHint: lead.appointmentHint || '',
      source: lead.source,
      ownerId: lead.ownerId,
      followups: lead.followups.slice(),
      convertedProfileId: lead.convertedProfileId || null,
      discardedReason: lead.discardedReason || null,
    },
    actions: [],
  };
}

function checkPermission(actor, actionId) {
  const core = require('../../auth/rbac-core');
  const act = LEAD_ACTIONS[actionId];
  if (!act) return { ok: false, reason: 'unknown_action' };
  if (act.roles.indexOf(actor.role) === -1) return { ok: false, reason: 'role_not_granted' };
  const c = core.checkPermission(actor, act.permission);
  return c.allowed ? { ok: true } : { ok: false, reason: c.reason };
}

/** 客户端可用动作集合（与管理后台按钮、权限门禁同源） */
function actionsFor(lead, actor) {
  const out = [];
  for (const id of Object.keys(LEAD_ACTIONS)) {
    if (LEAD_ACTIONS[id].from.indexOf(lead.state) === -1) continue;
    if (checkPermission(actor, id).ok) out.push({ id, label: LEAD_ACTIONS[id].label, risk: !!LEAD_ACTIONS[id].risk });
  }
  return out;
}

/** 登记线索 */
function createLead(ctx, actor, body) {
  const core = require('../../auth/rbac-core');
  const c = core.checkPermission(actor, 'lead.create');
  if (!c.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(c.reason), { reason: c.reason });
  const p = (body && body.payload) || {};
  if (!p.name) throw new D.DomainError('MISSING_FIELD', '缺少必填项：线索姓名');
  if (!isValidPhone(p.phone)) throw new D.DomainError('BAD_FIELD', '联系方式必须是 11 位手机号');
  if (CHANNELS.indexOf(p.channel) === -1) throw new D.DomainError('BAD_FIELD', `来源渠道只能取：${CHANNELS.join(' / ')}`);
  const now = new Date().toISOString();
  const rec = {
    id: ctx.leads.nextId(),
    version: 1,
    createdAt: now,
    updatedAt: now,
    state: LEAD_STATE.LEAD,
    name: String(p.name).slice(0, 40),
    phone: String(p.phone),
    channel: p.channel,
    intent: String(p.intent || '').slice(0, 60),
    hospital: String(p.hospital || '').slice(0, 60),
    appointmentHint: String(p.appointmentHint || '').slice(0, 40),
    source: String(p.source || '手动登记').slice(0, 40),
    ownerId: actor.userId,
    followups: [],
    convertedProfileId: null,
    discardedReason: null,
    statePath: [LEAD_STATE.LEAD],
  };
  ctx.leads.put(rec);
  return { lead: view(rec) };
}

/** 线索动作：跟进 / 转客户 / 标记无效 */
function actLead(ctx, actor, leadId, actionId, body) {
  const lead = ctx.leads.get(leadId);
  if (!lead) throw new D.DomainError('NOT_FOUND', '线索不存在');
  const check = checkPermission(actor, actionId);
  if (!check.ok) throw new D.DomainError('FORBIDDEN', require('../../auth/rbac-core').deniedReasonText(check.reason), { reason: check.reason });
  const act = LEAD_ACTIONS[actionId];
  if (act.from.indexOf(lead.state) === -1) {
    throw new D.DomainError('STATE_CONFLICT', `线索当前为「${LEAD_STATE_LABEL[lead.state]}」，不能执行「${act.label}」`);
  }
  const p = (body && body.payload) || {};
  const now = new Date().toISOString();
  const next = { ...lead, state: act.to, updatedAt: now, version: lead.version + 1 };
  next.statePath = lead.statePath.concat([act.to]);
  if (actionId === 'contact') {
    const note = String(p.note || '').trim();
    if (!note) throw new D.DomainError('MISSING_FIELD', '记录跟进必须填写跟进内容');
    next.followups = lead.followups.concat([{ at: now, by: actor.userId, note: note.slice(0, 200) }]);
  }
  if (actionId === 'discard') {
    const reason = String(p.reason || '').trim();
    if (!reason) throw new D.DomainError('MISSING_FIELD', '标记无效必须填写原因');
    next.discardedReason = reason.slice(0, 200);
  }
  if (actionId === 'convert') {
    // 转客户：按线索信息建档，档案编号取客户账号（客户在小程序登录后即可看到同一份档案）
    const profiles = require('./profiles');
    const accountId = String(p.customerAccountId || '').trim();
    if (!accountId) throw new D.DomainError('MISSING_FIELD', '转为客户必须指定客户账号（与客户登录账号一致，用于双端档案同源）');
    if (ctx.profiles.get(accountId)) throw new D.DomainError('CONFLICT', '该客户账号已有档案，无需重复转换');
    const created = profiles.createProfile(ctx, actor, {
      profileId: accountId,
      payload: {
        name: lead.name,
        phone: lead.phone,
        relation: String(p.relation || '本人'),
        channel: String(p.channel || lead.channel),
        note: `由线索 ${lead.id} 转入`,
        patientName: String(p.patientName || lead.name),
        hospitals: lead.hospital ? [lead.hospital] : [],
      },
    });
    next.convertedProfileId = created.profile.id;
  }
  ctx.leads.put(next);
  return { lead: view(next) };
}

/**
 * 渠道数据：线索、转客户、下单、实收四条线并排。
 * @param {object} ctx {leads, orders, ledger}
 * @param {object} range {from, to} 东八区日期键（含端），缺省不限
 */
function channelStats(ctx, range) {
  const inR = (iso) => {
    if (!range) return true;
    if (!iso) return false;
    const day = new Date(new Date(iso).getTime() + 8 * 3600_000);
    const key = `${day.getUTCFullYear()}-${String(day.getUTCMonth() + 1).padStart(2, '0')}-${String(day.getUTCDate()).padStart(2, '0')}`;
    return key >= range.from && key <= range.to;
  };
  const S = require('./settlement');
  const rows = new Map();
  const touch = (k) => {
    const key = k || '未标注';
    if (!rows.has(key)) rows.set(key, { channel: key, leads: 0, contacted: 0, converted: 0, discarded: 0, orders: 0, cancelled: 0, receivable: 0, received: 0 });
    return rows.get(key);
  };
  for (const l of ctx.leads.list()) {
    if (!inR(l.createdAt)) continue;
    const r = touch(l.channel);
    r.leads += 1;
    if (l.state === LEAD_STATE.CONVERTED) r.converted += 1;
    if (l.state === LEAD_STATE.CONTACTED) r.contacted += 1;
    if (l.state === LEAD_STATE.DISCARDED) r.discarded += 1;
  }
  for (const o of ctx.orders.list()) {
    if (!inR(o.createdAt)) continue;
    const r = touch(o.channel);
    if (o.status === 'CANCELLED') r.cancelled += 1;
    else r.orders += 1;
    const rec = S.reconcileOrder(o, ctx.ledger.listReceipts((x) => x.orderId === o.id));
    if (rec.applicable !== false) {
      r.receivable += Number(rec.receivable) || 0;
      r.received += Number(rec.paid) || 0;
    }
  }
  const out = [...rows.values()].map((r) => ({
    ...r,
    conversionRate: r.leads ? Math.round((r.converted / r.leads) * 1000) / 1000 : null,
    receivableYuan: Number((r.receivable / 100).toFixed(2)),
    receivedYuan: Number((r.received / 100).toFixed(2)),
  }));
  out.sort((a, b) => b.leads - a.leads || b.orders - a.orders || String(a.channel).localeCompare(String(b.channel)));
  return {
    channels: out,
    totals: {
      leads: out.reduce((s, r) => s + r.leads, 0),
      converted: out.reduce((s, r) => s + r.converted, 0),
      orders: out.reduce((s, r) => s + r.orders, 0),
      received: Number((out.reduce((s, r) => s + r.received, 0) / 100).toFixed(2)),
    },
  };
}

module.exports = {
  FRONT_DESK_ACTOR,
  LEAD_STATE,
  LEAD_STATE_LABEL,
  LEAD_ACTIONS,
  CHANNELS,
  LeadRepo,
  view,
  actionsFor,
  createLead,
  actLead,
  channelStats,
};