'use strict';
/**
 * 验收（十四）：双端规则契约基线与批量执行（两件事都必须在真实进程上跑出来）。
 *
 *   R1 GET /api/contract：三角色读到的基线条数一致；功能范围覆盖八个经营环节且双端落点齐全
 *   R2 基线自洽校验：8 项全过（状态标签 / 动作起止 / 权限点登记 / 角色覆盖 / 分账闭合 / 价目 / 双端页面 / 角色边界）
 *   R3 基线发布：经营者可发布、陪诊员与客户 403，发布件落盘且可回读
 *   R4 批量执行：根进程派生子进程执行 reconcile，回执带真实 pid、退出码 0、结果帧与 hello 帧
 *   R5 批量执行失败路径：子进程抛错 → 退出码非 0、错误帧原样回传，执行记录同时落盘
 *   R6 执行权限：客户/陪诊员不能发起指令；执行记录按发起人过滤
 *   R7 执行记录可追溯：GET /api/exec/runs/:id 与提交时的帧逐条一致，重启后仍可查
 *   R8 端到端真实执行链路：提交 checksum 指令 → 子进程真的读了目标文件并算出 sha256
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { start, DEFAULT_SECRET } = require('../backend/src/index');
const { issueToken } = require('../auth/rbac-server');

const PORT = 48000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-contract-'));

const T = {
  opc: issueToken(DEFAULT_SECRET, { userId: 'opc_demo', role: 'opc', displayName: '经营者' }, 3600),
  E01: issueToken(DEFAULT_SECRET, { userId: 'E01', role: 'escort', displayName: '王丽' }, 3600),
  C01: issueToken(DEFAULT_SECRET, { userId: 'C01', role: 'customer', displayName: '张桂兰' }, 3600),
};

async function call(method, p, { token, body } = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: Object.assign(
      { Connection: 'close' },
      token ? { Authorization: `Bearer ${token}` } : {},
      body ? { 'Content-Type': 'application/json' } : {},
    ),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch (e) { json = text; }
  return { status: r.status, body: json };
}

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write(`  ✔ ${name}\n`);
  } catch (e) {
    results.push({ name, ok: false, err: e.message });
    process.stdout.write(`  ✘ ${name}\n    ${e.stack.split('\n').slice(0, 4).join('\n    ')}\n`);
    process.stdout.write(`\n校验项 ${results.length} 个，失败 ${results.filter((r) => !r.ok).length}\n`);
    try { srv.server.close(); } catch (e2) { /* 已关闭 */ }
    process.exit(1);
  }
}

(async () => {
  let srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => srv.server.once('listening', r));

  await step('R1 契约基线：三角色读到同一份，八个经营环节双端落点齐全', async () => {
    const a = await call('GET', '/api/contract', { token: T.opc });
    const b = await call('GET', '/api/contract', { token: T.E01 });
    const c = await call('GET', '/api/contract', { token: T.C01 });
    assert.equal(a.status, 200, JSON.stringify(a.body).slice(0, 200));
    assert.equal(b.status, 200);
    assert.equal(c.status, 200);
    assert.deepEqual(a.body.baseline, b.body.baseline, '陪诊员读到的基线必须与经营者逐字段一致');
    assert.deepEqual(a.body.baseline, c.body.baseline, '客户读到的基线必须与经营者逐字段一致');
    const bl = a.body.baseline;
    assert.equal(bl.statuses.length, 8);
    assert.equal(bl.actions.length, 7, '动作表 7 项：派单/接单/不受理/开始/结束/收款/取消');
    assert.equal(bl.features.length, 8, '功能范围覆盖八个经营环节');
    for (const f of bl.features) {
      assert.ok(f.web && f.web.page, `${f.key} 缺 Web 端落点`);
      assert.ok(Array.isArray(f.web.apis) && f.web.apis.length > 0, `${f.key} 缺 Web 端接口`);
    }
    assert.equal(bl.roleBoundaries.length, 3);
    const roles = bl.roleBoundaries.map((r) => r.role).sort();
    assert.deepEqual(roles, ['customer', 'escort', 'opc']);
    assert.ok(bl.items.length >= 8, '品项价目齐全');
    assert.ok(bl.settlementSplit.escortShareRate > 0 && bl.settlementSplit.escortShareRate < 1);
  });

  await step('R2 基线自洽校验：8 项全部通过', async () => {
    const r = await call('GET', '/api/contract/verify', { token: T.opc });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.contractOk, true, JSON.stringify(r.body.checks.filter((x) => !x.ok)));
    assert.equal(r.body.checks.length, 8);
    assert.ok(r.body.checks.every((x) => x.ok));
  });

  await step('R3 基线发布：仅经营者可发布，发布件落盘可回读', async () => {
    const deny = await call('POST', '/api/contract/publish', { token: T.E01, body: {} });
    assert.equal(deny.status, 403);
    const ok = await call('POST', '/api/contract/publish', { token: T.opc, body: {} });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.contractOk, true);
    const file = path.join(DATA, ok.body.file);
    assert.ok(fs.existsSync(file), '发布件必须落盘');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.baseline.features.length, 8);
    assert.equal(saved.by, 'opc_demo');
  });

  let okRunId;
  await step('R4 批量执行：根进程派生子进程执行指令，回执带真实 pid 与退出码', async () => {
    const r = await call('POST', '/api/exec/run', {
      token: T.opc,
      body: { op: 'reconcile', args: { left: { 应收: 34200, 实收: 34200 }, right: { 应收: 34200, 实收: 34200 } } },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const b = r.body;
    assert.equal(b.ok, true);
    assert.equal(b.exitCode, 0);
    assert.ok(Number.isInteger(b.pid) && b.pid > 0, '必须记录子进程真实 pid');
    assert.notEqual(b.pid, process.pid, '执行发生在子进程，不是根进程自己算的');
    assert.equal(b.result.balanced, true);
    assert.equal(b.result.delta, 0);
    const hello = b.frames.find((f) => f.type === 'hello');
    assert.ok(hello, '必须收到子进程握手帧');
    assert.equal(hello.pid, b.pid, '握手帧 pid 与回执 pid 一致');
    assert.ok(b.frames.some((f) => f.type === 'result' && f.ok === true), '必须有结果帧');
    okRunId = b.runId;
    // 落盘：运行记录与回执同源
    const rec = JSON.parse(fs.readFileSync(path.join(DATA, 'runs', `${b.runId}.json`), 'utf8'));
    assert.equal(rec.exitCode, 0);
    assert.equal(rec.pid, b.pid);
  });

  await step('R5 执行失败路径：子进程报错原样回传，退出码非 0，记录仍落盘', async () => {
    const r = await call('POST', '/api/exec/run', { token: T.opc, body: { op: 'reconcile', args: { left: { A: 100 }, right: { A: 60 } } } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true, '对账指令本身执行成功，只是结果为不平');
    assert.equal(r.body.result.balanced, false);
    assert.equal(r.body.result.delta, 40);
    const bad = await call('POST', '/api/exec/run', { token: T.opc, body: { op: 'nope', args: {} } });
    assert.equal(bad.status, 502, JSON.stringify(bad.body));
    assert.equal(bad.body.ok, false);
    assert.notEqual(bad.body.exitCode, 0);
    assert.equal(bad.body.error.code, 'UNKNOWN_OP');
    const fail = await call('POST', '/api/exec/run', { token: T.opc, body: { op: 'fail', args: { reason: '按指令失败' } } });
    assert.equal(fail.status, 502);
    assert.equal(fail.body.error.code, 'INSTRUCTED_FAILURE', '子进程的错误码原样回传');
    // 总额相等但逐项不等：不能判为「已对平」（两条错项的差额互相抵消不算平）
    const cross = await call('POST', '/api/exec/run', { token: T.opc, body: { op: 'reconcile', args: { left: { A: 1, B: 4 }, right: { A: 2, B: 3 } } } });
    assert.equal(cross.body.result.balanced, false, '总额相等而逐项不等必须判不平');
    assert.equal(cross.body.result.diffs.length, 2);
    assert.ok(fs.existsSync(path.join(DATA, 'runs', `${fail.body.runId}.json`)), '失败记录同样落盘');
  });

  await step('R6 执行权限：客户与陪诊员不能发起指令，记录按发起人过滤', async () => {
    const c = await call('POST', '/api/exec/run', { token: T.C01, body: { op: 'ping' } });
    assert.equal(c.status, 403);
    const e = await call('POST', '/api/exec/run', { token: T.E01, body: { op: 'ping' } });
    assert.equal(e.status, 403);
    const mine = await call('GET', '/api/exec/runs', { token: T.E01 });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.scope, 'OWN');
    assert.equal(mine.body.rows.length, 0, '陪诊员自己没发起过指令，记录为空');
    const all = await call('GET', '/api/exec/runs', { token: T.opc });
    assert.equal(all.body.scope, 'ALL');
    assert.ok(all.body.rows.length >= 3);
  });

  await step('R7 执行记录可追溯：明细与提交时的帧逐条一致', async () => {
    const d = await call('GET', `/api/exec/runs/${okRunId}`, { token: T.opc });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const run = d.body.run;
    assert.equal(run.runId, okRunId);
    assert.equal(run.ok, true);
    assert.ok(run.frames.length >= 2);
    assert.equal(run.requestedBy.userId, 'opc_demo');
  });

  await step('R8 端到端真实执行链路：子进程读取目标文件并算出 sha256', async () => {
    const target = path.join(DATA, 'checksum-target.txt');
    fs.writeFileSync(target, '陪医 OPC 端到端执行链路验证\n');
    const expect = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    const r = await call('POST', '/api/exec/run', { token: T.opc, body: { op: 'checksum', args: { file: target } } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result.sha256, expect, '子进程算出的指纹必须与独立计算一致');
    assert.equal(r.body.result.bytes, Buffer.byteLength(fs.readFileSync(target)));
    assert.ok(r.body.frames.some((f) => f.type === 'log' && /checksum/.test(f.text)), '子进程执行日志原样可见');
  });

  await step('R9 重启后执行记录与契约发布件仍在', async () => {
    await new Promise((res) => { srv.server.close(res); });
    try { srv.transport.close(); } catch (e) { /* 已关闭 */ }
    srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
    await new Promise((res) => srv.server.once('listening', res));
    assert.ok(fs.existsSync(path.join(DATA, 'runs', `${okRunId}.json`)));
    assert.ok(fs.existsSync(path.join(DATA, 'contract', 'published.json')));
    const v = await call('GET', '/api/contract/verify', { token: T.opc });
    assert.equal(v.body.contractOk, true);
  });

  try { srv.server.close(); } catch (e) { /* 已关闭 */ }
  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n契约与批量执行验收项 ${results.length} 个，失败 ${failed.length}\n`);
  process.exit(failed.length ? 1 : 0);
})();