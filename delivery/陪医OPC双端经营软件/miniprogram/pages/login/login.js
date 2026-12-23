const app = getApp();
const { login } = require('../../utils/api');

Page({
  data: { username: '', password: '', busy: false, error: '' },

  onInput(e) {
    this.setData({ [e.currentTarget.dataset.field]: e.detail.value });
  },

  /** 微信登录态 → 业务会话：正式环境由 wx.login 的 code 换会话，此处直连账号服务 */
  submit() {
    if (this.data.busy) return;
    this.setData({ busy: true, error: '' });
    login(this.data.username.trim(), this.data.password)
      .then((r) => {
        app.saveAuth(r.token, r.user.role, r.user.userId);
        wx.redirectTo({ url: '/pages/home/home' });
      })
      .catch((e) => this.setData({ busy: false, error: e.error || '登录失败' }));
  },
});
