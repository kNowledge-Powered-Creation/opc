'use strict';
/**
 * 服务端身份解包与鉴权中间件（Web 管理后台 / 小程序共用同一份实现）。
 *
 * 令牌由账号服务以 HMAC-SHA256 签发，载荷 {sub, role, exp}；权限一律由角色实时推导，
 * 不信任客户端回传的权限列表（防止前端伪造超权）。
 *
 * 与状态机的衔接：guardTransition() 是状态变更写库前的唯一门禁，先判权、再判归属、
 * 最后判状态机；三者任一不通过则拒绝并返回用户可读原因，数据不发生任何变更。
 */
const crypto = require('crypto');
const core = require('./rbac-core');
const contract = require('../contract/status-contract');

const TOKEN_TTL_SEC = 12 * 3600;
const CLOCK_SKEW_SEC = 60;

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64url(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  return Buffer.from(s + pad, 'base64');
}

function sign(secret, data) {
  return b64url(crypto.createHmac('sha256', secret).update(data).digest());
}

/** 账号服务侧：签发令牌 */
function issueToken(secret, profile, ttlSec) {
  const now = Math.floor(Date.now() / 1000);
  const ttl = Number.isFinite(ttlSec) ? ttlSec : TOKEN_TTL_SEC;
  const payload = {
    sub: profile.userId,
    role: core.normalizeRole(profile.role),
    name: profile.displayName || '',
    tenant: profile.tenantId || 'opc-default',
    iat: now,
    exp: now + ttl,
    jti: crypto.randomBytes(8).toString('hex')
  };
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  return head + '.' + body + '.' + sign(secret, head + '.' + body);
}

/**
 * 校验令牌并还原身份对象 {userId, role, permissions, displayName, ...}
 * @returns {Promise<{ok:true, identity:object}|{ok:false, reason:string}>}
 */
async function decodeToken(secret, token, opts) {
  const o = opts || {};
  if (!token || typeof token !== 'string') return { ok: false, reason: 'missing_token' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_token' };
  if (!secret) return { ok: false, reason: 'server_misconfigured' };
  const expected = sign(secret, parts[0] + '.' + parts[1]);
  const a = Buffer.from(expected);
  const b = Buffer.from(parts[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'bad_signature' };
  }
  let head;
  let payload;
  try {
    head = JSON.parse(unb64url(parts[0]).toString('utf8'));
    payload = JSON.parse(unb64url(parts[1]).toString('utf8'));
  } catch (e) {
    return { ok: false, reason: 'malformed_token' };
  }
  if (!head || head.alg !== 'HS256') return { ok: false, reason: 'bad_alg' };
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SEC < now) {
    return { ok: false, reason: 'token_expired' };
  }
  if (typeof payload.iat === 'number' && payload.iat - CLOCK_SKEW_SEC > now) {
    return { ok: false, reason: 'token_not_yet_valid' };
  }
  if (!core.roleExists(payload.role)) return { ok: false, reason: 'unknown_role' };
  if (typeof payload.sub !== 'string' || !payload.sub) return { ok: false, reason: 'missing_subject' };
  if (o.revoked && typeof o.revoked.has === 'function' && o.revoked.has(payload.jti)) {
    return { ok: false, reason: 'token_revoked' };
  }
  return {
    ok: true,
    identity: {
      userId: payload.sub,
      role: core.normalizeRole(payload.role),
      displayName: payload.name || '',
      tenantId: payload.tenant,
      permissions: core.permissionsOf(payload.role),
      tokenId: payload.jti,
      expiresAt: payload.exp
    }
  };
}

/** 只读身份判权（前端据同一规则显隐按钮） */
function checkPermission(identity, action) {
  return core.checkPermission(identity, action);
}

/**
 * 状态变更卫兵：写库之前调用。
 * 顺序：动作存在 → 角色被授予该动作权限点 → 起始状态允许该动作 → 目标状态属于合法流转 → 归属校验。
 * 通过返回 {ok:true, action, from, to}；拒绝返回 {ok:false, reason, message}。
 *
 * @param {object} identity 当前会话身份
 * @param {object} order    库内订单（status、customerId、escortId）
 * @param {string|object} actionOrTarget 动作编号（accept/start/...）或目标状态（ACCEPTED/...）
 */
function guardTransition(identity, order, actionOrTarget) {
  if (!order || typeof order !== 'object') {
    return { ok: false, reason: 'no_resource', message: core.deniedReasonText('no_resource') };
  }
  const actionId = contract.ACTIONS[actionOrTarget]
    ? actionOrTarget
    : contract.ACTION_BY_TARGET[actionOrTarget];
  if (!actionId) {
    return { ok: false, reason: 'unknown_action', message: '操作不存在，请刷新页面' };
  }
  const act = contract.ACTIONS[actionId];
  const role = core.normalizeRole(identity && identity.role);

  // 1) 角色上限：该动作是否允许此角色（先于状态判断，避免越权者据错误码探测订单状态）
  if (act.roles.indexOf(role) === -1) {
    return { ok: false, reason: 'role_not_granted', message: '当前角色无此操作权限', action: actionId };
  }
  // 2) 权限点
  const perm = core.checkPermission(identity, act.permission);
  if (!perm.allowed) {
    return { ok: false, reason: perm.reason, message: core.deniedReasonText(perm.reason), action: actionId };
  }
  // 3) 状态机：起始状态 + 目标状态
  if (!contract.isStatus(order.status) || act.from.indexOf(order.status) === -1) {
    return {
      ok: false,
      reason: 'invalid_status',
      message: `当前为「${contract.label(order.status)}」，只有「${act.from.map(contract.label).join('或')}」可执行「${act.label}」`,
      action: actionId,
    };
  }
  if (!contract.reachable(order.status, act.to)) {
    return {
      ok: false,
      reason: 'not_transition',
      message: `订单状态不允许从「${contract.label(order.status)}」流转到「${contract.label(act.to)}」`,
      action: actionId,
    };
  }
  // 4) 归属：陪诊员只能操作派给自己的单；客户只能操作自己的单
  if (role === core.ROLES.ESCORT) {
    if (!order.escortId || order.escortId !== identity.userId) {
      return { ok: false, reason: 'not_assignee', message: '该订单未派给你，无法执行', action: actionId };
    }
  } else if (role === core.ROLES.CUSTOMER) {
    if (!order.customerId || order.customerId !== identity.userId) {
      return { ok: false, reason: 'not_owner_of_record', message: '该订单不属于你，无法执行', action: actionId };
    }
  }
  return { ok: true, action: actionId, from: order.status, to: act.to };
}

function toIdentityPayload(identity) {
  return core.identityPayload(identity);
}

function withPermissionCheck(identity, action, fn) {
  const r = core.checkPermission(identity, action);
  if (!r.allowed) {
    const err = new Error(core.deniedReasonText(r.reason));
    err.code = 'RBAC_DENIED';
    err.reason = r.reason;
    err.action = action;
    throw err;
  }
  return fn();
}

function headerToken(req) {
  const h = req && (req.headers && (req.headers.authorization || req.headers.Authorization));
  if (!h || typeof h !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1] : '';
}

/**
 * 统一鉴权中间件：解包令牌得到身份，按 all/any 声明预判，拒绝一律 401/403。
 * @param {string} secret
 */
function createAuthMiddleware(secret, options) {
  const o = options || {};
  return async function authGuard(req, res, next, need) {
    const token = headerToken(req) || (req.query && req.query.token) || (req.body && req.body.token) || '';
    const decoded = await decodeToken(secret, token, { revoked: o.revoked });
    if (!decoded.ok) {
      sendJson(res, 401, { error: 'unauthorized', reason: decoded.reason });
      return false;
    }
    req.identity = decoded.identity;
    const spec = need || o.defaultNeed || null;
    if (spec) {
      const all = Array.isArray(spec.all) ? spec.all : [];
      const any = Array.isArray(spec.any) ? spec.any : [];
      for (let i = 0; i < all.length; i += 1) {
        const r = core.checkPermission(req.identity, all[i]);
        if (!r.allowed) {
          sendJson(res, 403, {
            error: 'forbidden', action: all[i], reason: r.reason,
            message: core.deniedReasonText(r.reason)
          });
          return false;
        }
      }
      if (any.length) {
        const ok = any.some((a) => core.checkPermission(req.identity, a).allowed);
        if (!ok) {
          sendJson(res, 403, { error: 'forbidden', any: any, message: '当前角色无此操作权限' });
          return false;
        }
      }
    }
    if (typeof next === 'function') next();
    return true;
  };
}

function sendJson(res, status, obj) {
  if (!res || typeof res !== 'object') return;
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    res.status(status).json(obj);
    return;
  }
  res.statusCode = status;
  if (typeof res.end === 'function') res.end(JSON.stringify(obj));
}

module.exports = {
  TOKEN_TTL_SEC,
  issueToken,
  decodeToken,
  checkPermission,
  guardTransition,
  toIdentityPayload,
  withPermissionCheck,
  createAuthMiddleware
};
