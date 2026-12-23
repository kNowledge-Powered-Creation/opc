'use strict';
/**
 * 故障注入开关（仅用于故障演练与回归，生产默认全关）。
 *
 * 复用方式：演练脚本在进程内 require 本模块后 set('key', n)，
 * 对应写路径在真正落盘前调用 check('key')，命中即抛 FaultInjected。
 * 故障点只放在「持久化边界」——内存态与磁盘态之间的那一步，
 * 这正是真实崩溃（掉电、磁盘满、被 kill）会发生的位置。
 */

const FAULTS = Object.freeze({
  // 订单快照落盘失败（临时文件写入/rename 失败）
  ORDER_WRITE: 'order.write',
  // 订单快照 rename 后 fsync 目录失败（数据可能已在、但无法确认）
  ORDER_DIR_FSYNC: 'order.dir_fsync',
  // 收款流水追加写失败
  LEDGER_APPEND: 'ledger.append',
  // 过程留痕追加写失败
  RECORD_APPEND: 'record.append',
  // 幂等表追加写失败
  IDEMPOTENT_APPEND: 'idempotent.append',
  // 事件总线投递失败（模拟订阅方/传输层异常）
  EVENT_DELIVER: 'event.deliver',
  // 动作日志追加写失败（订单已落盘、日志未落盘的半完成状态）
  ACTION_LOG_APPEND: 'action_log.append',
});

const counters = new Map();
const hooks = new Map();

class FaultInjected extends Error {
  constructor(key) {
    super(`注入故障：${key}`);
    this.name = 'FaultInjected';
    this.code = 'FAULT_INJECTED';
    this.fault = key;
  }
}

/**
 * 设置某故障点的剩余注入次数。n<=0 或 delete 表示关闭。
 * 支持的 key 见 FAULTS；也接受 'order.write@N' 一次性语法。
 */
function set(key, n) {
  const k = String(key);
  const count = Number(n);
  if (!Number.isFinite(count) || count <= 0) counters.delete(k);
  else counters.set(k, Math.floor(count));
  return snapshot();
}

function clear() {
  counters.clear();
  return snapshot();
}

/** 命中判定：剩余次数 > 0 时递减并抛错 */
function check(key) {
  const n = counters.get(key);
  if (!n || n <= 0) return;
  counters.set(key, n - 1);
  const hook = hooks.get(key);
  if (typeof hook === 'function') {
    try { hook(); } catch (e) { /* 钩子异常不得吞掉故障语义 */ }
  }
  throw new FaultInjected(key);
}

function remaining(key) {
  return counters.get(key) || 0;
}

/** 测试用：在某故障点命中时执行副作用（例如模拟半截文件） */
function on(key, fn) {
  hooks.set(key, fn);
}

function snapshot() {
  const out = {};
  for (const [k, v] of counters) out[k] = v;
  return out;
}

function active() {
  return counters.size > 0;
}

module.exports = { FAULTS, FaultInjected, set, clear, check, remaining, on, snapshot, active };
