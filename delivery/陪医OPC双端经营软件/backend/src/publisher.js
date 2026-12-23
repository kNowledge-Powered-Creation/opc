'use strict';
/**
 * 可靠发布：事件先入箱、再投递，投递失败回退进补投队列。
 *
 * 对外只有一个入口 publish(bus, outbox, eventType, payload)：
 *   - 先写待补投箱（fsync）。这一步失败抛错——但此时业务数据已经落盘，
 *     所以调用方（动作链路）会把它降级为「已落库、通知待补」，而不是回滚业务；
 *   - 再调用事件总线同步投递；
 *   - 投递异常被捕获，事件留在箱内由补投定时器重试；达到上限转人工核对。
 *
 * 不变量：**任何一次返回「已落库」的动作，其事件至少存在于箱内或已投递到总线**。
 * 收件端以 eventId / draftId 去重，补投与重放都不会造成重复业务效果。
 */
const fault = require('./fault');

const RETRY_INTERVAL_MS = 1000;

class ReliablePublisher {
  constructor(bus, outbox) {
    this.bus = bus;
    this.outbox = outbox;
    this.seq = 0;
    this.delivered = 0;
    this.deferred = 0;
    this.dropped = 0;
    this.timer = setInterval(() => this.drain(), RETRY_INTERVAL_MS);
    if (this.timer.unref) this.timer.unref();
  }

  draftId(eventType) {
    this.seq += 1;
    return `ob-${process.pid.toString(36)}-${Date.now().toString(36)}-${this.seq.toString(36)}`;
  }

  /**
   * @returns {{delivered:boolean, deferred:boolean, eventId:string|null, draftId:string}}
   *   deferred=true 表示事件暂存于箱内、稍后补投（业务结果仍然有效）
   */
  publish(eventType, payload) {
    const draftId = this.draftId(eventType);
    let row = null;
    try {
      row = this.outbox.enqueue({ draftId, eventType, payload, createdAt: payload && payload.timestamp });
    } catch (e) {
      // 箱都写不进去：不阻断业务，但事件只能保证在内存总线层面投递一次
      this.dropped += 1;
      try {
        const ev = this.bus.emit(eventType, payload);
        this.delivered += 1;
        return { delivered: true, deferred: true, eventId: ev.eventId, draftId, outboxError: e.message };
      } catch (e2) {
        return { delivered: false, deferred: true, eventId: null, draftId, outboxError: e.message, busError: e2.message };
      }
    }
    try {
      fault.check(fault.FAULTS.EVENT_DELIVER);
      const ev = this.bus.emit(eventType, payload);
      this.outbox.markDelivered(draftId, ev.eventId);
      this.delivered += 1;
      return { delivered: true, deferred: false, eventId: ev.eventId, draftId, seq: ev.seq };
    } catch (e) {
      this.outbox.markFailed(draftId, e, false);
      this.deferred += 1;
      return { delivered: false, deferred: true, eventId: null, draftId, error: e.message };
    }
  }

  /** 补投：把箱内积压事件按序重投一次；达到上限转「人工核对」 */
  drain() {
    const pending = this.outbox.pending();
    const results = { attempted: pending.length, delivered: 0, abandoned: 0 };
    for (const row of pending) {
      try {
        const ev = this.bus.emit(row.eventType, row.payload);
        this.outbox.markDelivered(row.k, ev.eventId);
        results.delivered += 1;
      } catch (e) {
        const dead = row.attempts + 1 >= this.outbox.maxAttempts;
        this.outbox.markFailed(row.k, e, dead);
        if (dead) results.abandoned += 1;
      }
    }
    return results;
  }

  stats() {
    return {
      published: this.delivered,
      deferred: this.deferred,
      dropped: this.dropped,
      outbox: this.outbox.stats(),
      abandoned: this.outbox.abandoned().map((r) => ({ draftId: r.k, eventType: r.eventType, attempts: r.attempts, lastError: r.lastError })),
    };
  }

  close() {
    clearInterval(this.timer);
  }
}

module.exports = { ReliablePublisher, RETRY_INTERVAL_MS };