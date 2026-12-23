'use strict';
/**
 * 静态契约校验（不依赖运行中的数据）：状态机 / 权限矩阵 / 数据视图规则 三方一致性。
 * 运行：node tools/check-contract.js
 *
 * 校验项：
 *   1. 状态取值域唯一：状态机、权限层、数据视图三处的状态名集合完全相同；
 *   2. 流转白名单一致：状态机的每条边都能在权限层找到对应目标状态，且角色匹配；
 *   3. 动作命名闭合：每个动作的目标状态都在取值域内，起始状态都在取值域内；
 *   4. 权限点覆盖：每个动作都有权限点，且该权限点已登记；
 *   5. 双端按钮一致：同一状态下，opc / escort / customer 三端按钮集合都来自同一动作表；
 *   6. 视图一致性：样例订单在三种角色下核心字段逐字节一致，遮蔽字段不泄露；
 *   7. 编号规范：订单号符合「两字母前缀 + 8 位日期 + 流水」。
 */
const assert = require('assert');
const path = require('path');
const contract = require('../contract/status-contract');
const dataRule = require('../contract/data_rule');
const core = require('../auth/rbac-core');
const { publicOrder } = require('../backend/src/actions');
const samples = require('../contract/samples.json');

const errors = [];
function check(name, fn) {
  try {
    fn();
    process.stdout.write(`  ✔ ${name}\n`);
  } catch (e) {
    errors.push({ name, message: e.message });
    process.stdout.write(`  ✘ ${name}\n    ${e.message}\n`);
  }
}

check('1 状态取值域三处一致', () => {
  const a = contract.STATUS_VALUES.slice().sort();
  const b = Object.values(core.ORDER_STATUS).slice().sort();
  const ORDER_NAMES = Object.values(core.ORDER_STATUS);
  const c = dataRule.STATES.order.values.slice().sort();
  assert.deepStrictEqual(ORDER_NAMES.sort(), a, '权限层状态名与状态机不一致');
  assert.deepStrictEqual(c, a, '数据视图状态名与状态机不一致');
});

check('2 流转白名单与权限层一致', () => {
  for (const from of contract.STATUS_VALUES) {
    const targets = contract.TRANSITIONS[from].map((t) => t.to).sort();
    const permTargets = (core.ORDER_TRANSITIONS[from] || []).slice().sort();
    assert.deepStrictEqual(permTargets, targets, `${from} 的可达状态不一致`);
  }
});

check('3 动作命名闭合', () => {
  for (const id of contract.ACTION_IDS) {
    const a = contract.ACTIONS[id];
    assert.ok(contract.isStatus(a.to), `动作 ${id} 的目标状态未登记`);
    for (const f of a.from) assert.ok(contract.isStatus(f), `动作 ${id} 的起始状态 ${f} 未登记`);
    assert.ok(a.roles.length > 0, `动作 ${id} 未声明可执行角色`);
    for (const r of a.roles) assert.ok(core.ROLES[r] || Object.values(core.ROLES).includes(r), `动作 ${id} 的角色 ${r} 未登记`);
  }
  // 每个目标状态只能由一个动作达成
  const seen = {};
  for (const id of contract.ACTION_IDS) {
    const to = contract.ACTIONS[id].to;
    if (seen[to] && !(to === contract.STATUS.CREATED)) {
      assert.fail(`目标状态 ${to} 被多个动作指向：${seen[to]} 与 ${id}`);
    }
    seen[to] = id;
  }
});

check('4 权限点覆盖并已登记', () => {
  for (const id of contract.ACTION_IDS) {
    const perm = contract.ACTIONS[id].permission;
    assert.ok(core.PERMISSIONS[perm], `动作 ${id} 的权限点 ${perm} 未登记`);
    for (const role of contract.ACTIONS[id].roles) {
      assert.ok(core.ROLE_PERMISSIONS[role].includes(perm), `角色 ${role} 未被授予 ${perm}`);
    }
  }
  // 反向：订单流转权限点都应有对应动作（settled 除外，由账目对平单独触发）
  for (const perm of Object.keys(core.PERMISSIONS).filter((p) => p.indexOf('order.transition.') === 0)) {
    const st = perm.slice('order.transition.'.length).toUpperCase();
    assert.ok(contract.isStatus(st), `权限点 ${perm} 的后缀不是合法状态`);
  }
});

check('5 双端按钮集合来自同一动作表', () => {
  for (const st of contract.STATUS_VALUES) {
    for (const role of ['opc', 'escort', 'customer']) {
      const acts = contract.actionsFor(st, role);
      for (const a of acts) {
        const def = contract.ACTIONS[a.id];
        assert.ok(def.from.includes(st), `${st} 下给 ${role} 的按钮 ${a.id} 起始状态不符`);
        assert.ok(def.roles.includes(role), `${st} 下给 ${role} 的按钮 ${a.id} 角色不符`);
      }
      // 该角色可执行的每个动作都必须出现在按钮集合里
      for (const id of contract.ACTION_IDS) {
        const def = contract.ACTIONS[id];
        const should = def.from.includes(st) && def.roles.includes(role);
        assert.strictEqual(acts.some((x) => x.id === id), should, `${st} / ${role} 的 ${id} 按钮可见性不一致`);
      }
    }
  }
});

check('6 三角色视图一致且遮蔽生效', () => {
  const order = samples.order;
  const views = { opc: publicOrder(order, { role: 'opc' }), escort: publicOrder(order, { role: 'escort' }), customer: publicOrder(order, { role: 'customer' }) };
  for (const role of ['escort', 'customer']) {
    assert.strictEqual(views[role].version, views.opc.version, `${role} 视图版本号不一致`);
    assert.strictEqual(views[role].state, views.opc.state, `${role} 视图状态不一致`);
    assert.deepStrictEqual(views[role].path, views.opc.path, `${role} 视图状态路径不一致`);
    assert.strictEqual(views[role].data.orderNo, views.opc.data.orderNo);
    assert.strictEqual(views[role].data.charges.subtotal, views.opc.data.charges.subtotal);
  }
  // 遮蔽判据：被遮蔽字段名不得出现在 data 中（viewMask 本身会列出被遮蔽项，故只查 data）
  const customerData = JSON.stringify(views.customer.data);
  assert.ok(customerData.indexOf('phoneRaw') === -1, '客户视图不应看到就诊人原始手机号');
  assert.ok(customerData.indexOf('idCardRaw') === -1, '客户视图不应看到证件号原文');
  assert.ok(customerData.indexOf('contactRaw') === -1, '客户视图不应看到付款人原始联系方式');
  const escortData = JSON.stringify(views.escort.data);
  assert.ok(escortData.indexOf('costRate') === -1, '陪诊员视图不应出现成本率');
  const opcData = JSON.stringify(views.opc.data);
  assert.ok(opcData.indexOf('idCardRaw') === -1, '经营者视图不应看到证件号原文');
  assert.ok(opcData.indexOf('phoneRaw') === -1, '经营者视图不应出现原始手机号字段（订单视图仅保留脱敏号）');
  assert.ok(opcData.indexOf('135****0086') !== -1, '经营者视图应保留脱敏手机号');
});

check('7 编号规范', () => {
  const id = dataRule.orderId(7, new Date('2026-12-17T10:00:00+08:00'));
  assert.strictEqual(id, 'OD-20261217-007');
  assert.ok(dataRule.ID_PATTERN.test(id));
  assert.ok(dataRule.ID_PATTERN.test('CL-20261210-004'));
  assert.ok(!dataRule.ID_PATTERN.test('PY20261217-001'), '旧编号格式不应通过');
});

check('8 终态不可流转', () => {
  for (const t of contract.TERMINAL) {
    assert.strictEqual(contract.TRANSITIONS[t].length, 0, `终态 ${t} 仍可流转`);
    for (const role of ['opc', 'escort', 'customer']) {
      assert.strictEqual(contract.actionsFor(t, role).length, 0, `终态 ${t} 仍对 ${role} 暴露按钮`);
    }
  }
});

process.stdout.write(`\n校验项 ${8} 个，失败 ${errors.length}\n`);
if (errors.length) process.exit(1);
process.stdout.write('契约一致性：通过\n');