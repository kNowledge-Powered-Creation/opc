'use strict';
/**
 * 幂等表：动作去重（actionId）与事件去重（eventId）。
 *
 * 语义是「宁重放、不丢键」：同一次动作若幂等键写失败，调用方会拒绝本次动作，
 * 客户端用同一 actionId 重试时会被当作首次执行——因此键必须在业务落盘之前写好，
 * 且写失败必须冒泡（不得吞错），否则会出现「钱收了但第二次点击又收一次」。
 *
 * 落盘为 JSON 行，进程启动时回放；7 天有效、上限 2 万条。
 * 单行损坏（进程被强杀留下半截）不影响其余记录。
 */
const fs = require('fs');
const path = require('path');
const fault = require('./fault');

class Table {
  constructor(file, { ttlMs = 7 * 24 * 3600_000, max = 20000, label = 'table' } = {}) {
    this.file = file;
    this.label = label;
    this.ttlMs = ttlMs;
    this.max = max;
    this.map = new Map();
    this.corrupted = 0;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const rec = JSON.parse(line);
          if (rec && rec.k) this.map.set(rec.k, rec);
        } catch (e) { this.corrupted += 1; /* 半截行忽略 */ }
      }
    }
    this.fd = fs.openSync(file, 'a');
  }

  get(key) {
    const rec = this.map.get(key);
    if (!rec) return null;
    if (Date.now() - rec.t > this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    return rec.v;
  }

  /**
   * 写入并落盘。写失败抛错——调用方据此拒绝本次动作，由客户端用同一键重试。
   * 内存态先写、文件后写：文件失败时内存里保留该键，可避免同进程内二次重复执行。
   */
  set(key, value) {
    const rec = { k: key, t: Date.now(), v: value };
    this.map.set(key, rec);
    fault.check(fault.FAULTS.IDEMPOTENT_APPEND);
    fs.writeSync(this.fd, `${JSON.stringify(rec)}\n`);
    fs.fsyncSync(this.fd);
    if (this.map.size > this.max) this.gc();
    return value;
  }

  gc() {
    const cutoff = Date.now() - this.ttlMs;
    for (const [k, r] of this.map) if (r.t < cutoff) this.map.delete(k);
  }

  stats() {
    return { label: this.label, entries: this.map.size, corruptedLinesIgnored: this.corrupted, file: this.file };
  }

  close() {
    try { fs.closeSync(this.fd); } catch (e) { /* 已关闭 */ }
  }
}

module.exports = { Table };