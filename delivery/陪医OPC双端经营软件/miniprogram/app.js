// 小程序端全局：接口域名留空则由开发者工具「不校验合法域名」联调；上线前在此填已备案的 https 业务域名
App({
  globalData: {
    base: '',
    token: '',
    role: '',
    uid: '',
  },
  onLaunch() {
    const saved = wx.getStorageSync('auth') || {};
    Object.assign(this.globalData, saved);
  },
  saveAuth(token, role, uid) {
    this.globalData.token = token;
    this.globalData.role = role;
    this.globalData.uid = uid;
    wx.setStorageSync('auth', { token, role, uid });
  },
});
