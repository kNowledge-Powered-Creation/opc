'use strict';
/**
 * 执行子进程（由根进程 backend/src/executor.js 用 child_process.spawn 派生）。
 *
 * 输入：stdin 一行 JSON 指令帧 {runId, op, args, emittedAt}
 * 输出：stdout 一行一个 JSON 帧（hello / log / result / error），退出码 0 表示指令执行完成。
 *
 * 本进程不连数据库、不读业务仓库：指令里的数据要么由调用方随帧传入，要么由本进程用 args 指定的
 * 只读文件核对；它与根进程之间只有一行 JSON 的协议面，根进程再按 run 记录把结果封装回传调用方。
 */
process.stdin.setEncoding('utf8');

const OPS = {
  /** 回显：确认子进程真实运行并与根进程协议接通 */
  ping(args) {
    return { pong: true, echo: args && args.echo !== undefined ? args.echo : null, pid: process.pid, waitedMs: 0 };
  },

  /** 求和校验：对一组金额（分）做合计，同时回报条数与是否含负数（对账前的第一道数学检查） */
  sum(args) {
    const amounts = Array.isArray(args && args.amounts) ? args.amounts : null;
    if (!amounts) throw Object.assign(new Error('args.amounts 必须是数组'), { code: 'BAD_ARGS' });
    let total = 0;
    let negatives = 0;
    for (const v of amounts) {
      const n = Number(v);
      if (!Number.isFinite(n)) throw Object.assign(new Error(`非法金额：${v}`), { code: 'BAD_AMOUNT' });
      if (!Number.isInteger(n)) throw Object.assign(new Error(`金额须为整数分：${v}`), { code: 'BAD_AMOUNT' });
      if (n < 0) negatives += 1;
      total += n;
    }
    return { total, count: amounts.length, negatives, yuan: (total / 100).toFixed(2) };
  },

  /** 对账：两边总额逐项比对，返回差额与不一致项（账目对平的最小可执行原子） */
  reconcile(args) {
    const left = (args && args.left) || {};
    const right = (args && args.right) || {};
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    const diffs = [];
    let leftTotal = 0;
    let rightTotal = 0;
    for (const k of [...keys].sort()) {
      const a = Number(left[k] || 0);
      const b = Number(right[k] || 0);
      leftTotal += a;
      rightTotal += b;
      if (a !== b) diffs.push({ key: k, left: a, right: b, delta: a - b });
    }
    return {
      // 两侧总额相等且逐项相等才算平；逐项不等只记差异，不把两条错项的差额互相抵消当成平
      balanced: diffs.length === 0,
      leftTotal,
      rightTotal,
      delta: leftTotal - rightTotal,
      diffs,
    };
  },

  /** 文件指纹：对只读文件算 sha256 与字节数（用于核对导出件/审计件是否完整落盘） */
  checksum(args) {
    const fs = require('fs');
    const crypto = require('crypto');
    const file = String((args && args.file) || '');
    if (!file) throw Object.assign(new Error('args.file 必填'), { code: 'BAD_ARGS' });
    if (!fs.existsSync(file)) throw Object.assign(new Error(`文件不存在：${file}`), { code: 'NOT_FOUND' });
    const st = fs.statSync(file);
    const h = crypto.createHash('sha256');
    h.update(fs.readFileSync(file));
    return { file, bytes: st.size, sha256: h.digest('hex') };
  },

  /** 等待：验证根进程对子进程的持有时限与超时终止（演练用，最大 10 秒） */
  sleep(args) {
    const ms = Math.max(0, Math.min(10000, Number((args && args.ms) || 0)));
    const end = Date.now() + ms;
    while (Date.now() < end) { /* 同步等待，便于验证超时路径 */ }
    return { sleptMs: Date.now() - (end - ms) };
  },

  /** 必然失败：验证错误帧与退出码封装 */
  fail(args) {
    throw Object.assign(new Error(String((args && args.reason) || '按指令失败')), { code: 'INSTRUCTED_FAILURE' });
  },
};

function out(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function main(raw) {
  let frame;
  try {
    frame = JSON.parse(raw);
  } catch (e) {
    out({ type: 'error', code: 'BAD_FRAME', message: '指令帧不是合法 JSON' });
    process.exitCode = 2;
    return;
  }
  out({ type: 'hello', pid: process.pid, cwd: process.cwd(), runId: frame.runId || null });
  const op = String(frame.op || '');
  const fn = OPS[op];
  if (!fn) {
    out({ type: 'error', code: 'UNKNOWN_OP', message: `不支持的指令：${op}` });
    process.exitCode = 3;
    return;
  }
  try {
    out({ type: 'log', level: 'info', text: `开始执行 ${op}` });
    const data = fn(frame.args || {});
    out({ type: 'result', ok: true, data });
    out({ type: 'log', level: 'info', text: `执行完成 ${op}` });
    process.exitCode = 0;
  } catch (e) {
    out({ type: 'log', level: 'error', text: e && e.message });
    out({ type: 'error', code: (e && e.code) || 'WORKER_ERROR', message: String((e && e.message) || e) });
    process.exitCode = 1;
  }
}

let pending = '';
process.stdin.on('data', (chunk) => {
  pending += chunk;
  const i = pending.indexOf('\n');
  if (i === -1) return;
  const line = pending.slice(0, i);
  pending = '';
  main(line);
});
process.stdin.on('end', () => {
  if (pending.trim()) main(pending);
});
