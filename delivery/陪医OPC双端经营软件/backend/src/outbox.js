'use strict';
/**
 * 待补投事件箱：事件发布失败不影响已落库的业务结果，但也不允许事件消失。
 *
 * 写入时序（与动作链路一致）：
 *   1) 业务数据落盘；
 *   2) 先入箱（append 一行，fsync）——入箱失败只记审计，不阻断；
 *   3) 发布到事件总线；发布成功即标记已投；
 *   4) 发布失败 → 保留在箱内，由 1 秒一次的补投定时器重试，最多 8 次后转「人工核对」。
 *
 * 重启后：箱内所有未投事件在启动自检时补投一次，收件端按 eventId 去重，重复投递无害。
 */
const fs = require('fs');
const path = require('path');

const PENDING = 'PENDING';
const DELIVERED = 'DELIVERED';
const ABANDONED = 'ABANDONED';
/** 只保留最近 500 条已投/已弃记录用于统计，避免单文件无限增长 */
const KEEP_ROWS = 500;

class Outbox {
  constructor(file, opts = {}) {
    this.file = file;
    this.snapshot = `${file}.snapshot`;
    this.maxAttempts = opts.maxAttempts || 8;
    this.rows = new Map(); // key: draftId → row
    this.seq = 0;
    this.corrupted = 0;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.load();
  }

  /**
   * 装载：快照（整份，最新状态）先载入，再叠加追加日志（WAL，快照之后新入箱/状态变更）。
   * 日志只追加、快照整份重写，两者合起来保证「已入箱未投」的行在任意时刻都可恢复。
   */
  load() {
    for (const f of [this.snapshot, this.file]) {
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const rec = JSON.parse(line);
          if (!rec || !rec.k) continue;
          this.rows.set(rec.k, rec);
          this.seq = Math.max(this.seq, Number(rec.s) || 0);
        } catch (e) { this.corrupted += 1; }
      }
    }
    return this;
  }

  /** 追加一行并 fsync；失败抛错（调用方决定是否阻断业务） */
  append(row) {
    const fd = fs.openSync(this.file, 'a');
    try {
      fs.writeSync(fd, `${JSON.stringify(row)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.rows.set(row.k, row);
    return row;
  }

  enqueue(draft) {
    const s = ++this.seq;
    const row = {
      k: draft.draftId,
      s,
      state: PENDING,
      eventType: draft.eventType,
      payload: draft.payload,
      createdAt: draft.createdAt || new Date().toISOString(),
      attempts: 0,
      lastError: null,
      deliveredEventId: null,
    };
    return this.append(row);
  }

  markDelivered(draftId, eventId) {
    const row = this.rows.get(draftId);
    if (!row) return null;
    Object.assign(row, { state: DELIVERED, deliveredEventId: eventId, deliveredAt: new Date().toISOString() });
    this.compact();
    return row;
  }

  markFailed(draftId, error, dead) {
    const row = this.rows.get(draftId);
    if (!row) return null;
    row.attempts += 1;
    row.lastError = String(error && error.message ? error.message : error).slice(0, 200);
    if (dead) row.state = ABANDONED;
    this.persist();
    return row;
  }

  /** 整份快照重写（临时文件 + fsync + rename），随后清空追加日志 */
  persist() {
    const all = [...this.rows.values()].sort((a, b) => a.s - b.s);
    const tmp = `${this.file}.persist.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, all.map((r) => JSON.stringify(r)).join('\n') + (all.length ? '\n' : ''));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.snapshot);
    fs.truncateSync(this.file, 0);
  }

  /** 压缩：保留全部未投 + 最近 KEEP_ROWS 条终态记录，整份重写 */
  compact() {
    const all = [...this.rows.values()].sort((a, b) => a.s - b.s);
    if (all.length <= KEEP_ROWS * 2) return;
    const pending = all.filter((r) => r.state === PENDING);
    const done = all.filter((r) => r.state !== PENDING).slice(-KEEP_ROWS);
    const keep = [...pending, ...done].sort((a, b) => a.s - b.s);
    const tmp = `${this.file}.compact.tmp`;
    fs.writeFileSync(tmp, keep.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.renameSync(tmp, this.snapshot);
    fs.truncateSync(this.file, 0);
    this.rows = new Map(keep.map((r) => [r.k, r]));
  }

  pending() {
    return [...this.rows.values()].filter((r) => r.state === PENDING).sort((a, b) => a.s - b.s);
  }

  abandoned() {
    return [...this.rows.values()].filter((r) => r.state === ABANDONED);
  }

  stats() {
    const all = [...this.rows.values()];
    return {
      total: all.length,
      pending: all.filter((r) => r.state === PENDING).length,
      delivered: all.filter((r) => r.state === DELIVERED).length,
      abandoned: all.filter((r) => r.state === ABANDONED).length,
      file: this.file,
    };
  }

  close() { /* 每次写入即时关闭，无长连接 */ }
}

module.exports = { Outbox, PENDING, DELIVERED, ABANDONED };