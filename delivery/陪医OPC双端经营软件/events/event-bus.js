'use strict';
/**
 * 状态变更事件发布订阅契约 + 进程内事件总线。
 *
 * 契约（与业务字段解耦，只认这几个字段）：
 *   事件类型：status_changed（订单状态变更）
 *   事件载荷：{ orderId, newStatus, timestamp, oldStatus, summary, audience, ownerUid, escortUid, eventId, seq }
 *     audience 标明事件应对哪些角色可见；ownerUid（客户归属）与 escortUid（陪诊员归属）用于同角色内精确过滤
 *   订阅：on(eventType, callback) → 返回退订函数
 *   发布：emit(eventType, payload) → 返回 { delivered, seq, eventId }
 *
 * 实现约束：
 *   - emit 为同步调用：状态落库后立即发布，订阅方回调在本次调用栈内执行（同进程内零延迟）；
 *   - 订阅方异常被隔离，不反向影响动作端（动作已落库，回滚反而制造不一致）；
 *   - 慢订阅方超过缓冲上限时直接断开，由其走「全量拉取」路径补齐，不拖慢主流程。
 */

const EVENT_TYPES = Object.freeze({
  STATUS_CHANGED: 'status_changed',
  // 结算侧事件：收款登记与账目对平结果变更（订单状态不变，但账目状态变了）
  SETTLEMENT_CHANGED: 'settlement_changed',
  // 过程留痕事件：陪诊过程节点新增/重录（订单状态可不变，但过程可回溯信息变了）
  VISIT_RECORDED: 'visit_recorded',
});

/** 每类事件的必填字段与类型标识 */
const EVENT_SPEC = Object.freeze({
  status_changed: { required: ['orderId', 'newStatus', 'timestamp'] },
  settlement_changed: { required: ['orderId', 'timestamp'] },
  // 过程留痕：recordId 去重；nodeType 标识留痕节点；progress 为订单当前过程完成度
  visit_recorded: { required: ['orderId', 'recordId', 'nodeType', 'timestamp'] },
});

const MAX_BUFFER_BYTES = 256 * 1024;
const BACKLOG_LIMIT = 500;

class Subscription {
  constructor(eventType, callback, options) {
    this.eventType = eventType;
    this.callback = callback;
    this.actor = (options && options.actor) || null;
    this.received = 0;
    this.errors = 0;
    this.closed = false;
    this.cursor = null;
  }

  close() {
    this.closed = true;
  }
}

class EventBus {
  constructor(options) {
    const o = options || {};
    this.subs = new Set();
    this.backlog = [];
    this.backlogLimit = o.backlogLimit || BACKLOG_LIMIT;
    this.maxBufferBytes = o.maxBufferBytes || MAX_BUFFER_BYTES;
    this.seq = 0;
    this.bootId = `${process.pid.toString(36)}${Date.now().toString(36)}`.slice(-8);
    this.delivered = 0;
  }

  /**
   * 订阅。
   * @param {string} eventType 'status_changed' 或 '*'（全量）
   * @param {(payload:object)=>void} callback
   * @param {{actor?:object, filter?:(payload:object)=>boolean}} [options]
   *        filter 返回 false 的载荷不投递给该订阅方（端侧可见性）
   * @returns {Subscription}
   */
  on(eventType, callback, options) {
    if (typeof callback !== 'function') throw new TypeError('订阅回调必须是函数');
    if (eventType !== '*' && EVENT_TYPES[String(eventType).toUpperCase()] !== eventType) {
      throw new TypeError(`未登记的事件类型：${eventType}`);
    }
    const sub = new Subscription(eventType, callback, options);
    sub.filter = (options && options.filter) || null;
    this.subs.add(sub);
    return sub;
  }

  off(sub) {
    if (!sub) return;
    sub.close();
    this.subs.delete(sub);
  }

  /**
   * 发布。调用方必须保证「已落库」——本函数只负责投递。
   * @returns {{seq:number, eventId:string, delivered:number, payload:object}}
   */
  emit(eventType, payload) {
    const spec = EVENT_SPEC[eventType];
    if (!spec) {
      throw new TypeError(`未登记的事件类型：${eventType}`);
    }
    for (const f of spec.required) {
      if (!payload || payload[f] === undefined || payload[f] === null || payload[f] === '') {
        throw new TypeError(`事件载荷缺少必填字段：${f}`);
      }
    }
    const seq = ++this.seq;
    const full = Object.freeze({
      type: eventType,
      orderId: payload.orderId,
      newStatus: payload.newStatus === undefined ? null : payload.newStatus,
      oldStatus: payload.oldStatus || null,
      timestamp: payload.timestamp,
      summary: payload.summary || '',
      audience: payload.audience || [],
      ownerUid: payload.ownerUid || null,
      escortUid: payload.escortUid || null,
      by: payload.by || null,
      ledgerState: payload.ledgerState || null,
      settlement: payload.settlement || null,
      recordId: payload.recordId || null,
      nodeType: payload.nodeType || null,
      recordStatus: payload.recordStatus || null,
      progress: payload.progress || null,
      seq,
      bootId: this.bootId,
      eventId: `${this.bootId}:${seq}`,
    });
    this.backlog.push(full);
    if (this.backlog.length > this.backlogLimit) this.backlog.shift();

    let delivered = 0;
    for (const sub of [...this.subs]) {
      if (sub.closed) { this.subs.delete(sub); continue; }
      if (sub.eventType !== '*' && sub.eventType !== eventType) continue;
      if (sub.filter && !sub.filter(full)) continue;
      try {
        sub.callback(full);
        sub.received += 1;
        sub.cursor = full.eventId;
        delivered += 1;
      } catch (e) {
        sub.errors += 1;
        // 隔离：订阅方异常不得中断投递链，也不得回滚已落库的业务数据
        if (typeof sub.onError === 'function') sub.onError(e);
        if (sub.errors > 30) this.off(sub);
      }
      if (sub.pendingBytes && sub.pendingBytes > this.maxBufferBytes) this.off(sub);
    }
    this.delivered += delivered;
    return { seq, eventId: full.eventId, delivered, payload: full };
  }

  /** 断连补齐：游标之后（含）的事件；服务端重启则要求全量拉取 */
  replayAfter(cursor) {
    if (!cursor) return { events: [] };
    const idx = String(cursor).indexOf(':');
    const boot = idx === -1 ? String(cursor) : String(cursor).slice(0, idx);
    const seq = Number(String(cursor).slice(idx + 1));
    if (boot !== this.bootId || !Number.isFinite(seq)) return { reset: true, events: [] };
    return { events: this.backlog.filter((e) => e.seq > seq) };
  }

  stats() {
    return { subscribers: this.subs.size, seq: this.seq, bootId: this.bootId, delivered: this.delivered };
  }

  close() {
    for (const sub of this.subs) sub.close();
    this.subs.clear();
  }
}

/**
 * 端侧可见性：客户只看自己单、陪诊员只看派给自己的单、经营者全量。
 * 陪诊员侧必须按 escortUid 精确归属——同一角色名不代表同一人，仅凭 audience 会串单。
 */
function visibleTo(payload, actor) {
  if (!actor) return false;
  if (actor.role === 'opc') return true;
  if (!payload.audience || payload.audience.indexOf(actor.role) === -1) return false;
  if (actor.role === 'customer' && payload.ownerUid) return payload.ownerUid === actor.userId;
  if (actor.role === 'escort') return !!payload.escortUid && payload.escortUid === actor.userId;
  return false;
}

module.exports = { EVENT_TYPES, EVENT_SPEC, EventBus, Subscription, visibleTo };
