#!/usr/bin/env node
'use strict';
/**
 * 整体构建（本工程无打包步骤，构建 = 全量语法与装配检查）。
 *
 * 为什么这样定：软件零外部依赖（Node 内置模块 + 原生小程序框架），没有编译产物需要生成；
 * 「构建通过」在这里的含义是——每个源码文件都能被解析、每个模块都能被装载、每个页面都在服务端登记、
 * 每个接口源码模块都能从根入口串起来。任何一项失败即构建失败，不生成交付包。
 *
 * 检查项：
 *   B1 全部 .js 文件语法可解析（含小程序页面、工具脚本、浏览器端脚本）
 *   B2 后端全部模块可 require（循环依赖、拼错路径会在这里暴露）
 *   B3 根入口可 start()，/api/health 返回 ok（真实监听随机端口并请求）
 *   B4 管理后台页面清单与实际文件一一对应（缺文件即失败）
 *   B5 小程序页面清单与实际文件一一对应（app.json 登记的页面必须有 .js/.wxml/.json）
 *   B6 规则契约基线自洽（/api/contract/verify 的 8 项）
 * 退出码：0 通过，非 0 失败并打印原因。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const results = [];
function check(id, label, fn) {
  try {
    const detail = fn();
    results.push({ id, label, ok: true, detail: String(detail || '') });
    process.stdout.write(`  ✔ ${id} ${label}${detail ? ' — ' + detail : ''}\n`);
  } catch (e) {
    results.push({ id, label, ok: false, detail: e.message });
    process.stdout.write(`  ✘ ${id} ${label} — ${e.message}\n`);
  }
}

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      if (['node_modules', 'var', '.git'].includes(name)) continue;
      walk(full, out);
    } else if (name.endsWith('.js')) out.push(full);
  }
  return out;
}

(async () => {
  process.stdout.write('整体构建检查\n');

  const jsFiles = ['backend', 'web', 'miniprogram', 'tools', 'auth', 'contract', 'events']
    .filter((d) => fs.existsSync(path.join(ROOT, d)))
    .flatMap((d) => walk(path.join(ROOT, d)));

  check('B1', '全部 JS 文件语法可解析', () => {
    const bad = [];
    for (const f of jsFiles) {
      const src = fs.readFileSync(f, 'utf8');
      // 浏览器端脚本与小程序脚本含 return/top-level await 之外的语法，统一按脚本解析
      try { new vm.Script(src, { filename: f }); } catch (e) { bad.push(`${path.relative(ROOT, f)}: ${e.message}`); }
    }
    if (bad.length) throw new Error(bad.slice(0, 5).join(' | '));
    return `${jsFiles.length} 个文件`;
  });

  check('B2', '后端模块全部可装载', () => {
    // 只装载后端模块（backend/），执行子进程脚本与工具脚本各有自己的入口，不在此列
    const files = walk(path.join(ROOT, 'backend')).filter((f) => !f.includes('exec-worker'));
    for (const f of files) require(f);
    require(path.join(ROOT, 'auth', 'entry.js'));
    return `${files.length + 1} 个模块`;
  });

  let srv = null;
  await new Promise((resolve) => {
    try {
      const { start, DEFAULT_SECRET } = require(path.join(ROOT, 'backend', 'src', 'index.js'));
      const data = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-build-'));
      srv = start({ port: 39000 + Math.floor(Math.random() * 900), data, host: '127.0.0.1', secret: DEFAULT_SECRET });
      srv.server.once('listening', () => {
        check('B3', '根入口可启动', () => {
          const addr = srv.server.address();
          if (!addr) throw new Error('服务未监听');
          return `http://127.0.0.1:${addr.port}`;
        });
        resolve();
      });
      srv.server.once('error', (e) => {
        check('B3', '根入口可启动', () => { throw e; });
        resolve();
      });
      return;
    } catch (e) {
      check('B3', '根入口可启动且 /api/health 正常', () => { throw e; });
    }
    resolve();
  });

  if (srv) {
    const base = `http://127.0.0.1:${srv.server.address().port}`;
    try {
      const r = await fetch(`${base}/api/health`);
      const j = await r.json();
      if (!j.ok) throw new Error('health 未返回 ok');
      process.stdout.write(`  ✔ B3b /api/health → ${JSON.stringify(j.recovery || {}).slice(0, 80) || 'ok'}\n`);
    } catch (e) {
      process.stdout.write(`  ✘ B3b /api/health 不可用 — ${e.message}\n`);
      results.push({ id: 'B3b', ok: false });
    }
  }

  check('B4', '管理后台页面清单与实际文件对应', () => {
    const idx = fs.readFileSync(path.join(ROOT, 'backend', 'src', 'index.js'), 'utf8');
    const block = idx.slice(idx.indexOf('const PAGES = {'), idx.indexOf('};', idx.indexOf('const PAGES = {')));
    const files = [...block.matchAll(/'([^']+\.(?:html|js|css|png|svg))'/g)].map((m) => m[1]).filter((f) => !f.startsWith('/'));
    const uniq = [...new Set(files)];
    const missing = uniq.filter((f) => !fs.existsSync(path.join(ROOT, 'web', f)));
    if (missing.length) throw new Error(`缺文件：${missing.join(',')}`);
    return `${uniq.length} 个静态资源`;
  });

  check('B5', '小程序页面清单与实际文件对应', () => {
    const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'miniprogram', 'app.json'), 'utf8'));
    const bad = [];
    for (const page of app.pages) {
      for (const ext of ['.js', '.wxml', '.json']) {
        const f = path.join(ROOT, 'miniprogram', page + ext);
        if (!fs.existsSync(f)) bad.push(page + ext);
      }
    }
    if (bad.length) throw new Error(`缺文件：${bad.join(',')}`);
    return `${app.pages.length} 个页面`;
  });

  check('B6', '规则契约基线自洽（8 项）', () => {
    const R = require(path.join(ROOT, 'backend', 'src', 'rules-baseline.js'));
    const v = R.verify();
    if (!v.ok) throw new Error(v.checks.filter((c) => !c.ok).map((c) => c.id).join(','));
    return `${v.checks.length} 项通过`;
  });

  if (srv) {
    try { srv.transport.close(); } catch (e) { /* 已关闭 */ }
    try { srv.publisher.close(); } catch (e) { /* 已关闭 */ }
    try { srv.bus.close(); } catch (e) { /* 已关闭 */ }
    for (const k of ['actions', 'audit', 'actionLog']) {
      try { srv.repos[k] && srv.repos[k].close(); } catch (e) { /* 已关闭 */ }
    }
    try { srv.server.close(); } catch (e) { /* 已关闭 */ }
  }
  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n构建检查 ${results.length} 项，失败 ${failed.length}\n`);
  if (failed.length) {
    process.stdout.write('构建未通过\n');
    process.exit(1);
  }
  process.stdout.write('整体构建通过\n');
  // 构建检查起过的后台定时器（补投、心跳）一并停掉，命令才能干净退出
  setTimeout(() => process.exit(0), 50).unref();
  process.exit(0);
})();