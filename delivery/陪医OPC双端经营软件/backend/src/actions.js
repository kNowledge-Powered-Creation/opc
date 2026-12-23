'use strict';
/**
 * 动作链路：接令 → 权限门禁 → 状态判定 → 幂等键 → 状态写入（原子落盘）→ 动作日志 → 发布事件 → 回执。
 *
 * 契约：
 *   - 权限门禁是写库前的唯一入口（auth/rbac-server.js 的 guardTransition），
 *     角色不在该动作白名单、权限点未授予、起始状态不符、归属不符，任一不通过即拒绝且不写库；
 *   - 业务失败一律 DomainError，不写库、不发事件；
 *   - **先落库、后通知**：订单快照 fsync + rename + 目录 fsync 全部返回后才发布事件，
 *     客户端收到的每个事件都对应已落库状态；
 *   - **失败不前进**：写盘任一步失败，内存回滚到上一份已确认快照、磁盘保持旧版本，
 *     返回可重试错误码（503），由客户端用同一 actionId 重试——重试是安全的，因为首次写入没有生效；
 *   - **动作日志与快照同源**：日志写失败不回滚订单（订单已是事实），只降级为「待核对」并计入恢复差异；
 *   - **通知失败不影响业务**：事件走「待补投箱 + 补投重试」，箱满/投递失败时回执里明确标出
 *     「已落库、通知待补」，而不是让用户以为没成功而重复下单；
 *   - actionId 为客户端生成的去重键，同号重放只回放首次结果，不再二次落库。
 *
 * 七类订单动作：dispatch（派单）、accept（接单）、reject（退回派单池）、
 * start（到院签到·开始陪诊）、complete（结束陪诊）、settle（登记收款）、cancel（取消）。
 * 「客户下单」与「经营者代客建单」不带单号，走建单分支，落库后同样发布 status_changed。
 */
const D = require('./domains');
const contract = require('../../contract/status-contract');
const { guardTransition } = require('../../auth/rbac-server');
const dataRule = require('../../contract/data_rule');
const ledger = require('./ledger-write');
const visits = require('./visit-records');
const settlement = require('./settlement');

const REASON_TEXT = {
  no_identity: '未登录或身份失效，请重新登录',
  unknown_role: '账号角色异常，请联系经营者核对',
  unknown_action: '操作不存在，请刷新页面',
  identity_missing_permissions: '身份信息不完整，请重新登录',
  role_not_granted: '当前角色无此操作权限',
  not_granted: '当前账号未被授予该权限',
  invalid_status: '订单当前状态不允许该操作',
  not_transition: '订单状态流转路径不允许该操作',
  not_assignee: '该订单未派给你，无法执行',
  not_owner_of_record: '该订单不属于你，无法执行',
  identity_mismatch: '身份信息与实际账号不一致',
  unknown_node: '过程节点不存在，请刷新页面',
  order_not_started: '订单尚未开始陪诊，暂不能录入过程记录',
};

function fieldLabel(f) {
  return {
    escortId: '陪诊员',
    summary: '陪诊小结（服务内容与医嘱转述）',
    paidAmount: '实收金额',
    payMethod: '收款方式',
    rejectReason: '无法接单的原因',
    cancelReason: '取消原因',
    location: '到院定位打卡',
  }[f] || f;
}

/** 事件定向账号：客户只能收到自己单的事件；陪诊员按端侧与归属过滤；经营者全量 */
function notifyUid(order) {
  return order.customerId || null;
}

function sameDay(a, b) {
  return String(a).slice(0, 10) === String(b).slice(0, 10);
}

function conflictText(actionId, order) {
  const act = contract.ACTIONS[actionId];
  const allow = act.from.map(contract.label).join('或');
  return `当前为「${contract.label(order.status)}」，只有「${allow}」可执行「${act.label}」`;
}

/**
 * 动作入口。
 * @param {{repos:object, bus:object, publisher?:object}} ctx
 * @param {{role:string,userId:string,escortId?:string,side?:string}} actor
 * @param {object} body {actionId, action, orderId?, payload?, version?}
 */
function handleAction(ctx, actor, body) {
  const { repos } = ctx;
  const actionId = String((body && body.actionId) || '').trim();
  if (!actionId) throw new D.DomainError('BAD_REQUEST', '缺少 actionId（客户端生成的唯一动作编号）');
  if (actionId.length > 96) throw new D.DomainError('BAD_REQUEST', 'actionId 过长');

  const cached = repos.actions.get(actionId);
  if (cached) return { ...cached, replay: true };

  const actionCode = String((body && body.action) || '');
  const act = contract.ACTIONS[actionCode];
  if (!act) throw new D.DomainError('BAD_ACTION', `未知动作：${actionCode}`);

  const orderIdRaw = String((body && body.orderId) || '').trim();
  const order = orderIdRaw ? repos.orders.get(orderIdRaw) : null;
  if (orderIdRaw && !order) throw new D.DomainError('NOT_FOUND', '订单不存在或已被删除', { orderId: orderIdRaw });

  // ---- 建单分支（无单号） ----
  if (!order) {
    if (actionCode !== 'dispatch') {
      throw new D.DomainError('BAD_REQUEST', '该操作必须指定订单');
    }
    if (['opc', 'customer'].indexOf(actor.role) === -1) {
      throw new D.DomainError('FORBIDDEN', '陪诊员端不能直接建单，请由经营者派单');
    }
    return runCreate(ctx, actor, body, actionId);
  }

  // ---- 权限门禁（唯一入口） ----
  const gate = guardTransition(actor, order, actionCode);
  if (!gate.ok) {
    const code = gate.reason === 'role_not_granted' || gate.reason === 'not_assignee'
      || gate.reason === 'not_owner_of_record' || gate.reason === 'identity_missing_permissions'
      || gate.reason === 'not_granted' ? 'FORBIDDEN' : (gate.reason === 'unknown_action' ? 'BAD_ACTION' : 'STATE_CONFLICT');
    throw new D.DomainError(code, gate.message || REASON_TEXT[gate.reason] || '操作被拒绝', { reason: gate.reason });
  }
  if (contract.isTerminal(order.status)) {
    throw new D.DomainError('STATE_CONFLICT', '订单已结束，不能再变更');
  }

  // ---- 乐观并发：携带版本号时先比对 ----
  const carried = body && body.version;
  const vc = dataRule.versionConflict(order, carried);
  if (!vc.ok) throw new D.DomainError('CONFLICT', vc.message, { reason: vc.reason, currentVersion: order.version });

  // ---- 必填项 ----
  const payload = (body && body.payload) || {};
  for (const f of act.requires || []) {
    if (payload[f] === undefined || payload[f] === null || payload[f] === '') {
      throw new D.DomainError('MISSING_FIELD', `缺少必填项：${fieldLabel(f)}`);
    }
  }

  if (actionCode === 'dispatch') return runDispatch(ctx, actor, body, actionId, order, act);
  if (actionCode === 'settle') return runSettle(ctx, actor, body, actionId, order, act);
  return runTransition(ctx, actor, body, actionId, order, act);
}

/**
 * 统一发布入口：有 publisher 走「入箱 + 补投」，没有则退化为直接投递（单测/内嵌场景）。
 * 返回 {delivered, deferred, eventId, draftId, seq?}
 */
function publish(ctx, eventType, payload) {
  if (ctx && ctx.publisher) return ctx.publisher.publish(eventType, payload);
  const ev = ctx.bus.emit(eventType, payload);
  return { delivered: true, deferred: false, eventId: ev.eventId, seq: ev.seq, draftId: null };
}

/**
 * 写盘失败 → 可重试错误。此时磁盘与内存都保持旧版本，客户端原样重试即可。
 */
function writeFailure(e) {
  const err = new D.DomainError('STORAGE_UNAVAILABLE', '数据保存失败，订单状态未变更，请稍后重试（本次不会产生重复数据）', {
    reason: 'storage_unavailable',
    retryable: true,
    cause: String((e && e.message) || e).slice(0, 200),
  });
  return err;
}

/** 客户下单 / 经营者代客建单 */
function runCreate(ctx, actor, body, actionId) {
  const { repos } = ctx;
  const p = (body && body.payload) || {};
  for (const [k, label] of [['customerName', '客户姓名'], ['customerPhone', '联系电话'], ['appointmentAt', '就诊时间']]) {
    if (!p[k]) throw new D.DomainError('MISSING_FIELD', `缺少必填项：${label}`);
  }
  const items = Array.isArray(p.items) && p.items.length ? p.items : [{ code: 'HALF_DAY', qty: 1 }];
  // 应收只由费用计算唯一实现生成：品项目录价 + 交通通讯 + 现场加时/加项 − 优惠（越界一律 400）
  const pricing = require('./pricing');
  let charges;
  try {
    charges = pricing.calculateCharge({
      items,
      addons: Array.isArray(p.addons) ? p.addons : [],
      extraHours: Number(p.extraHours) || 0,
      discount: Number(p.discount) || 0,
      freeTransport: p.freeTransport === true,
    });
  } catch (e) {
    if (e instanceof pricing.PriceError) throw new D.DomainError(e.code, e.message);
    throw e;
  }
  if (!Number.isFinite(charges.subtotal) || charges.subtotal <= 0) {
    throw new D.DomainError('BAD_AMOUNT', '应收金额必须大于 0');
  }
  const persistedAt = new Date().toISOString();
  let order = null;
  try {
    repos.orders.withWrite((tx) => {
      // 单号在事务内预留：写盘失败会连同序列一起回滚，重试不会跳号、更不会复号
      const orderNo = repos.orders.reserveOrderNo();
      order = {
        id: D.randomUUID(),
        orderNo,
        // 客户归属：客户账号（如 C01）或已建档的档案编号；未指定客户（纯线下成交）时按档案编号生成，
        // 保证「一个客户账号 ↔ 一条档案 ↔ 其订单」同一把键，客户在小程序读到的就是这条档案。
        customerId: actor.role === 'customer' ? actor.userId : (String(p.customerAccountId || p.customerId || '').trim() || repos.profiles.nextId()),
        customerName: String(p.customerName).slice(0, 40),
        customerPhone: String(p.customerPhone).slice(0, 20),
        appointmentAt: new Date(p.appointmentAt).toISOString(),
        hospital: String(p.hospital || '').slice(0, 60),
        items: items.map((i) => ({ code: i.code, qty: Math.max(1, Number(i.qty) || 1) })),
        charges,
        status: contract.INITIAL_STATUS,
        version: 1,
        escortId: null,
        escortName: null,
        channel: String(p.channel || '自有').slice(0, 20),
        createdAt: persistedAt,
        updatedAt: persistedAt,
        timeline: [{ seq: 1, version: 1, status: contract.INITIAL_STATUS, action: 'create', label: '客户下单', by: actor.role, byUid: actor.userId, at: persistedAt }],
      };
      repos.orders.put(order);
      tx.commit();
    });
  } catch (e) {
    throw writeFailure(e);
  }
  // 订单必有档案：客户经小程序下单但经营者尚未建档时自动补建，保证订单可回溯到客户档案
  try { require('./profiles').ensureFromOrder({ profiles: repos.profiles }, order); } catch (e) { /* 建档失败不影响下单主流程，档案页可手工补建 */ }

  const result = {
    order: publicOrder(order),
    notice: D.persistenceNotice('created', {
      orderNo: order.orderNo,
      version: order.version,
      persistedAt,
      nextHint: '已进入待派单；陪诊员确认接单后该端会即时看到订单',
    }),
  };
  const pub = publish(ctx, 'status_changed', {
    orderId: order.id,
    newStatus: order.status,
    oldStatus: null,
    timestamp: persistedAt,
    by: actor.role,
    audience: D.audienceOf(order),
    ownerUid: notifyUid(order),
    escortUid: order.escortId || null,
    summary: '新订单已创建，待派单',
  });
  applyPublishOutcome(result, pub);
  // 经营者代客建单可同时指派：建单落库后再走一次派单动作（同一套门禁与状态机），
  // 派单不成功（如陪诊员未持证）只降级为待派单并明确告知，不吞掉建单结果。
  const wantEscort = String(p.escortId || '').trim();
  if (wantEscort) {
    try {
      const dispatched = runDispatch(ctx, actor, { payload: { escortId: wantEscort } }, `${actionId}#dispatch`, order, contract.ACTIONS.dispatch);
      result.order = dispatched.order;
      result.notice = Object.assign({}, dispatched.notice, {
        text: `订单已创建并派单：${dispatched.notice.text}`,
      });
      result.assigned = { escortId: wantEscort };
    } catch (e) {
      result.notice = Object.assign({}, result.notice, {
        tone: 'warning',
        text: `订单已创建（单号 ${order.orderNo}），但指派未成功：${e.message || '派单失败'}；订单保持待派单，请到订单台重新派单`,
      });
    }
  }
  return completeWrite(ctx, actor, actionId, {
    order: result.order,
    notice: result.notice,
    action: 'create',
    orderId: order.id,
    status: order.status,
    version: order.version,
    seq: pub.eventId,
  }, result);
}

/** 派单：选择陪诊员，校验当日无在办订单 */
function runDispatch(ctx, actor, body, actionId, order, act) {
  const { repos } = ctx;
  const escortId = String((body.payload || {}).escortId);
  const escort = repos.escorts.get(escortId);
  if (!escort) throw new D.DomainError('NOT_FOUND', '陪诊员不存在');
  if (!escort.certified) throw new D.DomainError('BAD_REQUEST', `陪诊员 ${escort.name} 尚未通过持证核验，不能派单`);
  const load = repos.orders.list((o) => o.escortId === escort.id
    && [contract.STATUS.ASSIGNED, contract.STATUS.ACCEPTED, contract.STATUS.IN_SERVICE].indexOf(o.status) !== -1);
  if (load.some((o) => o.id !== order.id && sameDay(o.appointmentAt, order.appointmentAt))) {
    throw new D.DomainError('SCHEDULE_CONFLICT', `陪诊员 ${escort.name} 当日已有在办订单，请另选他人`);
  }
  const persistedAt = new Date().toISOString();
  const version = dataRule.nextVersion(order);
  const next = {
    ...order,
    status: act.to,
    version,
    escortId: escort.id,
    escortName: escort.name,
    updatedAt: persistedAt,
    timeline: [...order.timeline, { seq: order.timeline.length + 1, version, status: act.to, action: 'dispatch', label: act.label, by: actor.role, byUid: actor.userId, at: persistedAt }],
  };
  commitOrder(repos, next);
  return finish(ctx, actor, actionId, order, next, act, persistedAt, 'transition', `已指派陪诊员 ${escort.name}，等待其确认接单`);
}

/** 通用流转：接单 / 退回 / 开始 / 结束 / 取消 */
function runTransition(ctx, actor, body, actionId, order, act) {
  const { repos } = ctx;
  const p = (body && body.payload) || {};
  const persistedAt = new Date().toISOString();
  const version = dataRule.nextVersion(order);
  const patch = { status: act.to, version, updatedAt: persistedAt };
  if (act.to === contract.STATUS.ACCEPTED) patch.acceptedAt = persistedAt;
  if (act.to === contract.STATUS.IN_SERVICE) {
    patch.checkinAt = persistedAt;
    patch.checkin = { latitude: p.location && p.location.latitude, longitude: p.location && p.location.longitude, at: persistedAt };
  }
  if (act.to === contract.STATUS.CREATED) {
    patch.escortId = null;
    patch.escortName = null;
    patch.rejectReason = String(p.rejectReason).slice(0, 200);
  }
  if (act.to === contract.STATUS.COMPLETED) {
    patch.summary = String(p.summary).slice(0, 500);
    patch.checkoutAt = p.checkoutAt ? new Date(p.checkoutAt).toISOString() : persistedAt;
    if (Array.isArray(p.photos)) patch.photos = p.photos.slice(0, 9).map(String);
  }
  if (act.to === contract.STATUS.CANCELLED) {
    patch.cancelReason = String(p.cancelReason || '未填写原因').slice(0, 200);
    patch.cancelledAt = persistedAt;
  }
  const next = {
    ...order,
    ...patch,
    timeline: [...order.timeline, { seq: order.timeline.length + 1, version, status: act.to, action: act.to === contract.STATUS.CREATED ? 'reject' : contract.ACTION_BY_TARGET[act.to], label: act.label, by: actor.role, byUid: actor.userId, at: persistedAt }],
  };
  commitOrder(repos, next);
  // 取消订单若已有有效收款：登记退款流水（冲减收入），保留原收款作为凭据
  if (next.status === contract.STATUS.CANCELLED) {
    const receipt = ledger.refundOnCancel(repos, next, actor, persistedAt);
    if (receipt) {
      repos.audit.write({ actionId, action: 'refund', orderId: next.id, receiptId: receipt.id, amount: receipt.amount, actor });
    }
  }
  const result = finish(ctx, actor, actionId, order, next, act, persistedAt, 'transition', mapSummary(act, next));
  // 过程留痕：状态流转成功后由服务端补写对应节点（留痕异常不影响订单主流程）
  const autoRec = visits.autoRecord(ctx, actor, actionCodeOf(act), next, p, persistedAt);
  if (autoRec) result.record = autoRec.record;
  if (next.status === contract.STATUS.CANCELLED) {
    const sev = publishSettlement(ctx, next, actor, { summary: '订单已取消，账目按退款流水冲减', doc: { kind: 'order', id: next.id }, at: persistedAt });
    result.notice.settlementSeq = sev.eventId;
  }
  return result;
}

/** 登记收款：实收对平进入已收款，差额只保存收款记录并提示 */
function runSettle(ctx, actor, body, actionId, order, act) {
  const { repos } = ctx;
  const p = (body && body.payload) || {};
  const paidYuan = Number(p.paidAmount);
  if (!Number.isFinite(paidYuan) || paidYuan < 0) throw new D.DomainError('BAD_AMOUNT', '实收金额必须为非负数字');
  const paid = D.cents(paidYuan);
  // 应收口径以有效收款流水累计为准：同一订单可多次登记（先差额后补收），不能按单次金额判定是否对平
  const prior = repos.ledger.listReceipts((r) => r.orderId === order.id && r.reversed !== true && r.kind !== 'REFUND');
  const alreadyPaid = prior.reduce((sum, r) => sum + Number(r.amount), 0);
  const check = D.settlementCheck(order.charges, alreadyPaid + paid);
  const version = dataRule.nextVersion(order);
  const balanced = check.balanced;
  const persistedAt = new Date().toISOString();
  let next = {
    ...order,
    payment: { receivable: order.charges.subtotal, paid: alreadyPaid + paid, payMethod: String(p.payMethod || '线下转账').slice(0, 20), paidAt: persistedAt },
    status: act.to, // 已收款（PAID）；账目未对平时保持已完成，由结清动作续接
    version,
    updatedAt: persistedAt,
    timeline: [...order.timeline, { seq: order.timeline.length + 1, version, status: act.to, action: 'settle', label: `登记收款 ${D.yuan(paid)} 元${balanced ? '（对平）' : '（差额待补）'}`, by: actor.role, byUid: actor.userId, at: persistedAt }],
  };
  if (!balanced) {
    // 差额：保留收款记录，状态回到已完成（不进入已收款），避免账目虚平
    next.status = contract.STATUS.COMPLETED;
    next.timeline[next.timeline.length - 1].status = contract.STATUS.COMPLETED;
  }

  // 收款即入账，但「收款流水」与「订单快照」必须同生共死：
  //   流水已在内存、订单写盘失败 → 撤销本次流水（含冲正标记），让重试得到与首次完全一致的结果；
  //   流水写盘失败 → 订单根本不会写，直接回滚返回可重试。
  let receipt;
  try {
    receipt = ledger.writeReceipt(repos, {
      orderId: order.id,
      orderNo: order.orderNo,
      customerId: order.customerId,
      customerName: order.customerName,
      escortId: order.escortId,
      amount: paid,
      payMethod: String(p.payMethod || '线下转账').slice(0, 20),
      paidAt: persistedAt,
      kind: 'RECEIPT',
      source: 'settle',
      actor,
    });
  } catch (e) {
    throw writeFailure(e);
  }
  try {
    commitOrder(repos, next);
  } catch (e) {
    repos.ledger.dropReceipt(receipt.id);
    throw writeFailure(e);
  }

  // 对平后订单进入已收款；账目已对平即满足结清前置条件，紧接着结清并把凭据一并回执
  let settledOrder = null;
  let settleProof = null;
  if (balanced) {
    const settleAt = new Date(Date.now() + 1).toISOString();
    const rec = settlement.reconcileOrder(next, repos.ledger.listReceipts((r) => r.orderId === next.id));
    if (rec.balanced) {
      const v = dataRule.nextVersion(next);
      settledOrder = {
        ...next,
        status: contract.STATUS.SETTLED,
        settledAt: settleAt,
        version: v,
        updatedAt: settleAt,
        timeline: [...next.timeline, { seq: next.timeline.length + 1, version: v, status: contract.STATUS.SETTLED, action: 'settle', label: '确认结清（账目已对平）', by: actor.role, byUid: actor.userId, at: settleAt }],
      };
      commitOrder(repos, settledOrder);
      next = settledOrder;
      settleProof = { ledgerState: 'BALANCED', reconcileOk: true, settledAt: settleAt, version: v, gate: dataRule.DERIVED_RULES.settlementGate };
    }
  }

  const result = {
    order: publicOrder(next, actor, repos.ledger),
    settled: settleProof,
    notice: D.persistenceNotice('settled', {
      orderNo: order.orderNo,
      version: next.version,
      persistedAt,
      balanced,
      receivable: check.receivable,
      paid: check.paid,
    }),
    settlement: { ...check, receipt, settleProof },
  };
  const pub = publish(ctx, 'status_changed', {
    orderId: next.id,
    newStatus: next.status,
    oldStatus: order.status,
    timestamp: persistedAt,
    by: actor.role,
    audience: D.audienceOf(next),
    ownerUid: notifyUid(next),
    escortUid: next.escortId || null,
    summary: balanced ? `已收款，实收 ${D.yuan(paid)} 元，待结清` : `收款登记差额 ${D.yuan(check.diff)} 元待补`,
  });
  applyPublishOutcome(result, pub);
  const sev = publishSettlement(ctx, next, actor, {
    summary: `收款流水 ${receipt.id} 已入账 ${D.yuan(paid)} 元（${receipt.payMethod}），账目${balanced ? '对平' : `差额 ${D.yuan(check.diff)} 元待处理`}`,
    receiptId: receipt.id,
    doc: { kind: 'receipt', id: receipt.id },
    at: persistedAt,
  });
  result.notice.settlementSeq = sev.eventId;
  if (prior.length > 0) {
    // 补登收款（同一动作再次提交）：按累计实收重写回执，对平即已结清
    if (settleProof) {
      result.notice.tone = 'success';
      result.notice.text = `补登收款 ${D.yuan(paid)} 元后账目已对平：应收 ${D.yuan(check.receivable)} 元、实收 ${D.yuan(check.paid)} 元，订单已结清`;
    } else {
      result.notice.tone = 'warning';
      result.notice.text = `补登收款 ${D.yuan(paid)} 元已保存，账目仍有差额：应收 ${D.yuan(check.receivable)} 元、实收 ${D.yuan(check.paid)} 元，差额 ${D.yuan(check.diff)} 元`;
    }
  }
  return completeWrite(ctx, actor, actionId, {
    order: result.order,
    notice: result.notice,
    settlement: result.settlement,
    action: 'settle',
    orderId: next.id,
    status: next.status,
    // 回执版本取订单最终版本；同一次动作推进了两个状态（已收款 → 已结清）时，
    // 两段版本都写进账本，使订单快照的每一步都能在账本里找到对应记录
    version: next.version,
    versions: settledOrder ? [version, settledOrder.version] : [version],
    seq: pub.eventId,
  }, result);
}

/**
 * 结算侧事件：只在账目事实发生变化时发布（收款、结清、退款），订单状态不变也照发，
 * 让经营总览与结算收费视图在没有订单状态跳变的情况下同步账目状态。
 */
function publishSettlement(ctx, order, actor, info) {
  const recon = settlement.reconcileOrder(order, ctx.repos.ledger.listReceipts((r) => r.orderId === order.id));
  const settled = order.status === contract.STATUS.SETTLED || order.status === contract.STATUS.PAID;
  const pub = publish(ctx, 'settlement_changed', {
    orderId: order.id,
    timestamp: info.at,
    by: actor ? actor.role : null,
    audience: D.audienceOf(order),
    ownerUid: notifyUid(order),
    escortUid: order.escortId || null,
    summary: info.summary,
    ledgerState: recon.balanced ? 'BALANCED' : 'DIFF',
    settlement: { doc: info.doc, receiptId: info.receiptId, receivable: recon.receivable, paid: recon.paid, diff: recon.diff, balanced: recon.balanced, settled },
  });
  // 结算事件的序号按事件总线口径回填，与订单事件保持同一序列
  return { ...pub, seq: pub.seq === undefined ? null : pub.seq };
}

/** 订单快照写盘（失败回滚内存并抛可重试错误） */
function commitOrder(repos, next) {
  try {
    repos.orders.withWrite((tx) => {
      repos.orders.put(next);
      tx.commit();
    });
  } catch (e) {
    throw writeFailure(e);
  }
}

function finish(ctx, actor, actionId, before, next, act, persistedAt, kind, summary) {
  const result = {
    order: publicOrder(next),
    notice: D.persistenceNotice(kind, { orderNo: next.orderNo, version: next.version, persistedAt, label: act.label, to: next.status }),
  };
  const pub = publish(ctx, 'status_changed', {
    orderId: next.id,
    newStatus: next.status,
    oldStatus: before.status,
    timestamp: persistedAt,
    by: actor.role,
    audience: D.audienceOf(next),
    ownerUid: notifyUid(next),
    escortUid: next.escortId || null,
    summary,
  });
  applyPublishOutcome(result, pub);
  return completeWrite(ctx, actor, actionId, {
    order: result.order,
    notice: result.notice,
    action: act.to === contract.STATUS.CREATED ? 'reject' : contract.ACTION_BY_TARGET[act.to],
    orderId: next.id,
    status: next.status,
    version: next.version,
    seq: pub.eventId,
  }, result);
}

/**
 * 发布结果落回回执：deferred 时明确告知「已落库、通知稍后补投」。
 * 客户看不到内部机制，只看到结果与能否重试。
 */
function applyPublishOutcome(result, pub) {
  if (!pub) return;
  result.notice.eventSeq = pub.seq !== undefined ? pub.seq : null;
  result.notice.eventId = pub.eventId;
  result.notice.notify = pub.deferred ? 'deferred' : 'delivered';
  if (pub.deferred) {
    result.notice.tone = 'success';
    result.notice.text = `${result.notice.text}；对端同步通知正在补发，可稍后刷新查看`;
  }
}

/**
 * 动作日志 + 幂等键落盘。幂等键写失败时动作已生效，重试会命中「同号重放」或「状态不符」，
 * 两种情况都不会二次写入，因此这里只把失败计入恢复差异，不向用户报错。
 */
function completeWrite(ctx, actor, actionId, auditRec, result) {
  const { repos } = ctx;
  try {
    if (repos.actionLog) {
      repos.actionLog.append({
        actionId,
        action: auditRec.action,
        orderId: auditRec.orderId,
        orderNo: auditRec.order && auditRec.order.data ? auditRec.order.data.orderNo : (result.order && result.order.data ? result.order.data.orderNo : null),
        status: auditRec.status,
        version: auditRec.version,
        at: new Date().toISOString(),
      });
    }
  } catch (e) {
    repos.audit.write({ actionId, action: 'action_log.failed', orderId: auditRec.orderId, error: String(e.message).slice(0, 200), actor });
  }
  try {
    repos.actions.set(actionId, { order: auditRec.order, notice: auditRec.notice, settlement: auditRec.settlement });
  } catch (e) {
    repos.audit.write({ actionId, action: 'idempotent.failed', orderId: auditRec.orderId, error: String(e.message).slice(0, 200), actor });
  }
  repos.audit.write({
    actionId,
    action: auditRec.action,
    orderId: auditRec.orderId,
    status: auditRec.status,
    version: auditRec.version,
    ...(Array.isArray(auditRec.versions) ? { versions: auditRec.versions } : {}),
    actor,
    seq: auditRec.seq,
  });
  return { ...result, replay: false };
}

/** 动作目标状态 → 动作代码（自动留痕按动作代码取节点） */
function actionCodeOf(act) {
  if (act.to === contract.STATUS.CREATED) return 'reject';
  return contract.ACTION_BY_TARGET[act.to] || '';
}

function mapSummary(act, o) {
  switch (act.to) {
    case contract.STATUS.ACCEPTED: return `${o.escortName || '陪诊员'}已确认接单`;
    case contract.STATUS.CREATED: return '陪诊员无法接单，订单退回派单池';
    case contract.STATUS.IN_SERVICE: return '陪诊员已到院，服务开始';
    case contract.STATUS.COMPLETED: return '服务结束，待登记收款';
    case contract.STATUS.CANCELLED: return `订单已取消（原因：${o.cancelReason || '未填写'}）`;
    default: return contract.label(o.status);
  }
}

/**
 * 面向前端的订单视图：统一实体视图（含 entity/id/version/state/path）为底，
 * 再按角色遮蔽敏感字段；动作菜单与权限层同源。
 */
function publicOrder(o, actor, ledgerRepo) {
  const base = buildOrderView(o, actor);
  if (!ledgerRepo) return base;
  const S = require('./settlement');
  const rec = S.reconcileOrder(o, ledgerRepo.listReceipts((r) => r.orderId === o.id));
  return {
    ...base,
    settlement: {
      receivable: rec.receivable,
      paid: rec.paid,
      diff: rec.diff,
      balanced: rec.balanced,
      ledgerState: rec.applicable === false ? 'NA' : (rec.balanced ? 'BALANCED' : 'DIFF'),
      ledgerLabel: rec.applicable === false ? '未产生应收' : (rec.balanced ? '已对平' : rec.difference.typeLabel),
      receiptIds: rec.receiptsUsed,
    },
  };
}

function buildOrderView(o, actor) {
  const entity = {
    entity: 'order',
    id: o.id,
    version: o.version,
    updatedAt: o.updatedAt,
    state: o.status,
    path: o.timeline.map((t) => t.status).filter((s, i, arr) => i === 0 || arr[i - 1] !== s),
    data: {
      orderNo: o.orderNo,
      customerName: o.customerName,
      customerPhone: o.customerPhone,
      appointmentAt: o.appointmentAt,
      hospital: o.hospital,
      items: o.items,
      charges: o.charges,
      escortId: o.escortId,
      escortName: o.escortName,
      channel: o.channel,
      payment: o.payment || null,
      summary: o.summary || null,
      patient: { name: o.customerName, phone: o.customerPhone },
      payer: { contact: o.customerPhone },
    },
  };
  const view = dataRule.projectEntity(entity, actor ? actor.role : 'customer');
  return {
    ...view,
    status: o.status,
    statusLabel: contract.label(o.status),
    actions: actor ? contract.actionsFor(o.status, actor.role) : [],
    timeline: o.timeline,
    canSee: actor ? D.canSee(o, actor) : false,
  };
}

module.exports = { handleAction, publicOrder, publishSettlement, REASON_TEXT, publish };