'use strict';
/**
 * 启动：node src/index.js --port 8787 --data ./var
 *
 * 组装顺序（每一步都决定故障时能恢复到什么程度）：
 *   存储仓库（订单快照 + 动作日志 + 过程记录 + 收款流水）
 *     → 待补投事件箱 → 可靠发布器（入箱 + 补投）
 *     → 事件总线 → 传输层（SSE + WebSocket）
 *     → 启动自检（快照回退、日志比对、补投、归属核对）
 *     → HTTP 处理器（鉴权/动作/查询）→ 静态托管管理后台。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { openRepos } = require('./repos');
const { ActionLog } = require('./action-log');
const { Outbox } = require('./outbox');
const { ReliablePublisher } = require('./publisher');
const { EventBus } = require('../../events/event-bus');
const { EventTransport } = require('../../events/transport');
const { makeHandler, makeResolveActor } = require('./server');
const { recoverOnBoot } = require('./recovery');
const { createExecutor } = require('./executor');

const DEFAULT_SECRET = process.env.RBAC_SECRET || 'opc-peiyi-dev-secret-change-me';

function parseArgs(argv) {
  const out = { port: 8787, data: path.join(__dirname, '..', 'var'), host: '0.0.0.0', secret: DEFAULT_SECRET };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--data') out.data = path.resolve(argv[++i]);
    else if (a === '--host') out.host = argv[++i];
    else if (a === '--secret') out.secret = argv[++i];
  }
  return out;
}

function start(opts = parseArgs(process.argv)) {
  const repos = openRepos(opts.data);
  repos.actionLog = new ActionLog(path.join(opts.data, 'actions.log.jsonl'));
  const outbox = new Outbox(path.join(opts.data, 'outbox.jsonl'));
  const bus = new EventBus();
  const publisher = new ReliablePublisher(bus, outbox);
  const transport = new EventTransport(bus);
  const staticDir = path.join(__dirname, '..', '..', 'web');

  // 启动自检必须在接收请求之前完成：先把上次没做完的事做完，再把服务对外
  const health = recoverOnBoot({ repos, bus, publisher, dir: opts.data });
  health.listen = null;

  // 批量执行台：根进程派生真实子进程执行指令（tools/exec-worker.js），运行记录落在 data/runs/
  const executor = createExecutor({ dataDir: opts.data });
  executor.attachBus(bus);

  const ctx = { repos, bus, publisher, transport, outbox, health, executor };
  const healthView = () => ({
    ...health,
    uptime: process.uptime(),
    outbox: { ...publisher.stats().outbox, bootDrain: (health.outbox && health.outbox.bootDrain) || null },
    storage: repos.orders.stats(),
    // 启动自检结论里的动作日志比对结果不能被实时统计覆盖：两者分开字段返回
    actionLog: { ...repos.actionLog.stats(), ...(health.actionLog || {}) },
    table: repos.actions.stats(),
  });
  const handler = makeHandler({ repos, bus, transport, publisher, secret: opts.secret, staticDir, health: healthView, executor });
  const resolveActor = makeResolveActor(opts.secret);
  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' };

  // 管理后台与其事件脚本同机托管：/ 与 /stream.js 直接可取，避免跨域与额外部署
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    const PAGES = {
      '/': 'overview.html', '/index.html': 'overview.html', '/overview': 'overview.html',
      '/orders': 'admin.html', '/settlement': 'settlement.html',
      '/profiles': 'profiles.html', '/stats': 'stats.html', '/leads': 'leads.html',
      '/login': 'login.html', '/stream.js': 'stream.js', '/ui.js': 'ui.js', '/app.css': 'app.css',
      // 订单生命周期台账与账目审计页：与其余后台页同进程托管
      '/lifecycle': 'lifecycle.html', '/lifecycle.html': 'lifecycle.html',
      '/overview-layout.png': 'overview-layout.png',
      '/ledger': 'ledger.html', '/ledger.html': 'ledger.html',
    };
    if (req.method === 'GET' && PAGES[p]) {
      const file = path.join(staticDir, PAGES[p]);
      if (fs.existsSync(file)) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        res.end(fs.readFileSync(file));
        return;
      }
    }
    // 处理链异常不得让进程退出：动作已落库的请求返回 500 前先尝试把「已生效」写清楚
    Promise.resolve(handler(req, res)).catch((e) => {
      process.stderr.write(`[http] 未捕获异常 ${req.method} ${req.url}: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}\n`);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, code: 'INTERNAL', error: '服务处理异常，请刷新确认订单最新状态后再操作' }));
      } else {
        try { res.end(); } catch (e2) { /* 连接已断 */ }
      }
    });
  });

  server.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url, 'http://x');
      const actor = url.pathname === '/events' ? await resolveActor(req) : null;
      if (!actor) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nSec-WebSocket-Version: 13\r\n\r\n');
        socket.destroy();
        return;
      }
      socket.setNoDelay(true);
      transport.attachWS(req, socket, head, actor);
    } catch (e) {
      try { socket.destroy(); } catch (e2) { /* 已断开 */ }
    }
  });

  server.listen(opts.port, opts.host, () => {
    const addr = server.address();
    health.listen = `http://${opts.host}:${addr.port}`;
    process.stdout.write(`陪诊双端同步服务已启动 ${health.listen}  data=${opts.data}\n`);
    if (!health.ok) process.stdout.write(`启动自检有 ${health.warnings.length} 项需关注：${health.warnings.join('；')}\n`);
    // 启动自检报告的完整副本：运维排障时直接看文件，不必再查日志
    try {
      fs.writeFileSync(path.join(opts.data, 'boot-report.json'), JSON.stringify(healthView(), null, 2));
    } catch (e) {
      process.stderr.write(`[boot] 自检报告写入失败：${e.message}\n`);
    }
  });

  // 未捕获异常：记录后继续提供服务。一个请求的异常不应该让正在陪诊的订单全部失联。
  process.on('uncaughtException', (e) => {
    process.stderr.write(`[fatal-guard] uncaughtException: ${e && e.stack ? e.stack.split('\n').slice(0, 5).join(' | ') : e}\n`);
  });
  process.on('unhandledRejection', (e) => {
    process.stderr.write(`[fatal-guard] unhandledRejection: ${e && e.stack ? e.stack.split('\n').slice(0, 5).join(' | ') : e}\n`);
  });

  const shutdown = () => {
    transport.close();
    publisher.close();
    bus.close();
    repos.actions.close();
    repos.audit.close();
    try { repos.records.close(); } catch (e) { /* 已关闭 */ }
    try { repos.actionLog.close(); } catch (e) { /* 已关闭 */ }
    try { repos.ledger.close(); } catch (e) { /* 已关闭 */ }
    try { repos.profiles.close(); } catch (e) { /* 已关闭 */ }
    try { repos.leads.close(); } catch (e) { /* 已关闭 */ }
    try { repos.channels.close(); } catch (e) { /* 已关闭 */ }
    try { repos.promotions.close(); } catch (e) { /* 已关闭 */ }
    try { repos.anchors.close(); } catch (e) { /* 已关闭 */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { server, bus, transport, repos, publisher, outbox, executor, health: healthView(), healthView, ctx };
}

if (require.main === module) start();

module.exports = { start, DEFAULT_SECRET };