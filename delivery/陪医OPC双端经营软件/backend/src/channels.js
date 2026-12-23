'use strict';
/**
 * 获客渠道域：渠道清单、渠道推广活动、客户登记入口（推广锚点）。
 *
 * 三件事各归其位：
 *   1) 渠道（channel）= 客户从哪来，是线索与订单的归因键，与客户档案的「获客渠道」同一取值域；
 *   2) 推广活动（promotion）= 某个渠道在某个时间段做的事（社区义诊、老客转介礼、短视频投放…），
 *      带活动开销，用来算「这条渠道花多少、赚多少」，不做自动扣款，开销只登记不复核；
 *   3) 登记入口（anchor）= 印在推广物料上的扫码码或口令，客户扫码/输入口令即把联系方式落到对应渠道与活动，
 *      线索因此自带出处（扫码/口令/手工登记），事后可从线索一路追到订单与实收。
 *
 * 归因规则（唯一实现）：
 *   - 线索归因 = 渠道 + 推广活动 + 出处（anchor / promotion / manual），三者不可自由组合：
 *     先按锚点找渠道与活动，直接指定渠道时活动必须属于该渠道；
 *   - 客户自助下单时，按「手机号命中线索 → 该线索的渠道与活动」归因，命中多条取最近登记的一条，
 *     一条线索只归因一次（orderId 只写首次），保证同一笔收入不会在两个渠道各计一遍；
 *   - 手工登记必须指明来源人（who），否则无法核实出处。
 *
 * 落盘：channels.jsonl / promotions.jsonl / anchors.jsonl 追加写，进程启动回放取最新版本。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const D = require('./domains');

/** 系统渠道：客户来源的固定分类。经营者自建的推广渠道以「渠道推广·<名称>」命名，与档案同一取值域。 */
const SYSTEM_CHANNELS = Object.freeze(['社区推广', '老客转介', '线上留资', '陪诊员自带', '自有']);
const CUSTOM_PREFIX = '渠道推广·';

const PROMO_STATE = Object.freeze({ DRAFT: 'DRAFT', RUNNING: 'RUNNING', CLOSED: 'CLOSED' });
const PROMO_STATE_LABEL = Object.freeze({ DRAFT: '未启动', RUNNING: '进行中', CLOSED: '已结束' });

const ANCHOR_TYPE = Object.freeze({ QR: 'QR', CODE: 'CODE' });
const ANCHOR_TYPE_LABEL = Object.freeze({ QR: '扫码登记', CODE: '口令登记' });

const ATTRIBUTION = Object.freeze({ ANCHOR: 'anchor', PROMOTION: 'promotion', MANUAL: 'manual', CUSTOMER: 'customer_self', NONE: 'none' });
const ATTRIBUTION_LABEL = Object.freeze({
  anchor: '扫码/口令登记',
  promotion: '推广活动登记',
  manual: '手工登记',
  customer_self: '客户自助下单',
  none: '未归因',
});

const ANCHOR_STATUS = Object.freeze({ ON: 'ON', OFF: 'OFF' });

function todayKey(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600_000);
  return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCDate()).padStart(2, '0')}`;
}

function startOfTodayMs(now = new Date()) {
  const t = new Date(now.getTime() + 8 * 3600_000);
  return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()) - 8 * 3600_000;
}

function isValidPhone(p) {
  return /^1\d{10}$/.test(String(p || ''));
}

function isCustomChannel(name) {
  return typeof name === 'string' && name.indexOf(CUSTOM_PREFIX) === 0 && name.length > CUSTOM_PREFIX.length;
}

function baselineChannelName(c) {
  return isCustomChannel(c.name) ? c.name.slice(CUSTOM_PREFIX.length) : c.name;
}

function assertChannelName(name) {
  const n = String(name || '').trim();
  if (!n || n.length > 20) throw new D.DomainError('BAD_FIELD', '渠道名称须为 1–20 个字符');
  if (!/^[A-Za-z0-9\u4e00-\u9fa5·\-（）() ]+$/.test(n)) throw new D.DomainError('BAD_FIELD', '渠道名称只能含中文、字母、数字与常用符号');
  return n;
}

/** 追加写仓库：一条记录一个版本，回放时按 id 取最后一条 */
class JsonlRepo {
  constructor(dir, name) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, `${name}.jsonl`);
    this.map = new Map();
    if (fs.existsSync(this.file)) {
      for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
        if (!line) continue;
        let rec;
        try { rec = JSON.parse(line); } catch (e) { continue; /* 半截行忽略 */ }
        if (rec && rec.id) this.map.set(rec.id, rec);
      }
    }
    this.fd = fs.openSync(this.file, 'a');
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

/**
 * 渠道仓库。
 * 默认登记五个系统渠道（开箱即用，与档案取值域一致），经营者可新增「渠道推广·<名称>」并停用。
 */
class ChannelRepo extends JsonlRepo {
  constructor(dir) {
    super(dir, 'channels');
    if (this.map.size === 0) {
      const at = new Date().toISOString();
      for (const name of SYSTEM_CHANNELS) {
        const rec = { id: name, name, builtin: true, state: 'ACTIVE', note: '', costCents: 0, createdAt: at, updatedAt: at };
        this.put(rec);
      }
    }
  }

  activeNames() {
    return this.list((c) => c.state === 'ACTIVE').map((c) => c.name);
  }
}

/** 推广活动仓库；编号 PV-<东八区日期>-<当日流水三位> */
class PromotionRepo extends JsonlRepo {
  nextId(now = new Date()) {
    const day = todayKey(now);
    let max = 0;
    for (const p of this.list((x) => String(x.id).indexOf(`PV-${day}-`) === 0)) {
      const n = Number(String(p.id).split('-').pop());
      if (Number.isFinite(n) && n > max) max = n;
    }
    return `PV-${day}-${String(max + 1).padStart(3, '0')}`;
  }
}

/** 登记入口仓库；编号 AN-<东八区日期>-<当日流水三位>，口令 6 位大写字母数字 */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

class AnchorRepo extends JsonlRepo {
  nextId(now = new Date()) {
    const day = todayKey(now);
    let max = 0;
    for (const a of this.list((x) => String(x.id).indexOf(`AN-${day}-`) === 0)) {
      const n = Number(String(a.id).split('-').pop());
      if (Number.isFinite(n) && n > max) max = n;
    }
    return `AN-${day}-${String(max + 1).padStart(3, '0')}`;
  }

  nextCode() {
    for (let i = 0; i < 200; i += 1) {
      const b = crypto.randomBytes(6);
      let code = '';
      for (let k = 0; k < 6; k += 1) code += CODE_ALPHABET[b[k] % CODE_ALPHABET.length];
      if (!this.map.has(`CODE:${code}`)) return code;
    }
    throw new D.DomainError('CONFLICT', '口令生成冲突，请重试');
  }

  findByCode(code) {
    const c = String(code || '').trim().toUpperCase();
    if (!c) return null;
    return this.list((a) => a.code === c)[0] || null;
  }
}

// ---- 视图 ----

function promotionView(p, spentCents) {
  return {
    id: p.id,
    channel: p.channel,
    title: p.title,
    state: p.state,
    stateLabel: PROMO_STATE_LABEL[p.state],
    startedOn: p.startedOn,
    endedOn: p.endedOn,
    costYuan: Number((p.costCents / 100).toFixed(2)),
    spentYuan: spentCents === undefined ? null : Number((spentCents / 100).toFixed(2)),
    note: p.note,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

function anchorView(a, promotions) {
  const promo = promotions.get(a.promotionId);
  return {
    id: a.id,
    channel: a.channel,
    promotionId: a.promotionId,
    promotionTitle: promo ? promo.title : '',
    type: a.type,
    typeLabel: ANCHOR_TYPE_LABEL[a.type],
    code: a.type === ANCHOR_TYPE.CODE ? a.code : a.id,
    state: a.state,
    stateLabel: a.state === ANCHOR_STATUS.ON ? '启用中' : '已停用',
    path: `/m/signup?c=${encodeURIComponent(a.id)}`,
    claimed: a.claimed,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

function channelView(c, extra) {
  const x = extra || {};
  return {
    name: c.name,
    builtin: !!c.builtin,
    state: c.state,
    stateLabel: c.state === 'ACTIVE' ? '启用' : '已停用',
    baseline: baselineChannelName(c),
    costYuan: Number(((c.costCents + (x.promoCostCents || 0)) / 100).toFixed(2)),
    note: c.note || '',
    runningPromotions: x.runningPromotions || 0,
    anchors: x.anchors || 0,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

// ---- 渠道维护 ----

function createChannel(ctx, actor, body) {
  const core = require('../../auth/rbac-core');
  const c = core.checkPermission(actor, 'channel.manage');
  if (!c.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(c.reason), { reason: c.reason });
  const p = (body && body.payload) || {};
  const base = assertChannelName(p.name);
  if (SYSTEM_CHANNELS.indexOf(base) !== -1) throw new D.DomainError('CONFLICT', `「${base}」是系统渠道，无需重复登记`);
  const name = CUSTOM_PREFIX + base;
  if (ctx.channels.get(name)) throw new D.DomainError('CONFLICT', `渠道「${base}」已存在`);
  const now = new Date().toISOString();
  ctx.channels.put({
    id: name, name, builtin: false, state: 'ACTIVE',
    note: String(p.note || '').slice(0, 100),
    costCents: 0, createdAt: now, updatedAt: now,
  });
  return { channel: channelView(ctx.channels.get(name), {}) };
}

/**
 * 停用 / 启用渠道，或登记渠道固定开销（物料、印务等一次性支出，按分计、可清零）。
 * 停用只影响后续登记：历史线索与订单的归因不变。
 */
function updateChannel(ctx, actor, name, body) {
  const core = require('../../auth/rbac-core');
  const c = core.checkPermission(actor, 'channel.manage');
  if (!c.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(c.reason), { reason: c.reason });
  const ch = ctx.channels.get(name);
  if (!ch) throw new D.DomainError('NOT_FOUND', '渠道不存在');
  if (ch.builtin && (body.state || (body.payload && body.payload.state))) {
    throw new D.DomainError('STATE_CONFLICT', '系统渠道不可停用（客户始终可能来自该渠道），如需停用请新增自有渠道');
  }
  const p = body.payload || {};
  const next = { ...ch, updatedAt: new Date().toISOString() };
  if (p.state) {
    if (p.state !== 'ACTIVE' && p.state !== 'OFF') throw new D.DomainError('BAD_FIELD', '渠道状态只能是启用或停用');
    next.state = p.state;
  }
  if (p.costYuan !== undefined) {
    const v = Number(p.costYuan);
    if (!Number.isFinite(v) || v < 0) throw new D.DomainError('BAD_FIELD', '渠道开销须为不小于 0 的金额（元）');
    next.costCents = Math.round(v * 100);
  }
  if (p.note !== undefined) next.note = String(p.note).slice(0, 100);
  ctx.channels.put(next);
  return { channel: channelView(next, {}) };
}

// ---- 推广活动 ----

function checkDay(s, field) {
  if (s === undefined || s === null || s === '') return '';
  const t = String(s);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t) || Number.isNaN(Date.parse(`${t}T00:00:00+08:00`))) {
    throw new D.DomainError('BAD_FIELD', `${field}须为 2026-12-17 形式的日期`);
  }
  return t;
}

function createPromotion(ctx, actor, body) {
  const core = require('../../auth/rbac-core');
  const c = core.checkPermission(actor, 'promotion.manage');
  if (!c.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(c.reason), { reason: c.reason });
  const p = (body && body.payload) || {};
  const channel = String(p.channel || '').trim();
  if (!ctx.channels.get(channel)) throw new D.DomainError('BAD_FIELD', `渠道「${channel}」不在渠道清单中`);
  const title = String(p.title || '').trim();
  if (!title) throw new D.DomainError('MISSING_FIELD', '缺少必填项：活动名称');
  const startedOn = checkDay(p.startedOn, '开始日期');
  if (!startedOn) throw new D.DomainError('MISSING_FIELD', '缺少必填项：开始日期');
  const endedOn = checkDay(p.endedOn, '结束日期');
  if (endedOn && endedOn < startedOn) throw new D.DomainError('BAD_FIELD', '结束日期不能早于开始日期');
  const cost = Number(p.costYuan === undefined || p.costYuan === '' ? 0 : p.costYuan);
  if (!Number.isFinite(cost) || cost < 0) throw new D.DomainError('BAD_FIELD', '活动开销须为不小于 0 的金额（元）');
  const state = p.state === undefined ? PROMO_STATE.DRAFT : String(p.state);
  if (Object.keys(PROMO_STATE).indexOf(state) === -1) throw new D.DomainError('BAD_FIELD', '推广状态只能是未启动 / 进行中 / 已结束');
  const now = new Date().toISOString();
  const rec = {
    id: ctx.promotions.nextId(),
    channel,
    title: title.slice(0, 40),
    startedOn,
    endedOn,
    costCents: Math.round(cost * 100),
    state,
    note: String(p.note || '').slice(0, 100),
    ownerId: actor.userId,
    createdAt: now,
    updatedAt: now,
  };
  ctx.promotions.put(rec);
  return { promotion: promotionView(rec, 0) };
}

function updatePromotion(ctx, actor, id, body) {
  const core = require('../../auth/rbac-core');
  const c = core.checkPermission(actor, 'promotion.manage');
  if (!c.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(c.reason), { reason: c.reason });
  const pv = ctx.promotions.get(id);
  if (!pv) throw new D.DomainError('NOT_FOUND', '推广活动不存在');
  const p = body.payload || {};
  const next = { ...pv, updatedAt: new Date().toISOString() };
  if (p.state !== undefined) {
    if (Object.keys(PROMO_STATE).indexOf(String(p.state)) === -1) throw new D.DomainError('BAD_FIELD', '推广状态只能是未启动 / 进行中 / 已结束');
    if (pv.state === PROMO_STATE.CLOSED && p.state !== PROMO_STATE.CLOSED) throw new D.DomainError('STATE_CONFLICT', '已结束的推广活动不可重新启动，请新建活动');
    next.state = p.state;
  }
  if (p.endedOn !== undefined) {
    const e = checkDay(p.endedOn, '结束日期');
    if (e && e < pv.startedOn) throw new D.DomainError('BAD_FIELD', '结束日期不能早于开始日期');
    next.endedOn = e;
  }
  if (p.costYuan !== undefined) {
    const v = Number(p.costYuan === '' ? 0 : p.costYuan);
    if (!Number.isFinite(v) || v < 0) throw new D.DomainError('BAD_FIELD', '活动开销须为不小于 0 的金额（元）');
    next.costCents = Math.round(v * 100);
  }
  if (p.note !== undefined) next.note = String(p.note).slice(0, 100);
  ctx.promotions.put(next);
  return { promotion: promotionView(next, 0) };
}

// ---- 登记入口（推广锚点） ----

function createAnchor(ctx, actor, body) {
  const core = require('../../auth/rbac-core');
  const c = core.checkPermission(actor, 'promotion.manage');
  if (!c.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(c.reason), { reason: c.reason });
  const p = (body && body.payload) || {};
  const channel = String(p.channel || '').trim();
  const ch = ctx.channels.get(channel);
  if (!ch) throw new D.DomainError('BAD_FIELD', `渠道「${channel}」不在渠道清单中`);
  if (ch.state !== 'ACTIVE') throw new D.DomainError('STATE_CONFLICT', `渠道「${channel}」已停用，不能新建登记入口`);
  const promotionId = String(p.promotionId || '').trim();
  if (!promotionId) throw new D.DomainError('MISSING_FIELD', '缺少必填项：所属推广活动');
  const promo = ctx.promotions.get(promotionId);
  if (!promo) throw new D.DomainError('NOT_FOUND', '推广活动不存在');
  if (promo.channel !== channel) throw new D.DomainError('BAD_FIELD', `该推广活动属于「${promo.channel}」，与所选渠道不一致`);
  if (promo.state === PROMO_STATE.CLOSED) throw new D.DomainError('STATE_CONFLICT', '已结束的推广活动不能再新建登记入口');
  const type = String(p.type || ANCHOR_TYPE.QR);
  if (type !== ANCHOR_TYPE.QR && type !== ANCHOR_TYPE.CODE) throw new D.DomainError('BAD_FIELD', '登记入口只能是扫码或口令');
  const id = ctx.anchors.nextId();
  const now = new Date().toISOString();
  const rec = {
    id,
    channel,
    promotionId,
    type,
    code: type === ANCHOR_TYPE.CODE ? ctx.anchors.nextCode() : id,
    state: ANCHOR_STATUS.ON,
    claimed: 0,
    ownerId: actor.userId,
    createdAt: now,
    updatedAt: now,
  };
  ctx.anchors.put(rec);
  return { anchor: anchorView(rec, ctx.promotions) };
}

function setAnchorState(ctx, actor, id, body) {
  const core = require('../../auth/rbac-core');
  const c = core.checkPermission(actor, 'promotion.manage');
  if (!c.allowed) throw new D.DomainError('FORBIDDEN', core.deniedReasonText(c.reason), { reason: c.reason });
  const a = ctx.anchors.get(id);
  if (!a) throw new D.DomainError('NOT_FOUND', '登记入口不存在');
  const p = body.payload || {};
  const state = String(p.state || '');
  if (state !== ANCHOR_STATUS.ON && state !== ANCHOR_STATUS.OFF) throw new D.DomainError('BAD_FIELD', '入口状态只能是启用或停用');
  const next = { ...a, state, updatedAt: new Date().toISOString() };
  ctx.anchors.put(next);
  return { anchor: anchorView(next, ctx.promotions) };
}

function claimAnchor(ctx, id) {
  const a = ctx.anchors.get(String(id || ''));
  if (!a) return null;
  return { ...a, claimed: a.claimed + 1, updatedAt: new Date().toISOString() };
}

/**
 * 解析客户带来的一次归因请求：扫码（anchorId）或口令（code）二选一。
 * 校验顺序：入口存在 → 启用 → 对应渠道启用 → 推广活动未结束。
 * @returns {{channel:string, promotionId:string, anchorId:string, attribution:string}}
 */
function resolveEntry(ctx, body) {
  const p = (body && body.payload) || body || {};
  const anchorId = String(p.anchorId || '').trim();
  const code = String(p.code || '').trim();
  if (!anchorId && !code) throw new D.DomainError('MISSING_FIELD', '缺少必填项：登记入口（扫码编号或口令）');
  const a = anchorId ? ctx.anchors.get(anchorId) : ctx.anchors.findByCode(code);
  if (!a) throw new D.DomainError('NOT_FOUND', '登记入口不存在或已作废，请核对推广物料上的编号/口令');
  if (a.state !== ANCHOR_STATUS.ON) throw new D.DomainError('STATE_CONFLICT', '该登记入口已停用，请联系经营者');
  const ch = ctx.channels.get(a.channel);
  if (!ch || ch.state !== 'ACTIVE') throw new D.DomainError('STATE_CONFLICT', '该渠道已停用，请联系经营者');
  const promo = ctx.promotions.get(a.promotionId);
  if (promo && promo.state === PROMO_STATE.CLOSED) throw new D.DomainError('STATE_CONFLICT', '该推广活动已结束，请使用最新物料上的入口');
  return { channel: a.channel, promotionId: a.promotionId, anchorId: a.id, attribution: ATTRIBUTION.ANCHOR };
}

/**
 * 客户自助登记：扫码/口令 + 姓名电话 → 线索（已联系=本人主动留资，等待跟进）。
 * 同一手机号 + 同一入口 24 小时内重复提交视为同一次登记，返回同一条线索（防连点与重复刷单）。
 */
function claimByCustomer(ctx, body) {
  const p = (body && body.payload) || {};
  const entry = resolveEntry(ctx, body);
  const name = String(p.name || '').trim();
  const phone = String(p.phone || '').trim();
  if (!name) throw new D.DomainError('MISSING_FIELD', '缺少必填项：联系人姓名');
  if (!isValidPhone(phone)) throw new D.DomainError('BAD_FIELD', '联系方式必须是 11 位手机号');
  const since = startOfTodayMs();
  const dup = ctx.leads.list((l) => l.phone === phone && l.anchorId === entry.anchorId && Date.parse(l.createdAt) >= since)[0];
  if (dup) return { lead: { id: dup.id, channel: dup.channel, state: dup.state }, repeated: true };
  const L = require('./leads');
  const { lead } = L.createLead(ctx, L.FRONT_DESK_ACTOR, {
    payload: {
      name,
      phone,
      channel: entry.channel,
      promotionId: entry.promotionId,
      anchorId: entry.anchorId,
      attribution: entry.attribution,
      intent: String(p.intent || '').slice(0, 60),
      hospital: String(p.hospital || '').slice(0, 60),
      source: p.source ? String(p.source).slice(0, 40) : '扫码登记',
    },
    opened: true,
  });
  return { lead: { id: lead.id, channel: lead.data.channel, state: lead.state }, repeated: false };
}

/**
 * 客户建单的归因：小程序客户始终带扫码/口令编号（扫码进入才下单）；后台代客建单以手工登记为准。
 * 归一后交给 leads.attributeOrder 做「线索 → 订单」的一次性认领。
 */
function resolveOrderOrigin(ctx, actor, payload) {
  const p = payload || {};
  const anchorId = String(p.anchorId || '').trim();
  const code = String(p.code || '').trim();
  if (anchorId || code) {
    const e = resolveEntry(ctx, { payload: { anchorId, code } });
    return { channel: e.channel, promotionId: e.promotionId, anchorId: e.anchorId, attribution: e.attribution };
  }
  const channel = String(p.channel || '').trim();
  if (channel) {
    const ch = ctx.channels.get(channel);
    if (!ch) throw new D.DomainError('BAD_FIELD', `来源渠道只能取：${channelNames(ctx).join(' / ')}`);
    if (ch.state !== 'ACTIVE') throw new D.DomainError('BAD_FIELD', `渠道「${channel}」已停用，新客户不能再归到该渠道`);
    const promo = p.promotionId ? ctx.promotions.get(String(p.promotionId)) : null;
    if (p.promotionId && !promo) throw new D.DomainError('BAD_FIELD', '推广活动不存在');
    if (promo && promo.channel !== channel) throw new D.DomainError('BAD_FIELD', `该推广活动属于「${promo.channel}」，与所选渠道不一致`);
    return { channel, promotionId: promo ? promo.id : '', anchorId: '', attribution: promo ? ATTRIBUTION.PROMOTION : ATTRIBUTION.MANUAL };
  }
  if (actor.role === 'customer') {
    // 客户自助下单：没有扫码入口时按客户账号的档案渠道归因，再没有就落到「线上留资」
    const profile = ctx.profiles ? ctx.profiles.get(actor.userId) : null;
    const ch = profile && profile.channel ? profile.channel : '线上留资';
    return { channel: ch, promotionId: (profile && profile.promotionId) || '', anchorId: '', attribution: ATTRIBUTION.CUSTOMER };
  }
  throw new D.DomainError('MISSING_FIELD', '建单须确认来源渠道（后台代客建单请选择客户从哪个渠道来）；陪诊员在客户现场代登记时请用扫码/口令编号');
}

function channelNames(ctx) {
  return require('./leads').channelNames(ctx);
}

/**
 * 客户下单即留资：扫过码/报过口令的客户，第一单就补登一条线索（已转客户，指向同一档案），
 * 渠道与活动的线索数因此与订单数对得上，事后可查「这一单从哪个入口来」。
 * 同一手机号在同一渠道只留一条线索，重复下单不重复计数。
 */
function registerOnOrder(ctx, actor, order, origin) {
  if (!origin.attribution || origin.attribution === ATTRIBUTION.MANUAL) return null;
  if (!order.customerPhone) return null;
  const dup = ctx.leads.list((l) => l.phone === order.customerPhone && l.channel === String(order.channel || '') && l.attribution === origin.attribution)[0];
  if (dup) {
    if (!dup.orderId) ctx.leads.put({ ...dup, orderId: order.id, updatedAt: new Date().toISOString() });
    return dup.id;
  }
  const L = require('./leads');
  const now = new Date().toISOString();
  const rec = {
    id: ctx.leads.nextId(),
    version: 1,
    createdAt: now,
    updatedAt: now,
    state: 'CONVERTED',
    name: String(order.customerName || '客户').slice(0, 40),
    phone: order.customerPhone,
    channel: order.channel,
    promotionId: order.promotionId || '',
    anchorId: order.anchorId || '',
    attribution: origin.attribution,
    intent: '',
    hospital: String(order.hospital || '').slice(0, 60),
    appointmentHint: '',
    source: origin.attribution === ATTRIBUTION.ANCHOR ? '扫码/口令登记' : '客户自助下单',
    ownerId: actor.userId,
    followups: [],
    convertedProfileId: actor.role === 'customer' ? actor.userId : null,
    orderId: order.id,
    discardedReason: null,
    statePath: ['LEAD', 'CONVERTED'],
  };
  ctx.leads.put(rec);
  return rec.id;
}

/**
 * 推广活动汇总：每个活动的线索数 / 转客户数 / 下单数 / 实收 / 活动开销 / 净额。
 * 活动开销只登记不复核，净额 = 实收 − 活动开销，为负说明这场活动还没回本。
 */
function promotionStats(ctx) {
  // 订单与实收按「线索的推广活动」归集：线索转化后订单继承活动编号，收入不重复计
  const { channelStats } = require('./leads');
  const stats = channelStats({ leads: ctx.leads, orders: ctx.orders, ledger: ctx.ledger }, null);
  const byPromo = new Map();
  for (const l of ctx.leads.list()) {
    const k = l.promotionId || '';
    if (!byPromo.has(k)) byPromo.set(k, { leads: 0, converted: 0, discarded: 0, orders: 0, received: 0, cancelled: 0 });
    const r = byPromo.get(k);
    r.leads += 1;
    if (l.state === 'CONVERTED') r.converted += 1;
    if (l.state === 'DISCARDED') r.discarded += 1;
  }
  for (const row of stats.channels) {
    const r = byPromo.get(row.promotionId) || { leads: 0, converted: 0, discarded: 0, orders: 0, received: 0, cancelled: 0 };
    byPromo.set(row.promotionId, Object.assign(r, { orders: row.orders || 0, received: row.received || 0, cancelled: row.cancelled || 0 }));
  }
  const out = [];
  for (const promo of ctx.promotions.list()) {
    const r = byPromo.get(promo.id) || { leads: 0, converted: 0, discarded: 0, orders: 0, received: 0, cancelled: 0 };
    out.push({
      ...promotionView(promo, promo.costCents),
      anchorCount: ctx.anchors.list((a) => a.promotionId === promo.id).length,
      leads: r.leads,
      converted: r.converted,
      discarded: r.discarded,
      orders: r.orders,
      cancelled: r.cancelled,
      receivedYuan: Number((r.received / 100).toFixed(2)),
      netYuan: Number(((r.received - promo.costCents) / 100).toFixed(2)),
    });
  }
  out.sort((a, b) => String(b.startedOn).localeCompare(String(a.startedOn)) || String(a.id).localeCompare(String(b.id)));
  return { promotions: out };
}

module.exports = {
  SYSTEM_CHANNELS,
  CUSTOM_PREFIX,
  PROMO_STATE,
  PROMO_STATE_LABEL,
  ANCHOR_TYPE,
  ANCHOR_TYPE_LABEL,
  ANCHOR_STATUS,
  ATTRIBUTION,
  ATTRIBUTION_LABEL,
  JsonlRepo,
  ChannelRepo,
  PromotionRepo,
  AnchorRepo,
  isCustomChannel,
  baselineChannelName,
  promotionView,
  anchorView,
  channelView,
  createChannel,
  updateChannel,
  createPromotion,
  updatePromotion,
  createAnchor,
  setAnchorState,
  claimAnchor,
  resolveEntry,
  resolveOrderOrigin,
  registerOnOrder,
  claimByCustomer,
  promotionStats,
};
