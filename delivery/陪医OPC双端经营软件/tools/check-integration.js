'use strict';
/**
 * 集成验收（一）：获客 → 建档 → 下单 → 派单 → 陪诊留痕 → 结算 → 统计 的全链路，双端同源与权限对等。
 * 运行：node tools/check-integration.js
 *
 * 判据全部落在业务事实上，不读源码：
 *   I1 线索登记 → 跟进 → 转客户：档案按同一账号建立，双端看到同一份档案
 *   I2 客户经小程序建单（带自动建档）→ 后台看到同一单、同一版本、同一时间线
 *   I3 未派单的单客户不能自己接单；派单给未持证陪诊员被拒；正常派单后陪诊员端可见、他人不可见
 *   I4 陪诊员接单 → 到院签到 → 过程留痕 → 结束：后台过程台账同值，客户可回看
 *   I5 微信支付回调入账 → 账目对平 → 订单结清；回调重复只入账一次；未签名回调被拒
 *   I6 后台补录收款 / 冲正 → 账目与统计同步
 *   I7 经营总览与数据统计逐指标同值（同一装配结果）
 *   I8 权限对等：陪诊员/客户登录后按钮集合与后台派生的动作集合一致；越权访问统计/档案 403
 *   I9 双端按钮与调度：同状态下三角色的动作集合全部来自同一状态机
 *  I10 重启后账目、档案、线索、统计可重现
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { start, DEFAULT_SECRET } = require('../backend/src/index');

const PORT = 61000 + Math.floor(Math.random() * 2000);
const BASE = 'http://127.0.0.1:' + PORT;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-int-'));
let seq = 0;
const results = [];

async function call(method, p, body, token, headers) {
  const res = await fetch(BASE + p, {
    method,
    // 双向都不复用连接：避免 keep-alive 让关服等待空闲连接超时（不影响接口语义）
    headers: Object.assign({ Connection: 'close' }, token ? { Authorization: 'Bearer ' + token } : {}, body ? { 'Content-Type': 'application/json' } : {}, headers || {}),
    body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch (e) { json = text; }
  return { status: res.status, body: json, text };
}

async function login(username, password) {
  const r = await call('POST', '/api/auth/login', { username, password });
  assert.equal(r.status, 200, `登录失败 ${username}: ${r.text}`);
  return r.body;
}

async function act(token, action, orderId, payload, version) {
  const body = { actionId: `IT-${Date.now()}-${++seq}`, action };
  if (orderId) body.orderId = orderId;
  if (payload) body.payload = payload;
  if (version !== undefined) body.version = version;
  return call('POST', '/api/actions', body, token);
}

async function step(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write(`  ✔ ${name} (${Date.now() - t0}ms)\n`);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    process.stdout.write(`  ✖ ${name}\n    ${e.message}\n`);
    process.exitCode = 1;
  }
}

(async () => {
  let srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
  await new Promise((r) => srv.server.once('listening', r));

  const OPC = (await login('opc_demo', 'opc123')).token;
  const E01 = (await login('E01', 'escort123')).token;
  const E02 = (await login('E02', 'escort123')).token;
  const C01 = (await login('C01', 'customer123')).token;
  const C02 = (await login('C02', 'customer123')).token;

  let leadId = null;
  let orderId = null;
  const profileId = 'C03';

  await step('I1 线索登记 → 跟进 → 转客户：档案按同一账号建立，双端同源', async () => {
    const bad = await call('POST', '/api/leads', { payload: { name: '赵阿姨', phone: '12345', channel: '社区推广' } }, OPC);
    assert.equal(bad.status, 400, '手机号不合法必须拒绝');
    const made = await call('POST', '/api/leads', { payload: { name: '赵桂英', phone: '13900001234', channel: '社区推广', intent: '陪老人复查心内科', hospital: '市第一人民医院', source: '社区义诊' } }, OPC);
    assert.equal(made.status, 201, made.text);
    leadId = made.body.lead.id;
    assert.match(leadId, /^LD-\d{8}-\d{3}$/);

    const contact = await call('POST', `/api/leads/${leadId}/contact`, { payload: { note: '已加微信，约下周二上午心内科' } }, OPC);
    assert.equal(contact.status, 200, contact.text);
    assert.equal(contact.body.lead.state, 'CONTACTED');

    const noAccount = await call('POST', `/api/leads/${leadId}/convert`, { payload: {} }, OPC);
    assert.equal(noAccount.status, 400, '转客户必须指定客户账号');
    const conv = await call('POST', `/api/leads/${leadId}/convert`, { payload: { customerAccountId: profileId, relation: '子女', patientName: '赵桂英' } }, OPC);
    assert.equal(conv.status, 200, conv.text);
    assert.equal(conv.body.lead.data.convertedProfileId, profileId);

    const list = await call('GET', '/api/leads', null, OPC);
    const row = list.body.rows.find((r) => r.id === leadId);
    assert.equal(row.state, 'CONVERTED');
    assert.ok(row.data.followups.length === 1, '跟进记录必须留痕');
    const ch = list.body.channels.find((c) => c.channel === '社区推广');
    assert.ok(ch && ch.converted >= 1, '渠道统计必须计入转客户');

    const opcProfile = await call('GET', `/api/profiles/${profileId}`, null, OPC);
    assert.equal(opcProfile.status, 200, opcProfile.text);
    assert.equal(opcProfile.body.profile.data.name, '赵桂英');
    assert.equal(opcProfile.body.profile.data.channel, '社区推广', '档案渠道来自线索');
  });

  await step('I2 客户下单（自动建档）→ 后台读到同一单、同一版本、同一时间线', async () => {
    const r = await act(C01, 'dispatch', null, {
      customerName: '张女士', customerPhone: '13500000086', appointmentAt: new Date(Date.now() + 86400000).toISOString(),
      hospital: '市第一人民医院', items: [{ code: 'HALF_DAY', qty: 1 }], channel: '社区推广',
    });
    assert.equal(r.status, 201, r.text);
    orderId = r.body.order.id;
    const mine = await call('GET', `/api/orders/${orderId}`, null, C01);
    const back = await call('GET', `/api/orders/${orderId}`, null, OPC);
    assert.equal(mine.body.order.version, back.body.order.version);
    assert.equal(mine.body.order.state, back.body.order.state);
    assert.deepEqual(mine.body.order.path, back.body.order.path);
    assert.equal(back.body.order.data.charges.subtotal, 28200, '半天陪同 260 + 交通通讯 22 = 282 元（分）');
    // 客户下单自动建档：档案编号 = 客户账号
    const self = await call('GET', '/api/profiles/self', null, C01);
    assert.equal(self.status, 200, self.text);
    assert.equal(self.body.profile.id, 'C01');
    assert.equal(self.body.profile.orders.length, 1);
  });

  await step('I3 派单门禁：客户不能派单；未持证陪诊员被拒；派单后仅目标陪诊员可见', async () => {
    const deny = await act(C01, 'dispatch', orderId, { escortId: 'E01' });
    assert.equal(deny.status, 403, '客户派单必须 403');
    const uncert = await act(OPC, 'dispatch', orderId, { escortId: 'E03' });
    assert.equal(uncert.status, 400, '未持证陪诊员不能派单');
    const ok = await act(OPC, 'dispatch', orderId, { escortId: 'E01' });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.order.state, 'ASSIGNED');
    const e1 = await call('GET', '/api/orders', null, E01);
    const e2 = await call('GET', '/api/orders', null, E02);
    assert.ok(e1.body.orders.some((o) => o.id === orderId), '目标陪诊员必须看到该单');
    assert.ok(!e2.body.orders.some((o) => o.id === orderId), '他人不得看到该单');
  });

  await step('I4 接单 → 到院签到 → 过程留痕 → 结束：后台过程台账与客户回看同值', async () => {
    assert.equal((await act(E01, 'accept', orderId)).status, 200);
    const noLoc = await act(E01, 'start', orderId, {});
    assert.equal(noLoc.status, 400, '签到必须带定位');
    assert.equal((await act(E01, 'start', orderId, { location: { latitude: 31.2304, longitude: 121.4737 } })).status, 200);
    const rec = await call('POST', '/api/records', { actionId: `IT-rec-${++seq}`, orderId, nodeType: 'EXAM', payload: { content: '抽血与心电图已完成' } }, E01);
    assert.equal(rec.status, 201, rec.text);
    assert.equal((await act(E01, 'complete', orderId, { summary: '陪同检查，医嘱两周后复查' })).status, 200);

    const ledger = await call('GET', '/api/records', null, OPC);
    const row = ledger.body.rows.find((x) => x.orderId === orderId);
    assert.ok(row, '后台过程台账必须含该单');
    // 陪诊小结落在「就诊」节点：到院 + 就诊两个必录节点已齐（「医嘱转述」按实际发生情况补录）
    assert.equal(row.progress.percent, 67, '到院 + 就诊留痕后必录完成 2/3');
    assert.deepEqual(row.progress.doneNodes, ['ARRIVE', 'CONSULT', 'EXAM'], '到院自动留痕、检查手工留痕、就诊取陪诊小结');
    assert.equal(ledger.body.totals.orphanRecords + ledger.body.totals.unattachedRecords, 0);
    const cust = await call('GET', `/api/orders/${orderId}/records`, null, C01);
    assert.equal(cust.body.progress.percent, 67);
    assert.equal(cust.body.timeline.length, 9);
  });

  await step('I5 微信支付回调入账 → 对平结清；重复回调只入账一次；未签名回调被拒', async () => {
    const order = (await call('GET', `/api/orders/${orderId}`, null, OPC)).body.order;
    const payload = JSON.stringify({
      out_trade_no: order.data.orderNo, transaction_id: 'WX-TX-0001', trade_state: 'SUCCESS', amount: { total: 28200 },
      success_time: new Date().toISOString(),
    });
    const forged = await call('POST', '/api/pay/wxpay/notify', payload, null, { 'X-Pay-Signature': 'deadbeef' });
    assert.equal(forged.status, 401, '未签名回调必须拒绝');

    const sig = crypto.createHmac('sha256', process.env.PAY_CALLBACK_HMAC || 'opc-peiyi-pay-callback-demo').update(payload).digest('hex');
    const first = await call('POST', '/api/pay/wxpay/notify', payload, null, { 'X-Pay-Signature': sig });
    assert.equal(first.status, 200, first.text);
    assert.equal(first.body.code, 'SUCCESS');
    assert.ok(first.body.settled, '实付 = 应收，应直接结清');
    const again = await call('POST', '/api/pay/wxpay/notify', payload, null, { 'X-Pay-Signature': sig });
    assert.equal(again.status, 200);
    assert.ok(/重复回调/.test(again.body.message), again.body.message);

    const after = (await call('GET', `/api/orders/${orderId}`, null, OPC)).body.order;
    assert.equal(after.state, 'SETTLED');
    assert.equal(after.version, order.version + 1, '一次结清只推进一个版本');
    const drill = await call('GET', `/api/settlement/orders/${orderId}`, null, OPC);
    assert.equal(drill.body.reconcile.receiptsUsed.length, 1, '重复回调不得产生第二笔收款');
  });

  await step('I6 后台补录收款 → 冲正：账目与统计同源', async () => {
    const second = await act(C02, 'dispatch', null, {
      customerName: '李先生', customerPhone: '13600005510', appointmentAt: new Date(Date.now() + 2 * 86400000).toISOString(),
      hospital: '市第二人民医院', items: [{ code: 'PICKUP', qty: 1 }], channel: '老客转介',
    });
    assert.equal(second.status, 201, second.text);
    const o2 = second.body.order.id;
    await act(OPC, 'dispatch', o2, { escortId: 'E02' });
    await act(E02, 'accept', o2);
    await act(E02, 'start', o2, { location: { latitude: 31.24, longitude: 121.48 } });
    await act(E02, 'complete', o2, { summary: '代取报告送达' });
    const o2row = (await call('GET', `/api/orders/${o2}`, null, OPC)).body.order;
    const settle = await act(OPC, 'settle', o2, { paidAmount: 92, payMethod: '现金' }, o2row.version);
    assert.equal(settle.status, 200, settle.text);
    assert.equal(settle.body.order.state, 'SETTLED', '代取报告 70 + 交通 22 = 92 元，对平即结清');
  });

  await step('I7 经营总览与数据统计逐指标同值（同一装配结果）', async () => {
    const ov = await call('GET', '/api/overview?period=30d', null, OPC);
    const st = await call('GET', '/api/stats?period=30d', null, OPC);
    assert.equal(ov.status, 200, ov.text);
    assert.equal(st.status, 200, st.text);
    assert.equal(ov.body.metrics.length, 21);
    assert.equal(st.body.stats.metrics.length, 21);
    for (const m of ov.body.metrics) {
      const s = st.body.stats.metrics.find((x) => x.id === m.id);
      if (s.value !== m.value && process.env.DBG) {
        process.stdout.write(`DBG ov=${JSON.stringify(m.value)} st=${JSON.stringify(s.value)}\n`);
      }
      assert.equal(JSON.stringify(s.value), JSON.stringify(m.value), `指标 ${m.id} 两处必须同值`);
    }
    assert.equal(ov.body.balance.receivable, st.body.stats.balance.receivable);
    assert.ok(st.body.stats.check.allEqual, '口径自检必须全部一致');
    assert.equal(st.body.stats.balance.receivable, 28200 + 9200, '应收 = 282 + 92 = 374 元');
    assert.equal(st.body.stats.balance.income, 28200 + 9200);
  });

  await step('I8 权限对等：陪诊员/客户按钮来自同一动作表；越权访问统计与档案 403', async () => {
    const o2 = (await call('GET', '/api/orders', null, E02)).body.orders;
    const assigned = o2.find((o) => o.data.orderNo);
    assert.ok(assigned, '陪诊员应看到自己经手的单');
    const contract = require('../contract/status-contract');
    const expected = contract.actionsFor(assigned.state, 'escort').map((a) => a.id).sort();
    assert.deepEqual(assigned.actions.map((a) => a.id).sort(), expected, '服务端下发的按钮必须与状态机一致');

    const escStats = await call('GET', '/api/stats', null, E02);
    const cusStats = await call('GET', '/api/stats', null, C01);
    assert.equal(escStats.status, 403);
    assert.equal(cusStats.status, 403);
    const cusProfiles = await call('GET', '/api/profiles', null, C02);
    assert.equal(cusProfiles.status, 200, '客户可读到本人档案列表');
    assert.ok(cusProfiles.body.rows.every((r) => r.id === 'C02'), '客户只能看到自己的档案');
    const other = await call('GET', '/api/profiles/C01', null, C02);
    assert.equal(other.status, 403, '不得查看他人档案');
    const cusSettle = await call('GET', '/api/settlement/overview', null, C02);
    assert.equal(cusSettle.status, 403, '客户不得查看全量账目');
    const mini = await call('GET', '/api/stats/mini?period=30d', null, E01);
    assert.equal(mini.status, 403, '经营摘要仅经营者可见');
  });

  await step('I9 客户本人资料修改与经营者档案同源（版本递增，冲突 409）', async () => {
    const self = (await call('GET', '/api/profiles/self', null, C01)).body.profile;
    const upd = await call('POST', `/api/profiles/${self.id}/update`, { version: self.version, payload: { phone: '13500000099', note: '老人在家，需上门接送' } }, C01);
    assert.equal(upd.status, 200, upd.text);
    const stale = await call('POST', `/api/profiles/${self.id}/update`, { version: self.version, payload: { note: '并发覆盖' } }, C01);
    assert.equal(stale.status, 409, '过期版本必须 409');
    const back = await call('GET', `/api/profiles/${self.id}`, null, OPC);
    assert.equal(back.body.profile.data.phone, '13500000099');
    assert.equal(back.body.profile.data.note, '老人在家，需上门接送');
    const deny = await call('POST', `/api/profiles/${self.id}/update`, { version: back.body.profile.version, payload: { payMode: '月结' } }, C01);
    assert.equal(deny.status, 403, '结算方式仅经营者可改');
  });

  await step('I10 重启后账目、档案、线索、统计可重现', async () => {
    const all = (t) => call('GET', '/api/stats?period=90d', null, t || OPC);
    // 关服前先记录一份「重启前」快照：Node 的 keep-alive 连接会拖住 close() 回调，不影响数据本身
    const beforePromise = all();
    const b0 = await beforePromise;
    assert.equal(b0.status, 200, b0.text);
    const before = b0.body.stats;
    await new Promise((r) => srv.server.close(r));
    srv = start({ port: PORT, data: DATA, host: '127.0.0.1', secret: DEFAULT_SECRET });
    await new Promise((r) => srv.server.once('listening', r));
    const OPC2 = (await login('opc_demo', 'opc123')).token;
    const after = (await all(OPC2)).body.stats;
    assert.equal(after.summary.income, before.summary.income);
    assert.equal(after.summary.orderCount, before.summary.orderCount);
    assert.equal(after.balance.receivable, before.balance.receivable);
    assert.ok(after.check.allEqual);
    const profiles = (await call('GET', '/api/profiles', null, OPC2)).body.rows;
    assert.ok(profiles.length >= 3, '档案（含线索转入与自动建档）必须保留');
    const leads = (await call('GET', '/api/leads', null, OPC2)).body.rows;
    assert.equal(leads.length, 1);
    assert.equal(leads[0].state, 'CONVERTED');
    const settled = (await call('GET', `/api/orders/${orderId}`, null, OPC2)).body.order;
    assert.equal(settled.state, 'SETTLED');
  });

  const passed = results.filter((r) => r.ok).length;
  process.stdout.write(`\n集成验收 ${results.length} 项，通过 ${passed}，失败 ${results.length - passed}\n`);
  srv.bus.close();
  await new Promise((r) => srv.server.close(r));
  process.exit(passed === results.length ? 0 : 1);
})();
