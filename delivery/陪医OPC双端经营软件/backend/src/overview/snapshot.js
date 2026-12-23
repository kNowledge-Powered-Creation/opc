'use strict';
/**
 * 数据归一：把各经营环节的数据源读成一份只读快照。
 *
 * 为什么要有这一层：经营总览错，九成错在「每个模块自己算一遍」——
 * 获客模块按 7 天算线索、订单模块按东八区自然日算单、结算模块按收款时间算钱，
 * 三张数字摆在一个屏幕上就会被拿去互相印证，口径一差就是经营判断错误。
 * 这里把三处数据统一成「同一批实体 + 同一时间轴」，聚合函数只认这份快照。
 *
 * 东八区日切：区间边界按北京时间算，服务器时区不影响结果。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DAY = 24 * 3600_000;
const TZ_OFFSET = 8 * 3600_000;

/** 业务日期 YYYYMMDD（东八区） */
function bizDay(iso) {
  const t = new Date(new Date(iso).getTime() + TZ_OFFSET);
  return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCDate()).padStart(2, '0')}`;
}

function bizMonth(iso) {
  return bizDay(iso).slice(0, 6);
}

/**
 * 把「统计期」解析为闭区间 [from, to]（毫秒）与业务日标签。
 * 统计单位 = 北京时间的自然日；day=今天 时 to 取当天 23:59:59.999。
 */
function resolveRange({ day, from, to, now = new Date() } = {}) {
  const nowMs = new Date(now).getTime();
  const todayStartMs = Math.floor((nowMs + TZ_OFFSET) / DAY) * DAY - TZ_OFFSET;
  const endOf = (startMs) => startMs + DAY - 1;

  if (day === 'today' || (!day && !from && !to)) {
    return { kind: 'day', from: todayStartMs, to: endOf(todayStartMs), label: bizDay(now) };
  }
  if (day === 'mtd') {
    const s = Date.UTC(new Date(nowMs + TZ_OFFSET).getUTCFullYear(), new Date(nowMs + TZ_OFFSET).getUTCMonth(), 1) - TZ_OFFSET;
    return { kind: 'month-to-date', from: s, to: endOf(todayStartMs), label: `${bizMonth(now)} 至今` };
  }
  if (day === 'last7' || day === '7d') {
    const s = todayStartMs - 6 * DAY;
    return { kind: 'last7', from: s, to: endOf(todayStartMs), label: '近 7 日' };
  }
  if (day === '30d') {
    const s = todayStartMs - 29 * DAY;
    return { kind: '30d', from: s, to: endOf(todayStartMs), label: '近 30 日' };
  }
  if (day === '90d') {
    const s = todayStartMs - 89 * DAY;
    return { kind: '90d', from: s, to: endOf(todayStartMs), label: '近 90 日' };
  }
  if (day === 'yesterday') {
    const s = todayStartMs - DAY;
    return { kind: 'day', from: s, to: endOf(s), label: bizDay(new Date(s + 1000)) };
  }
  if (typeof day === 'string' && /^(\d{4})-?(\d{1,2})-?(\d{1,2})$/.test(day)) {
    const m = day.match(/^(\d{4})-?(\d{1,2})-?(\d{1,2})$/);
    if (+m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) throw new Error(`统计期不合法：${day} 不是有效日期`);
    const s = Date.UTC(+m[1], +m[2] - 1, +m[3]) - TZ_OFFSET;
    return { kind: 'day', day: `${m[1]}${m[2]}${m[3]}`, from: s, to: endOf(s), label: `${m[1]}${m[2]}${m[3]}` };
  }
  if (typeof day === 'string' && /^(\d{4})-?(\d{2})$/.test(day)) {
    const m = day.match(/^(\d{4})-?(\d{2})$/);
    const s = Date.UTC(+m[1], +m[2] - 1, 1) - TZ_OFFSET;
    const e = Date.UTC(+m[1], +m[2], 1) - TZ_OFFSET - 1;
    return { kind: 'month', from: s, to: e, label: `${m[1]}-${m[2]}` };
  }
  if (from && to) {
    const s = startOfBizDay(from);
    const e = endOfBizDay(to);
    if (!(e >= s)) throw new Error('统计期不合法：结束日早于开始日');
    return { kind: s === e - DAY + 1 ? 'day' : 'custom', from: s, to: e, label: `${bizDay(new Date(s + 1000))}~${bizDay(new Date(e))}` };
  }
  throw new Error('统计期不合法：需给出 day 或 from+to');
}

function startOfBizDay(ymd) {
  const m = String(ymd).replace(/-/g, '').match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!m) throw new Error(`日期格式应为 YYYY-MM-DD：${ymd}`);
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  // 回写校验：2 月 31 日会被 Date 静默进位到 3 月，必须拒绝而不是算出别的期间
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (mo < 1 || mo > 12 || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    throw new Error(`统计期不合法：${ymd} 不是有效日期`);
  }
  return Date.UTC(y, mo - 1, d) - TZ_OFFSET;
}

function endOfBizDay(ymd) {
  return startOfBizDay(ymd) + DAY - 1;
}

/**
 * 读取数据源。支持两种形态：
 *   1) 目录（推荐）：orders.json / leads.json / order_index.jsonl / business.json
 *   2) 单个 JSON 文件包：{ orders:[], leads:[], items:[], escorts:[] }
 * 订单同时兼容两套字段：
 *   - 双端同步服务落盘的 orders.json（status 为 PENDING_DISPATCH 等大写枚举、金额以分记录）
 *   - 统一 OrderView（state 为 CREATED 等、data 内挂业务字段）
 */
function loadSnapshot(src) {
  let raw;
  if (fs.existsSync(src) && fs.statSync(src).isDirectory()) {
    raw = { orders: [], leads: [], escorts: [], items: [], index: [] };
    const readJSON = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null);
    const orders = readJSON(path.join(src, 'orders.json'));
    if (orders) raw.orders = orders.orders || orders;
    const leads = readJSON(path.join(src, 'leads.json'));
    if (leads) raw.leads = leads.leads || leads;
    const biz = readJSON(path.join(src, 'business.json'));
    if (biz) {
      raw.escorts = biz.escorts || [];
      raw.items = biz.items || [];
      raw.customers = biz.customers || [];
      raw.channels = biz.channels || [];
    }
    const idxFile = path.join(src, 'order_index.jsonl');
    if (fs.existsSync(idxFile)) {
      raw.index = fs.readFileSync(idxFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    }
  } else if (fs.existsSync(src)) {
    raw = JSON.parse(fs.readFileSync(src, 'utf8'));
    if (Array.isArray(raw)) raw = { orders: raw };
  } else {
    throw new Error(`数据源不存在：${src}`);
  }
  return normalizeSnapshot(raw);
}

function normalizeSnapshot(raw) {
  const escorts = new Map((raw.escorts || []).map((e) => [e.id, e]));
  const items = (raw.items && raw.items.length ? raw.items : DEFAULT_ITEMS).map((i) => ({ ...i }));
  const defaultRate = 0.6;

  const orders = (raw.orders || []).map((o) => normalizeOrder(o, escorts, defaultRate));
  const index = (raw.index || []).map((r) => normalizeIndexRow(r));

  const leads = (raw.leads || []).map((l) => ({
    id: l.id,
    channel: l.channel || '未标注',
    status: String(l.status || l.state || 'NEW').toUpperCase(),
    createdAt: l.createdAt || l.created_at,
    convertedAt: l.convertedAt || l.converted_at || null,
    customerId: l.customerId || null,
  }));

  const customers = (raw.customers || []).map((c) => ({ ...c }));
  const channels = (raw.channels || []).map((c) => ({ ...c }));

  return { orders, index, leads, escorts, items, customers, channels, warnings: [] };
}

const DEFAULT_ITEMS = [
  { code: 'PRE_PLAN', name: '诊前规划与预约（远程）', unit: '次', price: 80, hours: 0.5 },
  { code: 'HALF_DAY', name: '院内陪同·半天（4 小时）', unit: '单', price: 260, hours: 4.0 },
  { code: 'FULL_DAY', name: '院内陪同·全天（8 小时）', unit: '单', price: 420, hours: 8.0 },
  { code: 'COMM_RECORD', name: '医患沟通协助与医嘱记录', unit: '单', price: 60, hours: 0.3 },
  { code: 'EXAM_ESCORT', name: '检查陪检（院内单项）', unit: '项', price: 100, hours: 1.5 },
  { code: 'PICKUP', name: '代取报告/代取药', unit: '次', price: 70, hours: 1.0 },
  { code: 'FOLLOWUP', name: '复诊提醒与随访（电话＋短信）', unit: '次', price: 30, hours: 0.2 },
  { code: 'REMOTE_CITY', name: '异地就医陪同（含接送）', unit: '单', price: 680, hours: 8.0 },
];

/** 八状态归一：同步服务的大写枚举 → 统一编码 */
const STATUS_ALIAS = {
  PENDING_DISPATCH: 'PENDING_DISPATCH',
  CREATED: 'PENDING_DISPATCH',
  DISPATCHED: 'DISPATCHED',
  ASSIGNED: 'DISPATCHED',
  ACCEPTED: 'ACCEPTED',
  IN_SERVICE: 'IN_SERVICE',
  COMPLETED: 'COMPLETED',
  PAID: 'COMPLETED',
  SETTLED: 'SETTLED',
  CANCELLED: 'CANCELLED',
};

function normStatus(s) {
  const k = String(s || '').trim().toUpperCase();
  if (!STATUS_ALIAS[k]) throw new Error(`未知订单状态：${s}`);
  return STATUS_ALIAS[k];
}

function toCents(yuanOrCents, assumedCents) {
  if (yuanOrCents === null || yuanOrCents === undefined) return null;
  const n = Number(yuanOrCents);
  if (!Number.isFinite(n)) return null;
  return assumedCents ? Math.round(n) : Math.round(n * 100);
}

function normalizeOrder(o, escorts, defaultRate) {
  const data = o.data || {};
  const status = normStatus(o.status || o.state);
  const charges = o.charges || data.charges || null;
  const receivable =
    charges && Number.isFinite(Number(charges.subtotal))
      ? toCents(charges.subtotal, true)
      : toCents(data.receivable ?? data.receivableYuan, !!data.receivable);
  const payment = o.payment || data.payment || null;
  const paid = payment && Number.isFinite(Number(payment.paid)) ? toCents(payment.paid, true) : 0;
  const escort = escorts.get(o.escortId || data.assignee?.id) || null;
  const rate = o.costRate ?? data.assignee?.costRate ?? escort?.costRate ?? defaultRate;
  const billed = status === 'COMPLETED' || status === 'SETTLED';
  const paidCents = status === 'SETTLED' ? (receivable ?? paid) : paid;
  return {
    id: o.id || o.orderNo,
    orderNo: o.orderNo || o.id,
    status,
    createdAt: o.createdAt || o.updatedAt || data.scheduledAt || null,
    appointmentAt: o.appointmentAt || data.scheduledAt || null,
    checkinAt: o.checkinAt || data.checkinAt || null,
    completedAt: completedAtOf(o),
    settledAt: o.payment?.paidAt || data.paidAt || null,
    createdAtRaw: o.createdAt || null,
    escortId: o.escortId || data.assignee?.id || null,
    escortName: o.escortName || data.assignee?.name || null,
    customerId: o.customerId || data.payer?.id || null,
    channel: o.channel || data.channel || '未标注',
    summary: o.summary || data.visitRecord?.summary || data.summary || null,
    familySyncedAt: o.familySyncedAt || data.familySyncedAt || null,
    region: o.region || data.hospital?.region || null,
    receivable: receivable ?? 0,
    paid: billed ? paidCents ?? 0 : 0,
    commission: billed ? Math.round((paidCents ?? 0) * Number(rate || 0)) : 0,
    costRate: Number(rate || 0),
    hasReceivable: receivable !== null,
    raw: o,
  };
}

/** 完单时刻：时间线里第一次进入已完单的时刻；缺时间线时退回 updatedAt */
function completedAtOf(o) {
  const tl = Array.isArray(o.timeline) ? o.timeline : [];
  const hit = tl.find((t) => t && (t.status === 'COMPLETED' || t.status === 'PAID'));
  if (hit && hit.at) return hit.at;
  if (['COMPLETED', 'SETTLED'].includes(String(o.status || '').toUpperCase())) return o.updatedAt || null;
  return null;
}

function normalizeIndexRow(r) {
  // order_index.jsonl 由结算环节写：{orderNo, income, cost, net, closed, reconcile, bizDay}
  const status = r.reconcile === 'OK' ? 'SETTLED' : String(r.closed) === 'true' ? 'COMPLETED' : 'OPEN';
  return {
    orderNo: r.orderNo,
    status,
    bizDay: r.bizDay || (r.closedAt ? bizDay(r.closedAt) : null),
    income: toCents(r.income, true),
    cost: toCents(r.cost, true),
    net: toCents(r.net, true),
    reconcile: r.reconcile || null,
    raw: r,
  };
}

module.exports = {
  DAY, TZ_OFFSET, bizDay, bizMonth, resolveRange, startOfBizDay, endOfBizDay,
  loadSnapshot, normalizeSnapshot, normalizeOrder, normStatus, STATUS_ALIAS, DEFAULT_ITEMS,
  bizMonthOf: bizMonth,
};
