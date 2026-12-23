'use strict';
/**
 * 执行指令接口：根进程对外承接执行类指令，真实派生子进程执行并把结果封装回传。
 *
 *   POST /api/exec/run       提交一道指令 {op, args}；根进程 spawn 执行子进程运行该指令，等其退出后回传
 *                            {runId, op, pid, exitCode, ok, result, frames, startedAt, finishedAt}
 *   GET  /api/exec/runs      最近执行记录（经营者看全部，其余角色只看自己发起的）
 *   GET  /api/exec/runs/:id  单次执行明细（含子进程 stdout 全部帧与退出码，可逐行核对）
 *
 * 权限：只有持有 settlement.reconcile（经营者）的账号可发起指令；执行记录按发起人过滤。
 * 子进程输出一律原样保留在 frames 里（不是加工后的摘要），调用方据此复核执行确实发生。
 */
const core = require('../../auth/rbac-core');
const { ExecError } = require('./executor');

function handleExecRoutes(ctx) {
  const { req, res, method, actor, url, executor, send, readJSON } = ctx;

  if (!url.pathname.startsWith('/api/exec')) return false;

  if (url.pathname === '/api/exec/run' && method === 'POST') {
    return (async () => {
      const perm = core.checkPermission(actor, 'settlement.reconcile');
      if (!perm.allowed) {
        send(res, 403, { ok: false, code: 'FORBIDDEN', error: core.deniedReasonText(perm.reason), reason: perm.reason });
        return true;
      }
      let body;
      try { body = await readJSON(req); } catch (e) {
        send(res, 400, { ok: false, code: e.code || 'BAD_JSON', error: e.message });
        return true;
      }
      try {
        const run = await executor.run(actor, { op: body.op, args: body.args });
        send(res, run.ok ? 200 : 502, {
          ok: run.ok,
          runId: run.runId,
          op: run.op,
          pid: run.pid,
          exitCode: run.exitCode,
          signal: run.signal,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          result: run.result,
          error: run.error,
          frames: run.frames,
          record: `/api/exec/runs/${run.runId}`,
        });
      } catch (e) {
        if (e instanceof ExecError) {
          send(res, 400, { ok: false, code: e.code, error: e.message });
          return true;
        }
        throw e;
      }
      return true;
    })();
  }

  if (url.pathname === '/api/exec/runs' && method === 'GET') {
    const all = core.checkPermission(actor, 'settlement.viewAll').allowed;
    const rows = executor.list((r) => all || (r.requestedBy && r.requestedBy.userId === actor.userId))
      .slice(0, 50)
      .map((r) => ({
        runId: r.runId, op: r.op, ok: r.ok, exitCode: r.exitCode, pid: r.pid,
        startedAt: r.startedAt, finishedAt: r.finishedAt, requestedBy: r.requestedBy,
      }));
    send(res, 200, { ok: true, rows, scope: all ? 'ALL' : 'OWN', ops: ['ping', 'sum', 'reconcile', 'checksum', 'sleep', 'fail'] });
    return true;
  }

  const m = url.pathname.match(/^\/api\/exec\/runs\/([A-Za-z0-9-]+)$/);
  if (m && method === 'GET') {
    const run = executor.get(m[1]);
    if (!run) { send(res, 404, { ok: false, error: '执行记录不存在' }); return true; }
    const all = core.checkPermission(actor, 'settlement.viewAll').allowed;
    if (!all && !(run.requestedBy && run.requestedBy.userId === actor.userId)) {
      send(res, 403, { ok: false, code: 'FORBIDDEN', error: '只能查看自己发起的执行记录' });
      return true;
    }
    send(res, 200, { ok: true, run });
    return true;
  }

  send(res, 404, { ok: false, error: '接口不存在' });
  return true;
}

module.exports = { handleExecRoutes };
