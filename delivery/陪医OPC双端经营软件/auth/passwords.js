'use strict';
/**
 * 账号校验（服务端唯一入口）。
 *
 * Web 管理后台与小程序登录同一账号体系：手机号或工号 + 密码 → 会话令牌（auth/rbac-server.js 签发）。
 * 令牌载荷只放 sub / role / exp，权限由 auth/rbac-core.js 按角色实时推导，客户端回传的任何权限一律不采信。
 *
 * 当前账号库为内存演示库（单人公司 1 个经营者 + 若干陪诊员 + 客户），账号清单见 backend/src/repos.js 的 ACCOUNTS。
 * 正式接入：把 verify() 换成微信 code2session + 后台账号表，其余判权逻辑不变。
 */
const crypto = require('crypto');

function hash(password, salt) {
  return crypto.createHash('sha256').update(salt + ':' + password).digest('hex');
}

function makeAccount(row) {
  return {
    userId: row.userId,
    role: row.role,
    displayName: row.displayName,
    salt: row.salt,
    password: hash(row.password, row.salt),
  };
}

/**
 * 校验账号密码。
 * @returns {{ok:true, account:object}|{ok:false, reason:string}}
 */
function verify(accounts, username, password) {
  const u = String(username || '').trim();
  const p = String(password || '');
  if (!u || !p) return { ok: false, reason: '请输入账号与密码' };
  const acc = (accounts || []).find((a) => a.userId === u || (a.aliases || []).indexOf(u) !== -1);
  if (!acc) return { ok: false, reason: '账号或密码错误' };
  if (hash(p, acc.salt) !== acc.password) return { ok: false, reason: '账号或密码错误' };
  return { ok: true, account: acc };
}

module.exports = { hash, makeAccount, verify };
