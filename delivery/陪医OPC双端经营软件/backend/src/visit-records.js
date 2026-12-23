'use strict';
/**
 * 陪诊过程记录服务：录入、查询、完成度回传、孤儿扫描。
 *
 * 全部写入口只在这里，动作链路（订单状态流转自动留痕）与 HTTP 录入接口共用同一套校验：
 *   归属 → 订单存在 → 角色 → 订单状态 → 必填留痕 → 节点唯一（重录保留上一版）
 * 任一步不通过即抛 DomainError，不写库、不发事件。
 */
const crypto = require('crypto');
const contract = require('../../contract/status-contract');
const VR = require('../../contract/visit-record');
const D = require('./domains');

function newRecordId(now = new Date()) {
  const t = new Date(now.getTime() + 8 * 3600_000);
  const ymd = `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCDate()).padStart(2, '0')}`;
  return `VR-${ymd}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

/** 记录对外视图：只暴露业务可理解字段，保留节点元信息与版本历史条数 */
function view(rec) {
  if (!rec) return null;
  return {
    recordId: rec.id,
    orderId: rec.orderId,
    orderNo: rec.orderNo,
    nodeType: rec.nodeType,
    nodeLabel: VR.label(rec.nodeType),
    version: rec.version,
    occurredAt: rec.occurredAt,
    content: rec.content,
    photos: rec.photos.slice(),
    location: rec.location ? { latitude: rec.location.latitude, longitude: rec.location.longitude } : null,
    operatorRole: rec.operatorRole,
    operatorName: rec.operatorName,
    operatorLabel: contract.ROLE_LABEL[rec.operatorRole] || rec.operatorRole,
    source: rec.source,
    redoCount: rec.versions ? rec.versions.length : 0,
  };
}

function viewList(records) {
  return (records || []).map(view);
}

/**
 * 录入一条过程记录。
 * @param {object} ctx {repos, bus}
 * @param {object} actor 身份（role/userId/escortId）
 * @param {object} body {actionId, orderId, nodeType, payload:{content, photos, location}, occurredAt?}
 * @param {{source?:string, nodeType?:string, content?:string}} [auto] 订单动作自动留痕：source='order-transition'
 */
function recordVisit(ctx, actor, body, auto) {
  const { repos, bus } = ctx;
  const actionId = auto ? String(auto.actionId) : String((body && body.actionId) || '').trim();
  if (actionId) {
    const cached = repos.actions.get(actionId);
    if (cached && cached.visitRecord) return { ...cached.visitRecord, replay: true };
  }

  const orderId = String((auto ? auto.orderId : body && body.orderId) || '').trim();
  if (!orderId) throw new D.DomainError('MISSING_FIELD', '缺少必填项：订单编号');
  const nodeType = String((auto ? auto.nodeType : body && body.nodeType) || '').toUpperCase();
  if (!VR.isNode(nodeType)) {
    throw new D.DomainError('BAD_REQUEST', '过程节点不存在，请刷新页面', { reason: 'unknown_node' });
  }

  const order = repos.orders.get(orderId);
  if (!order) throw new D.DomainError('NOT_FOUND', '订单不存在，过程记录必须归属到有效订单', { reason: 'no_resource' });

  const role = String(actor && actor.role || '');
  const spec = VR.RECORD_ACTIONS[nodeType];

  if (!auto) {
    // 1) 角色上限与权限点（与订单动作共用权限矩阵）
    if (spec.roles.indexOf(role) === -1) {
      throw new D.DomainError('FORBIDDEN', '当前角色无此操作权限', { reason: 'role_not_granted' });
    }
    const perm = require('../../auth/rbac-core').checkPermission(actor, 'visit.write');
    if (!perm.allowed) {
      throw new D.DomainError('FORBIDDEN', require('../../auth/rbac-core').deniedReasonText(perm.reason), { reason: perm.reason });
    }
    // 2) 归属：陪诊员只能给自己派到的单留痕
    if (role === 'escort' && (!order.escortId || order.escortId !== actor.userId)) {
      throw new D.DomainError('FORBIDDEN', '该订单未派给你，无法执行', { reason: 'not_assignee' });
    }
    // 3) 订单状态：已开始陪诊（到院签到可提前到已接单）
    if (spec.fromStatus.indexOf(order.status) === -1) {
      const hint = spec.fromStatus.map(contract.label).join('或');
      throw new D.DomainError('STATE_CONFLICT', `订单当前为「${contract.label(order.status)}」，只有「${hint}」可记录「${VR.label(nodeType)}」`, { reason: order.status === 'ASSIGNED' || order.status === 'CREATED' ? 'order_not_started' : 'invalid_status' });
    }
  }

  // 自动留痕：载荷来自订单动作回执（auto.payload），手工录入来自请求体（body.payload）
  const payload = (auto ? (auto.payload || {}) : ((body && body.payload) || {}));
  const content = auto && auto.content !== undefined && auto.content !== null
    ? String(auto.content)
    : String(payload.content === undefined || payload.content === null ? '' : payload.content).trim();
  const photos = Array.isArray(payload.photos) ? payload.photos.slice(0, VR.PHOTOS_MAX).map(String) : [];
  const loc = payload.location && Number.isFinite(Number(payload.location.latitude))
    ? { latitude: Number(payload.location.latitude), longitude: Number(payload.location.longitude) }
    : null;

  if (!auto) {
    for (const f of spec.requires || []) {
      const v = f === 'content' ? content : f === 'photos' ? photos : f === 'location' ? loc : payload[f];
      const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
      if (empty) throw new D.DomainError('MISSING_FIELD', `缺少必填项：${VR.fieldLabel(f)}`);
    }
  }
  if (content.length > VR.CONTENT_MAX) {
    throw new D.DomainError('BAD_REQUEST', `留痕内容不得超过 ${VR.CONTENT_MAX} 字`);
  }

  // 节点时间：服务端签发，不接受客户端改写（自动留痕同样取服务端时间）
  const occurredAt = new Date().toISOString();
  if (occurredAt < order.createdAt) {
    throw new D.DomainError('BAD_REQUEST', '节点时间早于订单创建时间');
  }

  const prev = repos.records.latest(orderId, nodeType);
  // 并发重录同一节点（双击、断网重发未带 actionId）：库内已有同一内容则直接回放，
  // 不重写、不递增版本、不重复发事件——过程记录与订单一样只认「先落库的那一版」。
  const same = repos.records.latest(orderId, nodeType);
  if (same && same.content === (content || same.content) && (photos.length === 0 || JSON.stringify(same.photos) === JSON.stringify(photos))) {
    const progress0 = VR.progressOf(repos.records.listByOrder(order.id), order.status);
    return {
      record: view(same),
      replaced: false,
      previousVersion: null,
      progress: progress0,
      replay: true,
      notice: {
        tone: 'success',
        text: `「${VR.label(nodeType)}」同一内容已留痕，本次未重复写入，过程完成度 ${progress0.percent}%`,
        ticket: `DB#${order.orderNo}/record-${same.version}`,
        persistedAt: same.occurredAt,
      },
    };
  }
  const version = prev ? prev.version + 1 : 1;
  const rec = {
    id: newRecordId(),
    orderId: order.id,
    orderNo: order.orderNo,
    customerId: order.customerId || null,
    escortId: order.escortId || null,
    nodeType,
    content: content || (prev ? prev.content : ''),
    photos: photos.length ? photos : (prev ? prev.photos.slice() : []),
    location: loc || (prev ? prev.location : null),
    occurredAt,
    operatorRole: auto ? 'system' : role,
    operatorName: auto ? '订单流转自动留痕' : (actor.displayName || actor.userId || role),
    operatorUid: auto ? 'system' : actor.userId,
    source: auto ? 'order-transition' : 'manual',
    version,
  };
  let saved;
  try {
    saved = repos.records.append(rec);
  } catch (e) {
    // 追加写失败：过程记录没落库，就不能宣告成功；调用方（订单动作）把它降级为「留痕待补」
    throw new D.DomainError('STORAGE_UNAVAILABLE', '过程记录保存失败，本次留痕未写入，请重试（不会产生重复记录）', {
      reason: 'storage_unavailable',
      retryable: true,
      cause: String((e && e.message) || e).slice(0, 200),
    });
  }

  const records = repos.records.listByOrder(order.id);
  const progress = VR.progressOf(records, order.status);

  const result = {
    record: view(saved),
    replaced: !!prev,
    previousVersion: prev ? { version: prev.version, content: prev.content, occurredAt: prev.occurredAt } : null,
    progress,
    notice: {
      tone: 'success',
      text: prev
        ? `「${VR.label(nodeType)}」已重录（第 ${version} 版），过程完成度 ${progress.percent}%`
        : `「${VR.label(nodeType)}」已留痕并落库，过程完成度 ${progress.percent}%`,
      ticket: `DB#${order.orderNo}/record-${version}`,
      persistedAt: occurredAt,
    },
  };

  const pub = require('./actions').publish(ctx, 'visit_recorded', {
    orderId: order.id,
    recordId: saved.id,
    nodeType,
    timestamp: occurredAt,
    newStatus: order.status,
    by: auto ? 'system' : role,
    audience: D.audienceOf(order),
    ownerUid: order.customerId || null,
    escortUid: order.escortId || null,
    recordStatus: progress.state,
    progress: { percent: progress.percent, requiredDone: progress.requiredDone, requiredTotal: progress.requiredTotal, missing: progress.missing },
    summary: `「${VR.label(nodeType)}」已留痕：${(content || '').slice(0, 40) || '（无文字）'}`,
  });
  result.notice.eventSeq = pub.seq === undefined ? null : pub.seq;
  result.notice.eventId = pub.eventId;
  result.notice.notify = pub.deferred ? 'deferred' : 'delivered';

  if (actionId) repos.actions.set(actionId, { visitRecord: { ...result, progress } });
  repos.audit.write({
    actionId: actionId || saved.id,
    action: `visit.${nodeType.toLowerCase()}`,
    orderId: order.id,
    status: order.status,
    version,
    actor: auto ? { role: 'system', userId: 'system' } : actor,
    seq: pub.eventId,
  });
  return { ...result, replay: false };
}

/** 订单动作成功后的自动留痕（不抛出：留痕失败不得回滚已落库的订单状态） */
function autoRecord(ctx, actor, actionCode, order, payload, persistedAt) {
  const rule = VR.AUTO_RECORDS[actionCode];
  if (!rule) return null;
  if (actionCode === 'cancel' && !order.timeline) return null;
  const content = rule.content || (payload && payload.summary)
    || (actionCode === 'cancel' ? `订单取消（原因：${(payload && payload.cancelReason) || '未填写'}）` : '');
  try {
    return recordVisit(ctx, actor, null, {
      actionId: `auto-${actionCode}-${order.id}-v${order.version}`,
      orderId: order.id,
      nodeType: rule.node,
      content,
      // 到院签到必须把定位一并留痕（位置是核验「人确实到场」的关键凭据）
      payload: { location: (payload && payload.location) || null },
    });
  } catch (e) {
    // 留痕异常只记录，不影响订单主流程
    try {
      ctx.repos.audit.write({ actionId: `auto-${actionCode}`, action: 'visit.auto.failed', orderId: order.id, status: order.status, version: order.version, actor, seq: null, error: e.message });
    } catch (e2) { /* 审计不可写时忽略 */ }
    return null;
  }
}

/**
 * 订单过程视图：进度 + 时间线（含未留痕节点与应补节点）。
 */
function orderRecords(repos, order) {
  const records = repos.records.listByOrder(order.id);
  const t = VR.timelineOf(records, order.status);
  return {
    orderId: order.id,
    orderNo: order.orderNo,
    orderStatus: order.status,
    orderStatusLabel: contract.label(order.status),
    progress: t.progress,
    timeline: t.timeline,
    records: viewList(records),
  };
}

/**
 * 全局过程台账：按订单聚合 + 孤儿扫描 + 未完成单据。
 * @param {object} repos
 * @param {{status?:string, escortId?:string, from?:string, to?:string}} [filter]
 * @param {(order:object)=>boolean} [canSee]
 */
function ledger(repos, filter, canSee) {
  const f = filter || {};
  const orders = new Map(repos.orders.list().map((o) => [o.id, o]));
  const grouped = repos.records.groupByOrder();
  const rows = [];
  for (const [orderId, recs] of grouped) {
    const order = orders.get(orderId);
    if (!order) continue; // 孤儿单独统计
    if (f.status && order.status !== f.status) continue;
    if (f.escortId && order.escortId !== f.escortId) continue;
    if (canSee && !canSee(order)) continue;
    const t = VR.timelineOf(recs, order.status);
    rows.push({
      orderId,
      orderNo: order.orderNo,
      orderStatus: order.status,
      orderStatusLabel: contract.label(order.status),
      customerName: order.customerName,
      escortId: order.escortId,
      escortName: order.escortName,
      appointmentAt: order.appointmentAt,
      progress: t.progress,
      lastRecordedAt: recs.length ? recs[recs.length - 1].occurredAt : null,
    });
  }
  rows.sort((a, b) => String(b.lastRecordedAt || '').localeCompare(String(a.lastRecordedAt || '')));
  const orphans = repos.records.scanOrphans((id) => orders.has(id)).map(view);
  const unattached = repos.records.scanUnattached((id) => orders.has(id)).map(view);
  const incomplete = repos.records.scanIncomplete((id) => (orders.get(id) ? orders.get(id).status : null), VR.REQUIRED_NODES)
    .filter((x) => !canSee || (orders.get(x.orderId) && canSee(orders.get(x.orderId))))
    .map((x) => ({ ...x, orderNo: orders.get(x.orderId) ? orders.get(x.orderId).orderNo : null, missingLabels: x.missing.map((n) => VR.label(n)) }));
  return {
    rows,
    orphans,
    unattached,
    incomplete,
    totals: {
      ordersWithRecords: rows.length,
      records: repos.records.stats().records,
      orphanRecords: orphans.length,
      unattachedRecords: unattached.length,
      done: rows.filter((r) => r.progress.state === 'DONE').length,
      inProgress: rows.filter((r) => r.progress.state === 'IN_PROGRESS').length,
      ready: rows.filter((r) => r.progress.state === 'READY').length,
    },
  };
}

/** 经营总览用：过程完成状态汇总（按订单聚合回传） */
function summary(repos, canSee) {
  const orders = repos.orders.list().filter((o) => !canSee || canSee(o));
  const grouped = repos.records.groupByOrder();
  const byStatus = { READY: 0, IN_PROGRESS: 0, DONE: 0 };
  const byNode = {};
  for (const n of VR.NODE_ORDER) byNode[n] = { label: VR.label(n), required: VR.VISIT_NODES[n].required, count: 0 };
  const items = [];
  for (const o of orders) {
    const recs = grouped.get(o.id) || [];
    const prog = VR.progressOf(recs, o.status);
    byStatus[prog.state] += 1;
    for (const r of recs) if (byNode[r.nodeType]) byNode[r.nodeType].count += 1;
    items.push({
      orderId: o.id,
      orderNo: o.orderNo,
      orderStatus: o.status,
      orderStatusLabel: contract.label(o.status),
      customerName: o.customerName,
      escortName: o.escortName,
      appointmentAt: o.appointmentAt,
      progressState: prog.state,
      progressLabel: prog.stateLabel,
      percent: prog.percent,
      requiredDone: prog.requiredDone,
      requiredTotal: prog.requiredTotal,
      missing: prog.missing.map((m) => m.label),
      lastRecordedAt: recs.length ? recs[recs.length - 1].occurredAt : null,
    });
  }
  const orphans = repos.records.scanOrphans((id) => repos.orders.get(id) !== null);
  const unattached = repos.records.scanUnattached((id) => repos.orders.get(id) !== null);
  return {
    totals: {
      orders: items.length,
      ordersWithRecords: items.filter((i) => i.percent > 0).length,
      records: repos.records.stats().records,
      orphanRecords: orphans.length,
      unattachedRecords: unattached.length,
      integrityOk: orphans.length === 0 && unattached.length === 0,
    },
    byStatus,
    byStatusLabel: { READY: VR.RECORD_STATUS_LABEL.READY, IN_PROGRESS: VR.RECORD_STATUS_LABEL.IN_PROGRESS, DONE: VR.RECORD_STATUS_LABEL.DONE },
    byNode,
    items,
  };
}

module.exports = { recordVisit, autoRecord, orderRecords, ledger, summary, view, viewList, newRecordId };
