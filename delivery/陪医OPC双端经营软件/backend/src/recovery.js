'use strict';
/**
 * 启动自检与恢复。
 *
 * 进程可能在任何一条写盘语句之间被杀，因此启动时必须回答四个问题：
 *   1) 订单快照是否可用？不可用就从快照备份/旁路副本回退，并明确报告「从哪份恢复」；
 *   2) 动作日志里是否有快照没有的动作？有则说明上一次写入只完成了前半段，需人工核对；
 *   3) 有没有「已落库但没投出去」的事件？有则在事件总线就绪后补投一次；
 *   4) 过程记录/收款流水里有没有挂不上订单的行？有则计数暴露，不静默删除。
 *
 * 结果写入启动日志与 /api/health，业务侧可在「系统维护」页直接看到。
 */
const contract = require('../../contract/status-contract');
const { parseSnapshot } = require('./repos');

function inspectOrders(dir, fs, path) {
  const file = path.join(dir, 'orders.json');
  const out = { file, status: 'absent', orders: 0, source: null, notes: [] };
  if (!fs.existsSync(file)) {
    out.status = 'empty';
    out.notes.push('尚无订单快照，按新库启动');
    return out;
  }
  try {
    const data = parseSnapshot(fs.readFileSync(file, 'utf8'));
    out.status = 'ok';
    out.orders = data.orders.length;
    out.source = 'orders.json';
    return out;
  } catch (e) {
    out.status = 'corrupt';
    out.notes.push(`主快照不可解析：${String(e.message).slice(0, 120)}`);
    return out;
  }
}

/**
 * @param {{repos:object, bus:object, dir:string, publisher?:object}} ctx
 */
function recoverOnBoot(ctx) {
  const fs = require('fs');
  const path = require('path');
  const startedAt = new Date().toISOString();
  const report = {
    startedAt,
    orderSnapshot: inspectOrders(ctx.dir, fs, path),
    orderRepo: ctx.repos.orders.stats(),
    actionLog: null,
    outbox: null,
    records: null,
    ledger: null,
    actions: [],
    warnings: [],
    ok: true,
  };

  // 1) 动作日志 vs 订单快照
  if (ctx.repos.actionLog) {
    const diff = ctx.repos.actionLog.diffOrders(new Map(ctx.repos.orders.list().map((o) => [o.id, o])));
    report.actionLog = { ...ctx.repos.actionLog.stats(), consistent: diff.consistent, aheadOfSnapshot: diff.aheadOfSnapshot.length, missingInSnapshot: diff.missingInSnapshot.length };
    if (!diff.consistent) {
      report.ok = false;
      // 重启不改写数据：差异只暴露给人看，由经营者按单号核对后再决定补哪一边
      report.warnings.push(
        `动作日志与订单快照不一致：日志领先 ${diff.aheadOfSnapshot.length} 单、日志有而快照无 ${diff.missingInSnapshot.length} 单（多为上一次写盘中途中断，需按订单号核对；请把以下订单号抄下与最新状态比对）。订单号：${[...diff.aheadOfSnapshot.map((x) => x.orderId), ...diff.missingInSnapshot.map((x) => x.orderId)].slice(0, 10).join('、')}`,
      );
      report.actions.push({
        kind: 'action_log_diff',
        aheadOfSnapshot: diff.aheadOfSnapshot.slice(0, 20),
        missingInSnapshot: diff.missingInSnapshot.slice(0, 20),
      });
    }
  }

  // 2) 待补投事件：重启后补投一次（收件端按 eventId 去重，重复无害）
  if (ctx.publisher) {
    const drained = ctx.publisher.drain();
    report.outbox = { ...ctx.publisher.stats(), bootDrain: drained };
    if (drained.abandoned > 0) {
      report.ok = false;
      report.warnings.push(`${drained.abandoned} 条通知多次补投失败，已转人工核对（不影响订单与账目数据）。`);
    }
  }

  // 3) 过程记录归属
  const orderIds = new Set(ctx.repos.orders.list().map((o) => o.id));
  const orphanRecords = ctx.repos.records.scanOrphans((id) => orderIds.has(id));
  report.records = { ...ctx.repos.records.stats(), orphanRecords: orphanRecords.length };
  if (orphanRecords.length) {
    report.ok = false;
    report.warnings.push(`有 ${orphanRecords.length} 条过程记录找不到对应订单，已在「过程记录」页标出，请核对后处理。`);
  }

  // 4) 收款流水归属
  const receipts = ctx.repos.ledger.listReceipts();
  const orphanReceipts = receipts.filter((r) => r.orderId && !orderIds.has(r.orderId));
  report.ledger = { receipts: receipts.length, orphanReceipts: orphanReceipts.length };
  if (orphanReceipts.length) {
    report.ok = false;
    report.warnings.push(`有 ${orphanReceipts.length} 笔收款流水找不到对应订单，已在结算差异中列为「收款记录无对应订单」。`);
  }

  // 5) 订单状态取值自检（防止旧版本遗留的非法状态被继续流转）
  const badStates = ctx.repos.orders.list().filter((o) => !contract.isStatus(o.status));
  if (badStates.length) {
    report.ok = false;
    report.warnings.push(`${badStates.length} 单的状态取值不在约定范围内，需人工核对：${badStates.slice(0, 5).map((o) => o.orderNo).join('、')}`);
  }

  return report;
}

module.exports = { recoverOnBoot, inspectOrders };