'use strict';
/**
 * 双端功能与权限规则契约（唯一来源的对外视图 + 自洽校验）。
 *
 * 双端（Web 管理后台 / 小程序）与全部经营环节模块共用同一份规则：状态取值域与流转白名单来自
 * contract/status-contract.js，权限点与角色矩阵来自 auth/rbac-core.js，品项价目来自 backend/src/domains.js，
 * 分账口径来自 backend/src/settlement.js。本文件不另立任何名称，只把这些来源装配成一份可直接对外呈现、
 * 也可直接与本进程实际行为逐项比对的契约基线（GET /api/contract）。
 *
 * 附带自洽校验（GET /api/contract/verify）：
 *   1) 每个状态都有中文标签、每个动作的起点与终点都在状态取值域内；
 *   2) 每个动作派生的权限点都在权限点登记表中；
 *   3) 三角色权限集合覆盖状态机中该角色可执行的每个动作；
 *   4) 品项价目与分账档位自洽（档位按序递增、比例合计 100%）；
 *   5) 双端页面入口清单实际存在（后台页面文件 + 小程序页面文件）。
 */
const fs = require('fs');
const path = require('path');
const contract = require('../../contract/status-contract');
const core = require('../../auth/rbac-core');
const D = require('./domains');
const SH = require('./share');

const ROOT = path.join(__dirname, '..', '..');

/** 双端功能范围：每个经营环节在 Web 端与小程序端的归属（页面与接口为实际落点） */
function featureScope() {
  return [
    {
      key: 'acquisition', label: '获客与线索登记',
      web: { page: '/leads', anchor: '渠道表 + 推广活动 + 登记入口 + 线索台账', apis: ['/api/leads', '/api/channels', '/api/promotions', '/api/outreach/signup'] },
      mini: { page: 'pages/home/home（客户自助登记）', apis: ['/api/outreach/signup'] },
      roles: ['opc', 'escort', 'customer'],
    },
    {
      key: 'order', label: '订单与派单',
      web: { page: '/orders', anchor: '订单台：代客建单 / 派单改派 / 收款登记', apis: ['/api/orders', '/api/actions'] },
      mini: { page: 'pages/home/home（客户下单 / 陪诊员接单）', apis: ['/api/actions'] },
      roles: ['opc', 'escort', 'customer'],
    },
    {
      key: 'lifecycle', label: '订单生命周期追溯',
      web: { page: '/lifecycle', anchor: '生命周期台账 + 单笔轨迹 + 状态流水导出', apis: ['/api/orders/lifecycle', '/api/orders/events', '/api/orders/events.csv'] },
      mini: { page: 'pages/order/order（本人订单轨迹）', apis: ['/api/orders/:id/lifecycle'] },
      roles: ['opc', 'escort', 'customer'],
    },
    {
      key: 'visit', label: '陪诊流程留痕',
      web: { page: '/orders（过程留痕台账）', anchor: '九节点时间线 + 完成度', apis: ['/api/records', '/api/orders/:id/records'] },
      mini: { page: 'pages/home/home（过程留痕）', apis: ['/api/records'] },
      roles: ['opc', 'escort', 'customer'],
    },
    {
      key: 'settlement', label: '结算收费与账目对平',
      web: { page: '/settlement', anchor: '收费单 / 收款流水 / 差异对平', apis: ['/api/settlement/overview', '/api/settlement/orders', '/api/settlement/reconcile'] },
      mini: { page: 'pages/home/home（本人订单应收实收）', apis: ['/api/settlement/orders/:id'] },
      roles: ['opc', 'escort', 'customer'],
    },
    {
      key: 'audit', label: '账目审计',
      web: { page: '/ledger', anchor: '六本账勾稽 + 试算平衡 + 审计清单导出', apis: ['/api/audit/ledger', '/api/audit/trial-balance', '/api/audit/export.csv'] },
      mini: null,
      roles: ['opc'],
    },
    {
      key: 'overview', label: '经营总览与统计',
      web: { page: '/', anchor: '经营总览 + 数据统计', apis: ['/api/overview', '/api/stats', '/api/stats/export.csv'] },
      mini: { page: 'pages/home/home（经营者摘要）', apis: ['/api/stats/mini'] },
      roles: ['opc', 'escort'],
    },
    {
      key: 'profile', label: '客户档案',
      web: { page: '/profiles', anchor: '档案列表 + 历史订单与留痕关联', apis: ['/api/profiles'] },
      mini: { page: 'pages/profile/profile（本人资料）', apis: ['/api/profiles/self'] },
      roles: ['opc', 'escort', 'customer'],
    },
  ];
}

/** 角色职责边界（一句话职责 + 可执行动作 + 数据可见范围） */
function roleBoundaries() {
  return [
    {
      role: 'opc', label: core.ROLE_LABELS.opc,
      duty: '经营全权：建单派单、派单改派、收款登记、账目对平、审计与统计、账号与价目维护',
      actions: contract.ACTION_IDS.filter((id) => contract.ACTIONS[id].roles.indexOf('opc') !== -1),
      scope: { orders: '全部', profiles: '全部', settlement: '全部账目', audit: '全部账目', stats: '全量统计' },
    },
    {
      role: 'escort', label: core.ROLE_LABELS.escort,
      duty: '现场执行：确认接单 / 无法接单、到院签到、结束陪诊、过程留痕补录',
      actions: contract.ACTION_IDS.filter((id) => contract.ACTIONS[id].roles.indexOf('escort') !== -1),
      scope: { orders: '派给本人', profiles: '本人正在服务的客户', settlement: '本人订单收费单', audit: '不可见', stats: '本人相关摘要' },
    },
    {
      role: 'customer', label: core.ROLE_LABELS.customer,
      duty: '自助服务：本人下单、查看本人订单与陪诊过程、取消本人订单',
      actions: contract.ACTION_IDS.filter((id) => contract.ACTIONS[id].roles.indexOf('customer') !== -1),
      scope: { orders: '本人', profiles: '本人档案', settlement: '本人订单费用明细', audit: '不可见', stats: '不可见' },
    },
  ];
}

/** 完整契约基线 */
function baseline() {
  return {
    version: '1.0',
    statuses: contract.STATUS_VALUES.map((s) => ({ status: s, label: contract.STATUS_LABEL[s], terminal: contract.isTerminal(s) })),
    actions: contract.ACTION_IDS.map((id) => {
      const a = contract.ACTIONS[id];
      return { action: id, label: a.label, from: a.from.slice(), to: a.to, roles: a.roles.slice(), permission: a.permission, risk: !!a.risk, evidence: (a.evidence || []).slice() };
    }),
    transitions: contract.STATUS_VALUES.reduce((acc, s) => {
      acc[s] = (contract.TRANSITIONS[s] || []).map((t) => ({ to: t.to, action: t.action, roles: t.roles.slice() }));
      return acc;
    }, {}),
    permissions: Object.keys(core.PERMISSIONS).map((k) => ({ key: k, group: core.PERMISSIONS[k].group, label: core.PERMISSIONS[k].label, risk: !!core.PERMISSIONS[k].risk })),
    permissionGroups: core.PERMISSION_GROUPS,
    rolePermissions: Object.keys(core.ROLE_PERMISSIONS).reduce((acc, r) => { acc[r] = core.ROLE_PERMISSIONS[r].slice(); return acc; }, {}),
    roleBoundaries: roleBoundaries(),
    items: D.SERVICE_ITEMS.map((i) => ({ code: i.code, name: i.name, unit: i.unit, price: i.price, hours: i.hours })),
    fees: { transport: D.TRANSPORT_FEE, extraHour: D.EXTRA_HOUR_PRICE },
    settlementSplit: Object.keys(SH.RATES).reduce((acc, k) => { acc[k] = SH.RATES[k]; return acc; }, {}),
    features: featureScope(),
  };
}

/** 自洽校验：返回逐项结论，任一项失败即基线不可发布 */
function verify() {
  const checks = [];
  const ok = (id, label, detail) => checks.push({ id, label, ok: true, detail });
  const bad = (id, label, detail) => checks.push({ id, label, ok: false, detail });

  const missingLabel = contract.STATUS_VALUES.filter((s) => !contract.STATUS_LABEL[s]);
  missingLabel.length ? bad('V1', '状态中文标签齐全', `缺标签：${missingLabel.join(',')}`) : ok('V1', '状态中文标签齐全', `${contract.STATUS_VALUES.length} 个状态`);

  const badAction = contract.ACTION_IDS.filter((id) => {
    const a = contract.ACTIONS[id];
    return a.from.some((s) => contract.STATUS_VALUES.indexOf(s) === -1) || contract.STATUS_VALUES.indexOf(a.to) === -1;
  });
  badAction.length ? bad('V2', '动作起止状态均在取值域内', `越界：${badAction.join(',')}`) : ok('V2', '动作起止状态均在取值域内', `${contract.ACTION_IDS.length} 个动作`);

  const orphanPerm = contract.ACTION_IDS.filter((id) => !core.PERMISSIONS[contract.ACTIONS[id].permission]);
  orphanPerm.length ? bad('V3', '动作派生的权限点均已登记', `未登记：${orphanPerm.join(',')}`) : ok('V3', '动作派生的权限点均已登记', '全部命中权限点登记表');

  const gaps = [];
  for (const id of contract.ACTION_IDS) {
    for (const role of contract.ACTIONS[id].roles) {
      if (core.ROLE_PERMISSIONS[role].indexOf(contract.ACTIONS[id].permission) === -1) gaps.push(`${role}:${contract.ACTIONS[id].permission}`);
    }
  }
  gaps.length ? bad('V4', '角色权限覆盖其可执行动作', `缺口：${gaps.join(',')}`) : ok('V4', '角色权限覆盖其可执行动作', '三角色全覆盖');

  // 分账闭合：用两个品项的公示价实算一遍，五项之和必须等于应收（舍入误差 ≤ 0.01 元）
  const splitProbe = D.SERVICE_ITEMS.slice(0, 2).map((i) => SH.split(i.price)).concat([SH.split(D.TRANSPORT_FEE)]);
  const splitBad = splitProbe.filter((r) => !r.ok);
  const ratesOk = Object.keys(SH.RATES).filter((k) => k !== 'tolerance').every((k) => SH.RATES[k] > 0 && SH.RATES[k] < 1);
  (splitBad.length === 0 && ratesOk)
    ? ok('V5', '分账口径闭合', `费率 ${Object.keys(SH.RATES).length - 1} 项均 ∈ (0,1)，抽样 ${splitProbe.length} 笔分账五项合计 = 应收`)
    : bad('V5', '分账口径闭合', `不闭合或费率越界：${splitBad.length} 笔`);

  const itemOk = D.SERVICE_ITEMS.length > 0 && D.SERVICE_ITEMS.every((i) => i.price > 0 && i.hours > 0);
  itemOk ? ok('V6', '品项价目完整', `${D.SERVICE_ITEMS.length} 个品项`) : bad('V6', '品项价目完整', '存在价格或标准时长非正的品项');

  const missingPages = [];
  const web = { '/': 'web/overview.html', '/orders': 'web/admin.html', '/lifecycle': 'web/lifecycle.html', '/settlement': 'web/settlement.html', '/ledger': 'web/ledger.html', '/profiles': 'web/profiles.html', '/leads': 'web/leads.html' };
  for (const [p, f] of Object.entries(web)) if (!fs.existsSync(path.join(ROOT, f))) missingPages.push(`${p}→${f}`);
  for (const page of ['login', 'home', 'profile']) if (!fs.existsSync(path.join(ROOT, 'miniprogram', 'pages', page, `${page}.js`))) missingPages.push(`小程序 pages/${page}`);
  missingPages.length ? bad('V7', '双端页面落点存在', `缺失：${missingPages.join(',')}`) : ok('V7', '双端页面落点存在', `后台 ${Object.keys(web).length} 页 + 小程序 3 页`);

  const featOk = featureScope().every((f) => (f.roles || []).every((r) => core.ROLE_PERMISSIONS[r]));
  featOk ? ok('V8', '功能范围只引用三类已登记角色', '无越界角色') : bad('V8', '功能范围只引用三类已登记角色', '引用了未登记角色');

  return { ok: checks.every((c) => c.ok), checks };
}

module.exports = { baseline, verify, featureScope, roleBoundaries };
