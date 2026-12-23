#!/usr/bin/env node
'use strict';
/**
 * 全量验收：按顺序跑完全部验收脚本，逐套输出「通过/失败」与耗时，最后给总表。
 *
 * 用法：
 *   node tools/run-all.js            跑全部
 *   node tools/run-all.js --only 契约,生命周期   只跑名字里含关键字的套
 * 退出码：全过为 0；任一失败为 1（并打印失败套名与最后一条错误）。
 */
const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SUITES = [
  ['契约一致性', 'check-contract.js'],
  ['规则契约与批量执行', 'check-contract-exec.js'],
  ['鉴权闭环', 'smoke-auth.js'],
  ['后端全链路', 'smoke-backend.js'],
  ['事件通道与重启恢复', 'smoke-ws-restart.js'],
  ['费用计算与收款', 'smoke-pricing.js'],
  ['结算收费与账目对平', 'smoke-settlement.js'],
  ['结算页联调', 'check-settlement-ui.js'],
  ['陪诊过程留痕', 'smoke-records.js'],
  ['留痕面板联调', 'check-records-ui.js'],
  ['小程序留痕联调', 'check-miniprogram-records.js'],
  ['订单生命周期', 'check-lifecycle.js'],
  ['账目审计', 'smoke-audit.js'],
  ['账目审计页联调', 'check-ledger-ui.js'],
  ['业务全链路集成', 'check-integration.js'],
  ['后台五视图联调', 'check-views-ui.js'],
  ['小程序三态联调', 'check-miniprogram-app.js'],
  ['经营总览同值对拍', 'check-overview-consistency.js'],
  ['故障隔离与恢复', 'smoke-resilience.js'],
];

const onlyIdx = process.argv.indexOf('--only');
const only = onlyIdx > 0 ? String(process.argv[onlyIdx + 1] || '').split(',').filter(Boolean) : null;
const list = only ? SUITES.filter(([name]) => only.some((k) => name.includes(k))) : SUITES;

const rows = [];
for (const [name, file] of list) {
  const started = Date.now();
  process.stdout.write(`\n── ${name}（${file}）\n`);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', file)], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  const ms = Date.now() - started;
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  // 汇总行的判据：先看「失败 0」，再看退出码；行尾若混入运行日志则换用退出码说明
  const lines = out.trim().split('\n').filter(Boolean);
  const summary = lines.slice().reverse().find((l) => /失败 0|通过 \d+，失败 0|契约一致性：通过/.test(l));
  const tail = summary || (r.status === 0 ? '退出码 0' : (lines.slice(-1)[0] || '非 0 退出'));
  rows.push({ name, file, ok: r.status === 0, ms, tail });
  process.stdout.write(out.trim().slice(-2000) + '\n');
}

process.stdout.write('\n验收总表\n');
for (const r of rows) {
  process.stdout.write(`${r.ok ? '通过' : '失败'}  ${r.name.padEnd(14, '　')} ${String(r.ms).padStart(6)}ms  ${r.tail}\n`);
}
const failed = rows.filter((r) => !r.ok);
process.stdout.write(`\n共 ${rows.length} 套，通过 ${rows.length - failed.length}，失败 ${failed.length}\n`);
if (failed.length) {
  for (const f of failed) process.stdout.write(`失败套：${f.name}（${f.file}）→ ${f.tail}\n`);
  process.exit(1);
}
process.exit(0);