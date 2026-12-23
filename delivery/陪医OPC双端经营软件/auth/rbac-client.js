'use strict';
/**
 * 前端身份与按钮显隐层（Web 管理后台 Vue/React 与微信小程序共用）。
 * 直接引用 rbac-core.js——双端与后端的权限判据来自同一文件，不存在第二套规则。
 *
 * 小程序用法（在页面 js 中）：
 *   const { createAuthClient } = require('../../auth/rbac-client.js');
 *   const auth = createAuthClient({ tokenKey: 'banyi_token', request: wx.request });
 *   const visible = auth.buttons(['order.assign', 'order.transition.cancelled']);
 */
const core = require('./rbac-core');

function createAuthClient(cfg) {
  const conf = cfg || {};
  const tokenKey = conf.tokenKey || 'banyi_token';
  const storage = conf.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  const listener = conf.request || null;
  let current = null;

  function readToken() {
    if (conf.token) return conf.token;
    if (!storage) return '';
    try {
      return storage.getItem(tokenKey) || '';
    } catch (e) {
      return '';
    }
  }

  function saveToken(token) {
    if (!storage) return;
    try {
      if (token) storage.setItem(tokenKey, token);
      else storage.removeItem(tokenKey);
    } catch (e) { /* 存储不可用时静默跳过，请求仍带内存令牌 */ }
  }

  async function request(method, path, body) {
    if (typeof listener !== 'function') throw new Error('auth_client_requires_transport');
    const url = (conf.baseUrl || '') + path;
    const header = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + readToken() };
    const res = await listener({ url, method, data: body, header });
    const status = res && (res.status || res.statusCode);
    const data = (res && res.data) || {};
    const out = Object.assign({ httpStatus: status }, data);
    if (status === 401) {
      current = null;
      saveToken('');
      out.error = out.error || 'unauthorized';
      throw out;
    }
    if (status === 403) {
      out.error = 'forbidden';
      throw out;
    }
    return out;
  }

  /** 登录：返回 {role, userId, displayName, permissions, buttons} */
  async function login(username, password) {
    const res = await request('POST', '/api/auth/login', { username, password });
    if (res && res.token) {
      saveToken(res.token);
      current = {
        userId: res.user.userId,
        role: res.user.role,
        displayName: res.user.displayName,
        permissions: res.user.permissions.slice()
      };
    }
    return res;
  }

  async function fetchMe() {
    const res = await request('GET', '/api/auth/me');
    current = {
      userId: res.user.userId,
      role: res.user.role,
      displayName: res.user.displayName,
      permissions: res.user.permissions.slice()
    };
    return res;
  }

  function logout() {
    current = null;
    saveToken('');
  }

  function identity() {
    return current;
  }

  function can(action) {
    return core.can(current, action);
  }

  /** 返回动作→是否可见的字典，页面模板直接绑定 */
  function buttons(actions) {
    const out = {};
    (actions || []).forEach((a) => { out[a] = can(a); });
    return out;
  }

  function denyText(reason) {
    return core.deniedReasonText(reason);
  }

  return {
    login, fetchMe, logout, identity, can, buttons,
    permissions: () => (current ? current.permissions.slice() : []),
    actionLabel: (a) => (core.PERMISSIONS[a] ? core.PERMISSIONS[a].label : a),
    denyText
  };
}

module.exports = { createAuthClient };