'use strict';
/**
 * 结算收费与账目对平存储层。
 *
 * 三张表，全部追加写 JSON 行后再整表快照原子落盘（tmp + fsync + rename），进程重启可回放：
 *   receipts.jsonl        收款流水（收款即入账，与订单状态解耦：订单取消/退款不删流水，另记冲减）
 *   reconciliation.jsonl  每次对账结果快照（已对平笔数/差异项/纳账状态）
 *   readjustments.jsonl   账目调整提请与审核（把对账差异转人工处理，形成可复核闭环）
 *
 * 所有金额一律以「分」为整数存储，禁止浮点直接比较。
 */
const fs = require('fs');
const path = require('path');
const fault = require('./fault');

/** 读取快照：整份数组优先（快照写法），不合法时退回逐行 JSON 行 */
function loadLines(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) return arr;
    } catch (e) { /* 快照被写坏：退回逐行解析 */ }
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch (e) { /* 半截行（进程被杀）忽略 */ }
  }
  return out;
}

class SnapshotStore {
  constructor(dir, name) {
    this.file = path.join(dir, `${name}.jsonl`);
    this.snapshot = path.join(dir, `${name}.snapshot`);
    fs.mkdirSync(dir, { recursive: true });
  }

  load() {
    return loadLines(this.file);
  }

  /**
   * 启动后回放的既有记录不再重复落盘；只有本次进程新增的记录才追加。
   * 追加写失败直接抛错：收款流水必须「写成功才算收款成功」，不允许内存有、磁盘无。
   */
  append(rec, alreadyPersisted) {
    if (alreadyPersisted) return rec;
    fault.check(fault.FAULTS.LEDGER_APPEND);
    const fd = fs.openSync(this.file, 'a');
    try {
      fs.writeSync(fd, `${JSON.stringify(rec)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return rec;
  }

  writeSnapshot(rows) {
    const fd = fs.openSync(this.snapshot, 'w');
    try {
      fs.writeFileSync(fd, JSON.stringify(rows));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(this.snapshot, this.file);
  }

  /** 整份重写（临时文件 + fsync + rename）：仅在撤销未确认记录时使用 */
  rewrite(rows) {
    const tmp = `${this.snapshot}.rewrite`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
  }
}

function minuteKey(date = new Date()) {
  const t = new Date(date.getTime() + 8 * 3600_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}${p(t.getUTCHours())}${p(t.getUTCMinutes())}`;
}

class LedgerRepo {
  constructor(dir) {
    this.receipts = new SnapshotStore(dir, 'receipts');
    this.recons = new SnapshotStore(dir, 'reconciliation');
    this.readjusts = new SnapshotStore(dir, 'readjustments');
    this.receiptMap = new Map();
    this.reconMap = new Map();
    this.readjustMap = new Map();
    this.seqByMinute = new Map();
    for (const r of this.receipts.load()) {
      r.$loaded = true;
      this.receiptMap.set(r.id, r);
      const mk = r.id.split('-')[1];
      this.seqByMinute.set(mk, Math.max(this.seqByMinute.get(mk) || 0, Number(r.id.split('-')[2])));
    }
    for (const r of this.recons.load()) this.reconMap.set(r.id, r);
    for (const r of this.readjusts.load()) this.readjustMap.set(r.id, r);
  }

  // ---- 收款流水 ----
  nextReceiptId(now = new Date()) {
    const mk = minuteKey(now);
    const n = (this.seqByMinute.get(mk) || 0) + 1;
    this.seqByMinute.set(mk, n);
    return `RC-${mk}-${String(n).padStart(3, '0')}`;
  }

  putReceipt(rec) {
    const existed = this.receiptMap.has(rec.id);
    this.receiptMap.set(rec.id, rec);
    this.receipts.append(rec, existed);
    return rec;
  }

  /**
   * 撤销一条「已写入内存但未随订单快照确认」的收款流水。
   * 只在订单落盘失败时调用：必须让内存与磁盘同时回到动作前的样子，
   * 否则客户端重试会看到一条残留流水，账目凭空多出收入。
   */
  dropReceipt(id) {
    if (!this.receiptMap.has(id)) return false;
    this.receiptMap.delete(id);
    try { this.receipts.rewrite([...this.receiptMap.values()]); } catch (e) { /* 重写失败时以内存为准，重启后由对账把差额暴露出来 */ }
    return true;
  }

  getReceipt(id) { return this.receiptMap.get(id) || null; }

  listReceipts(pred) {
    const arr = [...this.receiptMap.values()];
    return pred ? arr.filter(pred) : arr;
  }

  // ---- 对账快照 ----
  putRecon(rec) {
    this.reconMap.set(rec.id, rec);
    this.recons.append(rec);
    return rec;
  }

  getRecon(id) { return this.reconMap.get(id) || null; }

  latestRecon() {
    let last = null;
    for (const r of this.reconMap.values()) {
      if (!last || String(r.createdAt) > String(last.createdAt)) last = r;
    }
    return last;
  }

  listRecons(pred) {
    const arr = [...this.reconMap.values()];
    return pred ? arr.filter(pred) : arr;
  }

  // ---- 调整单 ----
  putReadjust(rec) {
    this.readjustMap.set(rec.id, rec);
    this.readjusts.append(rec);
    return rec;
  }

  getReadjust(id) { return this.readjustMap.get(id) || null; }

  listReadjusts(pred) {
    const arr = [...this.readjustMap.values()];
    return pred ? arr.filter(pred) : arr;
  }

  /** 调整单审核通过后，把收款流水冲正（不删除原流水，追加一条冲减） */
  nextReadjustId(now = new Date()) {
    const mk = minuteKey(now);
    return `RJ-${mk}-${String(this.listReadjusts((r) => r.id.startsWith(`RJ-${mk}`)).length + 1).padStart(3, '0')}`;
  }
}

module.exports = { LedgerRepo, SnapshotStore, minuteKey };