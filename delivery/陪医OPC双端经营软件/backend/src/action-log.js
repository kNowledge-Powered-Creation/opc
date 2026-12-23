'use strict';
/**
 * 动作日志：订单状态变更的「已确认」事实源，与订单快照同源回放。
 *
 * 为什么需要：快照是整表覆盖写，进程在「写快照」与「写动作日志」之间被杀时，
 * 两者会出现先后差。恢复时以快照为准，用日志补齐快照之后的动作，
 * 并给出「日志记录的动作未进入快照」的差异清单供人工核对——不静默吞掉。
 *
 * 行格式：{"k": actionId, "t": ts, "r": {actionId, action, orderId, orderNo, status, version, at}}
 */
const fs = require('fs');
const path = require('path');
const fault = require('./fault');

class ActionLog {
  constructor(file) {
    this.file = file;
    this.rows = new Map();
    this.corrupted = 0;
    this.writeFailures = 0;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.load();
    this.fd = fs.openSync(file, 'a');
  }

  load() {
    if (!fs.existsSync(this.file)) return this;
    for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const rec = JSON.parse(line);
        if (rec && rec.k && rec.r) this.rows.set(rec.k, rec.r);
      } catch (e) { this.corrupted += 1; }
    }
    return this;
  }

  /**
   * 追加一条已确认动作。写失败直接抛错——调用方此时订单已落盘，
   * 该错误表示「组合写入只完成一半」，由上层把它记入恢复差异而不是回滚订单。
   */
  append(rec) {
    fault.check(fault.FAULTS.ACTION_LOG_APPEND);
    try {
      fs.writeSync(this.fd, `${JSON.stringify({ k: rec.actionId, t: Date.now(), r: rec })}\n`);
      this.rows.set(rec.actionId, rec);
    } catch (e) {
      this.writeFailures += 1;
      throw e;
    }
    return rec;
  }

  get(actionId) {
    return this.rows.get(actionId) || null;
  }

  list() {
    return [...this.rows.values()];
  }

  /**
   * 恢复核对：快照里每张订单的最新版本号，是否等于日志里该订单的最大版本号。
   * 返回未进入快照的动作（典型场景：订单写入成功、日志写入失败，或日志被截断）。
   */
  diffOrders(orders) {
    const byOrder = new Map();
    for (const rec of this.rows.values()) {
      const cur = byOrder.get(rec.orderId);
      if (!cur || rec.version > cur.version) byOrder.set(rec.orderId, rec);
    }
    const missingInSnapshot = [];
    const aheadOfSnapshot = [];
    for (const [orderId, rec] of byOrder) {
      const o = orders.get(orderId);
      if (!o) { missingInSnapshot.push(rec); continue; }
      if (o.version < rec.version) aheadOfSnapshot.push({ orderId, snapshotVersion: o.version, loggedVersion: rec.version, actionId: rec.actionId, action: rec.action });
    }
    return { missingInSnapshot, aheadOfSnapshot, consistent: missingInSnapshot.length === 0 && aheadOfSnapshot.length === 0 };
  }

  stats() {
    return { actions: this.rows.size, corruptedLinesIgnored: this.corrupted, writeFailures: this.writeFailures, file: this.file };
  }

  close() {
    try { fs.closeSync(this.fd); } catch (e) { /* 已关闭 */ }
  }
}

module.exports = { ActionLog };