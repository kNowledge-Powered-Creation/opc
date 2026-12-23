'use strict';
/**
 * 批量执行台（根进程真实派生执行子进程）。
 *
 * 本软件除了「人点按钮」的交互入口外，还对外承接一类执行指令：经营者把一段可执行指令
 * （例如批量核对账目、生成当日对账清单、跑一轮健康检查、导出台账）交给系统，由**根进程本身**
 * 用 child_process.spawn 派生一个独立的执行子进程（node 运行 tools/exec-worker.js）跑这道指令，
 * 子进程把真实输出按行写回，根进程经协议封装（JSONL 帧 + 结果汇总）回传调用方。
 *
 * 协议（两端都是本仓库的源码，无外部服务）：
 *   根进程 → 子进程 stdin：一行 JSON 指令帧 {runId, op, args, emittedAt}
 *   子进程 → 根进程 stdout：一行一个 JSON 帧
 *      {type:"hello", pid, cwd}
 *      {type:"log", level, text}
 *      {type:"result", ok, data}
 *      {type:"error", code, message}
 *   子进程退出后根进程按退出码 + 结果帧生成 run 记录，落盘 runs/<runId>.json 并发布 executor_run 事件。
 *
 * 执行结果必须可追溯：runId、子进程 pid、退出码、stdout 原文行、开始/结束时间全部留痕。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 20000;
const MAX_ARGS_BYTES = 32 * 1024;

class ExecError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function newRunId() {
  const t = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `RUN-${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * @param {object} opts
 *   dataDir  运行目录（runs/ 落盘位置）
 *   worker   子进程入口脚本绝对路径（默认 tools/exec-worker.js）
 *   timeoutMs 单次执行上限
 */
function createExecutor(opts = {}) {
  const dataDir = opts.dataDir;
  const worker = opts.worker || path.join(__dirname, '..', '..', 'tools', 'exec-worker.js');
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const runs = new Map();
  let bus = null;

  fs.mkdirSync(path.join(dataDir, 'runs'), { recursive: true });

  function attachBus(b) { bus = b; }

  function save(run) {
    const file = path.join(dataDir, 'runs', `${run.runId}.json`);
    const body = JSON.stringify(run, null, 2);
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  }

  function get(runId) { return runs.get(runId) || null; }

  function list(pred) {
    const arr = [...runs.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    return pred ? arr.filter(pred) : arr;
  }

  /**
   * 执行一道指令：派生真实子进程，逐行收帧，退出后汇总。
   * @param {object} actor 发起人（角色 / 账号），只做留痕，不参与判定
   * @param {{op:string, args?:object}} cmd
   */
  function run(actor, cmd) {
    const op = String((cmd && cmd.op) || '').trim();
    if (!op) throw new ExecError('MISSING_OP', '指令缺少 op（要执行的子命令）');
    if (!/^[a-z][a-z0-9_.-]{1,40}$/.test(op)) throw new ExecError('BAD_OP', `指令 op 不合法：${op}`);
    const args = (cmd && cmd.args) || {};
    const argsText = JSON.stringify(args);
    if (Buffer.byteLength(argsText) > MAX_ARGS_BYTES) throw new ExecError('ARGS_TOO_LARGE', '指令参数过大');

    const runId = newRunId();
    const frame = { runId, op, args, emittedAt: new Date().toISOString() };
    const run = {
      runId,
      op,
      args,
      requestedBy: { role: actor && actor.role, userId: actor && actor.userId },
      startedAt: new Date().toISOString(),
      finishedAt: null,
      pid: null,
      exitCode: null,
      signal: null,
      ok: null,
      result: null,
      error: null,
      frames: [],
    };
    runs.set(runId, run);

    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(process.execPath, [worker], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: Object.assign({}, process.env, { OPC_EXEC_RUN: runId }),
        });
      } catch (e) {
        run.ok = false;
        run.error = { code: 'SPAWN_FAILED', message: String(e && e.message) };
        run.finishedAt = new Date().toISOString();
        finish(run);
        resolve(run);
        return;
      }
      run.pid = child.pid;

      let buf = '';
      let settled = false;
      const timer = setTimeout(() => {
        run.error = { code: 'TIMEOUT', message: `执行超时（上限 ${timeoutMs}ms），已终止子进程` };
        try { child.kill('SIGKILL'); } catch (e) { /* 已退出 */ }
      }, timeoutMs);

      function onLine(line) {
        if (!line.trim()) return;
        let f;
        try { f = JSON.parse(line); } catch (e) {
          run.frames.push({ type: 'raw', text: line });
          return;
        }
        run.frames.push(f);
        if (f.type === 'result') run.result = f.data === undefined ? null : f.data;
        if (f.type === 'error') run.error = { code: f.code || 'WORKER_ERROR', message: f.message || '' };
      }

      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let i = buf.indexOf('\n');
        while (i !== -1) {
          onLine(buf.slice(0, i));
          buf = buf.slice(i + 1);
          i = buf.indexOf('\n');
        }
      });
      let errBuf = '';
      child.stderr.on('data', (chunk) => { errBuf += chunk.toString('utf8'); });

      child.on('error', (e) => {
        run.error = run.error || { code: 'CHILD_ERROR', message: String(e && e.message) };
      });

      child.on('close', (code, signal) => {
        if (buf) onLine(buf);
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        run.exitCode = code;
        run.signal = signal;
        if (errBuf) run.stderr = errBuf.slice(0, 4000);
        run.ok = code === 0 && !run.error && run.frames.some((f) => f.type === 'result' && f.ok !== false);
        if (!run.ok && !run.error) {
          run.error = { code: 'NONZERO_EXIT', message: `子进程退出码 ${code}` };
        }
        run.finishedAt = new Date().toISOString();
        finish(run);
        resolve(run);
      });

      try {
        child.stdin.write(`${JSON.stringify(frame)}\n`);
        child.stdin.end();
      } catch (e) {
        run.error = run.error || { code: 'STDIN_CLOSED', message: String(e && e.message) };
      }
    });
  }

  function finish(run) {
    try { save(run); } catch (e) { run.persistError = String(e && e.message); }
    if (bus) {
      try {
        bus.emit('executor_run', {
          runId: run.runId,
          op: run.op,
          ok: !!run.ok,
          exitCode: run.exitCode,
          requestedBy: run.requestedBy,
          finishedAt: run.finishedAt,
        });
      } catch (e) { /* 事件通道异常不影响执行结果 */ }
    }
  }

  return { run, get, list, attachBus, workerPath: worker, timeoutMs };
}

module.exports = { createExecutor, ExecError, newRunId };
