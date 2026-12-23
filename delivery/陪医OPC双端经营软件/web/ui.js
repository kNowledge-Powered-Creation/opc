/**
 * 管理后台公共脚本（登录态、接口调用、导航、格式化）。
 * 五个视图页共用同一份：会话令牌、接口前缀、响应处理、金额与时间格式、导航高亮。
 * 小程序端不引用本文件（它用 wx.request），但字段名与接口完全一致。
 */
(function (global) {
  'use strict';

  var TOKEN_KEY = 'opc_token';
  var USER_KEY = 'opc_user';
  var BASE = /^https?:$/.test(location.protocol) ? '' : 'http://127.0.0.1:8787';
  var LOGIN = BASE + '/login';

  var STATUS_LABEL = {
    CREATED: '已下单', ASSIGNED: '已派单', ACCEPTED: '已接单', IN_SERVICE: '陪诊中',
    COMPLETED: '已完成', PAID: '已收款', SETTLED: '已结清', CANCELLED: '已取消',
  };

  var NAV = [
    { key: 'overview', href: '/', label: '经营总览' },
    { key: 'orders', href: '/orders', label: '订单/派单' },
    { key: 'profiles', href: '/profiles', label: '客户档案' },
    { key: 'leads', href: '/leads', label: '获客' },
    { key: 'settlement', href: '/settlement', label: '结算收费' },
    { key: 'lifecycle', href: '/lifecycle', label: '订单生命周期' },
    { key: 'stats', href: '/stats', label: '数据统计' },
    { key: 'ledger', href: '/ledger', label: '账目审计' },
  ];

  function token() { return localStorage.getItem(TOKEN_KEY) || ''; }
  function user() {
    try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch (e) { return null; }
  }
  function saveSession(t, u) {
    localStorage.setItem(TOKEN_KEY, t);
    localStorage.setItem(USER_KEY, JSON.stringify(u));
  }
  function clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  }

  /** 未登录直接跳登录页（保留目标地址以便登录后跳回） */
  function requireLogin() {
    if (!token()) {
      location.replace(LOGIN + '?next=' + encodeURIComponent(location.pathname + location.search));
      return false;
    }
    return true;
  }

  function api(method, path, body) {
    var headers = {};
    var t = token();
    if (t) headers.Authorization = 'Bearer ' + t;
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(BASE + path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) {
        return r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; })
          .then(function (j) { return { status: r.status, ok: r.ok, body: j }; });
      })
      .then(function (res) {
        if (res.status === 401) {
          clearSession();
          location.replace(LOGIN + '?next=' + encodeURIComponent(location.pathname + location.search));
        }
        return res;
      });
  }

  function yuan(cents) { return (Number(cents || 0) / 100).toFixed(2); }
  function fmt(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    var p = function (n) { return String(n).padStart(2, '0'); };
    return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function fmtDay(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pill(status) { return '<span class="pill ' + esc(status) + '">' + esc(STATUS_LABEL[status] || status) + '</span>'; }
  function actionId(prefix) {
    return (prefix || 'W') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  /** 渲染顶部导航（当前页高亮），并把当前账号与退出按钮放到右侧 */
  function renderNav(container, activeKey) {
    var u = user() || {};
    var html = '<h1>陪医 OPC 管理后台</h1><nav class="nav">';
    for (var i = 0; i < NAV.length; i++) {
      var item = NAV[i];
      html += '<a href="' + item.href + '"' + (item.key === activeKey ? ' class="on"' : '') + '>' + item.label + '</a>';
    }
    html += '</nav>';
    html += '<span class="me">' + esc(u.displayName || u.userId || '未登录') + ' · ' + esc(u.roleLabel || u.role || '') + '</span>';
    html += '<button class="link" id="btnLogout">退出</button>';
    html += '<span class="conn"><span id="connDot" class="dot"></span><span id="connText">连接中</span></span>';
    container.innerHTML = html;
    var btn = document.getElementById('btnLogout');
    if (btn) btn.onclick = function () {
      api('POST', '/api/auth/logout', {}).finally(function () { clearSession(); location.replace(LOGIN); });
    };
    if (u.role && u.role !== 'opc') {
      document.body.classList.add('role-' + u.role);
    }
  }

  global.UI = {
    BASE: BASE, LOGIN: LOGIN, NAV: NAV, STATUS_LABEL: STATUS_LABEL,
    token: token, user: user, saveSession: saveSession, clearSession: clearSession, requireLogin: requireLogin,
    api: api, yuan: yuan, fmt: fmt, fmtDay: fmtDay, esc: esc, pill: pill, actionId: actionId, renderNav: renderNav,
  };
})(window);
