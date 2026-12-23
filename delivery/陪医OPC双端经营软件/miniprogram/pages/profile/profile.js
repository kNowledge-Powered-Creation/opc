const app = getApp();
const { request, newActionId } = require('../../utils/api');

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 我的资料（客户）：与后台「客户档案」视图读同一份档案、同一接口。
 * 客户在此改的是本人联系方式与服务备注，经营者后台立即看到（同一 version 递增，冲突 409 提示重读）。
 */
Page({
  data: {
    loaded: false,
    error: '',
    profile: null,
    stateLabel: '',
    orders: [],
    visits: [],
    editing: false,
    draft: { phone: '', address: '', note: '', hospitals: '', chronic: '' },
    busy: false,
  },

  onLoad() {
    if (!app.globalData.token) {
      wx.redirectTo({ url: '/pages/login/login' });
      return;
    }
    this.load();
  },

  load() {
    request('GET', '/api/profiles/self')
      .then((r) => {
        const p = r.profile;
        const d = p.data;
        this.setData({
          loaded: true,
          error: '',
          profile: {
            id: p.id,
            version: p.version,
            name: d.name,
            phone: d.phone,
            relation: d.relation,
            address: d.address,
            channel: d.channel,
            note: d.note,
            patientName: d.patientName,
            patientGender: d.patientGender,
            patientBirthYear: d.patientBirthYear,
            mobility: d.mobility,
            hospitals: (d.hospitals || []).join('、'),
            chronic: d.chronic,
            payMode: d.payMode,
            stats: d.stats,
            updatedText: fmtTime(p.updatedAt),
          },
          stateLabel: p.stateLabel,
          orders: (p.orders || []).map((o) => Object.assign({}, o, {
            appointmentText: fmtTime(o.appointmentAt),
            receivableText: Number(o.receivableYuan).toFixed(2),
            paidText: Number(o.paidYuan).toFixed(2),
          })),
          visits: (p.visits || []).map((v) => Object.assign({}, v, {
            percent: v.progress.percent,
            stateText: v.progress.stateLabel,
            doneText: v.progress.doneNodes.length + ' 个节点已留痕',
            missingText: v.progress.missing.length ? '待补：' + v.progress.missing.map((m) => m.label).join('、') : '必录节点已齐',
          })),
          editing: false,
        });
      })
      .catch((e) => this.setData({ loaded: true, error: (e && e.error) || '档案加载失败' }));
  },

  startEdit() {
    const p = this.data.profile;
    if (!p) return;
    this.setData({
      editing: true,
      draft: { phone: p.phone, address: p.address, note: p.note, hospitals: p.hospitals, chronic: p.chronic },
    });
  },

  onDraft(e) {
    this.setData({ ['draft.' + e.currentTarget.dataset.field]: e.detail.value });
  },

  cancelEdit() {
    this.setData({ editing: false });
  },

  save() {
    if (this.data.busy || !this.data.profile) return;
    const d = this.data.draft;
    const payload = {
      phone: d.phone,
      address: d.address,
      note: d.note,
      chronic: d.chronic,
      hospitals: d.hospitals ? d.hospitals.split(/[、,，]/).map((x) => x.trim()).filter(Boolean) : [],
    };
    this.setData({ busy: true });
    request('POST', `/api/profiles/${this.data.profile.id}/update`, { version: this.data.profile.version, payload })
      .then(() => {
        wx.showToast({ title: '已保存，经营者后台即时可见', icon: 'none' });
        this.setData({ busy: false });
        this.load();
      })
      .catch((e) => {
        this.setData({ busy: false });
        wx.showToast({ title: (e && e.error) || '保存失败', icon: 'none' });
        if (e && e.code === 'CONFLICT') this.load();
      });
  },

  back() {
    wx.navigateBack({ delta: 1 });
  },
});
