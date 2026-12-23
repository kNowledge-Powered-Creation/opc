'use strict';
/**
 * 陪诊过程记录存储（零外部依赖）。
 *
 * 落盘形态：
 *   records.jsonl   每条记录一行，追加写（fsync 后返回），进程启动回放；
 *                   同一订单同一节点重录时追加一条新版本，回放取最新版本（历史版本保留可追溯）。
 *
 * 硬约束（与 contract/visit-record.js 对应）：
 *   1) 无 orderId 的记录不落库；
 *   2) 每笔订单在内存里维护 nodeType → 最新记录 的索引，查询 O(1)；
 *   3) 落盘文件与订单仓库同目录，订单被删除时记录成为孤儿，由 scanOrphans() 暴露，不允许静默存在。
 */
const fs = require('fs');
const path = require('path');
const fault = require('./fault');

function recordKey(orderId, nodeType) {
  return `${orderId}|${nodeType}`;
}

class VisitRepo {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'records.jsonl');
    /** key = orderId|nodeType → 最新记录；value 携带版本历史 versions[] */
    this.index = new Map();
    /** recordId → 记录（幂等回放） */
    this.byId = new Map();
    this.fd = fs.openSync(this.file, 'a');
  }

  /** 回放：同一订单同一节点只保留最新内容，版本号连续 */
  load() {
    if (!fs.existsSync(this.file)) return this;
    const lines = fs.readFileSync(this.file, 'utf8').split('\n');
    for (const line of lines) {
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); } catch (e) { continue; /* 半截行（进程被强杀）忽略，不影响已提交记录 */ }
      this.apply(rec);
    }
    return this;
  }

  apply(rec) {
    const key = recordKey(rec.orderId, rec.nodeType);
    const prev = this.index.get(key);
    const merged = prev
      ? Object.assign({}, rec, { versions: prev.versions.concat([{ version: prev.version, content: prev.content, occurredAt: prev.occurredAt, operatorName: prev.operatorName }]) })
      : Object.assign({}, rec, { versions: [] });
    this.index.set(key, merged);
    this.byId.set(rec.id, merged);
    return merged;
  }

  latest(orderId, nodeType) {
    return this.index.get(recordKey(orderId, nodeType)) || null;
  }

  getById(recordId) {
    return this.byId.get(recordId) || null;
  }

  /** 某订单的有效记录（每节点最新版本），按节点顺序返回 */
  listByOrder(orderId) {
    const out = [];
    for (const rec of this.index.values()) if (rec.orderId === orderId) out.push(rec);
    return out.sort((a, b) => a.seq - b.seq);
  }

  /** 全部订单的聚合：orderId → records[] */
  groupByOrder() {
    const map = new Map();
    for (const rec of this.index.values()) {
      if (!map.has(rec.orderId)) map.set(rec.orderId, []);
      map.get(rec.orderId).push(rec);
    }
    for (const arr of map.values()) arr.sort((a, b) => a.seq - b.seq);
    return map;
  }

  /** 追加（先 fsync 后返回落盘时间）；同节点重复提交由调用方判定是覆盖还是拒绝 */
  append(rec) {
    const line = JSON.stringify(rec) + '\n';
    fault.check(fault.FAULTS.RECORD_APPEND);
    fs.writeSync(this.fd, line);
    fs.fsyncSync(this.fd);
    return this.apply(rec);
  }

  /** 重名判定：同订单同节点同版本（网络重试、并发双击） */
  duplicateOf(rec) {
    const cur = this.index.get(recordKey(rec.orderId, rec.nodeType));
    if (!cur) return null;
    return cur.version >= rec.version ? cur : null;
  }

  /**
   * 孤儿扫描：返回所有「订单不存在」的记录。
   * @param {(orderId:string)=>boolean} orderExists
   */
  scanOrphans(orderExists) {
    const out = [];
    for (const rec of this.index.values()) {
      if (!orderExists(rec.orderId)) out.push(rec);
    }
    return out;
  }

  /**
   * 无订单归属的记录：orderId 为空，或该 orderId 在任何订单里都从未出现过。
   * 只按「空归属」判定——订单内部 id 与本文件 id 同为主键即可，不比对编号格式；
   * 以 ID_PATTERN 这类正则去套主键会把合法订单误判为孤儿（本运行时的 RegExp 对非 0 位置串匹配不可靠）。
   * @param {(orderId:string)=>boolean} orderExists
   */
  scanUnattached(orderExists) {
    return [...this.index.values()].filter((r) => !r.orderId || typeof r.orderId !== 'string' || !orderExists(r.orderId));
  }

  /** 已开始陪诊但必录节点未齐的订单（过程完成状态回传用） */
  scanIncomplete(orderStateOf, requiredNodes) {
    const out = [];
    for (const [orderId, recs] of this.groupByOrder()) {
      const state = orderStateOf(orderId);
      if (state !== 'IN_SERVICE' && state !== 'COMPLETED') continue;
      const done = new Set(recs.map((r) => r.nodeType));
      const missing = requiredNodes.filter((n) => !done.has(n));
      if (missing.length) out.push({ orderId, orderState: state, missing });
    }
    return out;
  }

  stats() {
    const orders = new Set();
    let versions = 0;
    for (const rec of this.index.values()) { orders.add(rec.orderId); versions += 1 + rec.versions.length; }
    return { records: this.index.size, orders: orders.size, versions, file: this.file };
  }

  close() {
    try { fs.closeSync(this.fd); } catch (e) { /* 已关闭 */ }
  }
}

module.exports = { VisitRepo, recordKey };
