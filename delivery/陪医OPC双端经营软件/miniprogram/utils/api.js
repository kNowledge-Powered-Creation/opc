// 双端同源接口客户端：动作提交统一走 POST /api/actions，
// 回执 notice.tone 直接决定动作端按钮与提示条样式（success / warning / error）。
const app = getApp();

function request(method, path, body) {
  const base = app.globalData.base;
  const token = app.globalData.token;
  return new Promise((resolve, reject) => {
    wx.request({
      url: base + path,
      method,
      data: body,
      header: { Authorization: 'Bearer ' + token },
      success(res) {
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        if (ok) resolve(res.data);
        else reject(res.data || { code: 'HTTP_' + res.statusCode, error: '请求失败' });
      },
      fail(err) {
        // 网络失败：不改变本地状态，提示可重试（动作编号不变，重试不会重复落库）
        reject({ code: 'NETWORK', error: '网络不通，请检查后重试', raw: err });
      },
    });
  });
}

function newActionId(prefix) {
  return (prefix || 'A') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function login(username, password) {
  return new Promise((resolve, reject) => {
    wx.request({
      url: app.globalData.base + '/api/auth/login',
      method: 'POST',
      data: { username, password },
      header: { 'Content-Type': 'application/json' },
      success(res) {
        if (res.statusCode === 200 && res.data && res.data.token) resolve(res.data);
        else reject(res.data || { error: '登录失败' });
      },
      fail(err) { reject({ code: 'NETWORK', error: '网络不通，请检查后重试', raw: err }); },
    });
  });
}

module.exports = { request, newActionId, login };
