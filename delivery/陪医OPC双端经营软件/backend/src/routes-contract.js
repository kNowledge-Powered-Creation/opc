'use strict';
/**
 * 双端规则契约接口（Web 管理后台 / 小程序 / 各经营环节模块共用同一份实现）。
 *
 *   GET  /api/contract          契约基线：功能范围（双端归属）、三类角色职责与可见范围、权限点与角色矩阵、
 *                               状态与动作矩阵、品项价目与分账费率。任何已登录角色可读（客户读到的也是同一份，
 *                               不含任何他人数据）。
 *   GET  /api/contract/verify   基线自洽校验：逐项结论 + 总体是否可发布；写操作（发布基线快照）只对经营者开放。
 *   POST /api/contract/publish  经营者把当前基线快照落盘（data/contract/published.json），供双端启动时核对版本。
 *
 * 本文件不含任何业务判定：契约内容来自 contract/status-contract.js、auth/rbac-core.js、
 * backend/src/domains.js 与 backend/src/share.js，这里只装配与校验。
 */
const fs = require('fs');
const path = require('path');
const R = require('./rules-baseline');
const core = require('../../auth/rbac-core');

function handleContractRoutes(ctx) {
  const { res, method, actor, pathname, repos, send } = ctx;

  if (pathname === '/api/contract' && method === 'GET') {
    send(res, 200, {
      ok: true,
      baseline: R.baseline(),
      viewer: { role: actor.role, userId: actor.userId, permissions: core.permissionsOf(actor.role) },
    });
    return true;
  }

  if (pathname === '/api/contract/verify' && method === 'GET') {
    const r = R.verify();
    send(res, 200, { ok: true, contractOk: r.ok, checks: r.checks, verifiedAt: new Date().toISOString() });
    return true;
  }

  if (pathname === '/api/contract/publish' && method === 'POST') {
    const perm = core.checkPermission(actor, 'role.manage');
    if (!perm.allowed) {
      send(res, 403, { ok: false, code: 'FORBIDDEN', error: core.deniedReasonText(perm.reason), reason: perm.reason });
      return true;
    }
    const r = R.verify();
    const dir = path.join(repos.orders.dir, 'contract');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'published.json');
    const body = { publishedAt: new Date().toISOString(), by: actor.userId, contractOk: r.ok, baseline: R.baseline(), checks: r.checks };
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(body, null, 2));
    fs.renameSync(`${file}.tmp`, file);
    repos.audit.write({ actionId: null, action: 'contract.publish', orderId: 'contract', actor });
    send(res, 200, { ok: true, contractOk: r.ok, file: path.relative(repos.orders.dir, file), publishedAt: body.publishedAt });
    return true;
  }

  return false;
}

module.exports = { handleContractRoutes };
