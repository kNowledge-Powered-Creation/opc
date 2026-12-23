const app = getApp();
const EventStreamClient = require('../../utils/stream');
const { request, newActionId } = require('../../utils/api');

const ROLE_LABEL = { escort: '陪诊员端', customer: '客户下单端', opc: '经营者端' };
const CHANNELS = ['社区推广', '老客转介', '线上留资', '陪诊员自带', '自有'];

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function yuan(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

/**
 * 统一实体视图 → 页面展示字段。
 * 页面只做展示字段映射与动作按钮渲染，状态名、动作名、金额一律来自服务端（不在此处另算）。
 */
function decorate(o, items) {
  const itemMap = {};
  (items || []).forEach((i) => { itemMap[i.code] = i; });
  const settle = o.settlement || null;
  return Object.assign({}, o, {
    orderNo: o.data.orderNo,
    statusLabel: o.statusLabel,
    appointmentAtText: fmtTime(o.data.appointmentAt),
    itemsText: (o.data.items || []).map((i) => (itemMap[i.code] ? itemMap[i.code].name : i.code)).join('、'),
    hospital: o.data.hospital,
    customerName: o.data.customerName,
    escortName: o.data.escortName,
    receivableText: yuan(o.data.charges && o.data.charges.subtotal),
    paidText: o.data.payment ? yuan(o.data.payment.paid) : '',
    settle: settle ? {
      receivableText: yuan(settle.receivable),
      paidText: yuan(settle.paid),
      diffText: yuan(settle.diff),
      label: settle.ledgerLabel,
      ok: settle.ledgerState === 'BALANCED',
    } : null,
    // 当前步骤：从时间线取最后一个动作的中文说明，让两端对「这一单现在在哪一步」看到同一句话
    lastStep: (o.timeline && o.timeline.length) ? o.timeline[o.timeline.length - 1].label : '已下单',
    lastStepAt: (o.timeline && o.timeline.length) ? fmtTime(o.timeline[o.timeline.length - 1].at) : '',
  });
}

Page({
  data: {
    role: '', uid: '', roleLabel: '',
    connState: 'connecting', connText: '连接中',
    orders: [], items: [], escorts: [], loaded: false, busy: false,
    notice: null, noticeAtText: '',
    channels: CHANNELS,
    recordNodes: [], rec: { open: false, orderId: '', orderNo: '', percent: 0, stateLabel: '', missingText: '', timeline: [] },
    life: { lifeOpen: false, orderId: '', orderNo: '', totalText: '', segments: [], next: [], stallText: '' },
    ordersMeta: { total: 0, receivable: '0.00', paid: '0.00', diff: '0.00', unbalanced: 0 },
    summary: null,
    form: {
      itemCode: 'HALF_DAY', itemName: '院内陪同·半天（4 小时）', price: '260.00',
      appointmentAt: '', customerName: '', customerPhone: '', channel: '社区推广', hospital: '市第一人民医院',
      escortId: '',
    },
  },

  onLoad() {
    const { token, role, uid } = app.globalData;
    if (!token) {
      wx.redirectTo({ url: '/pages/login/login' });
      return;
    }
    const d = new Date(Date.now() + 24 * 3600 * 1000);
    d.setHours(9, 0, 0, 0);
    this.setData({
      role,
      uid,
      roleLabel: ROLE_LABEL[role] || role,
      'form.appointmentAt': d.toISOString(),
    });
    this.loadMeta().then(() => this.loadOrders());
    this.startStream();
    if (role === 'opc') this.loadSummary();
    wx.onNetworkStatusChange((res) => {
      if (res.isConnected && this.stream && this.data.connState !== 'open') {
        this.stream.attempt = 0;
        this.stream.open();
      }
    });
  },

  onShow() {
    // 页面回到前台：以列表接口为准做一次校正（长连接在后台可能已断）
    if (app.globalData.token) this.loadOrders();
  },

  onUnload() {
    if (this.stream) this.stream.close();
  },

  loadMeta() {
    return request('GET', '/api/meta').then((m) => {
      this.setData({ items: m.items, escorts: m.escorts, recordNodes: m.recordNodes || [] });
      const list = this.data.items;
      const first = (list.find((i) => i.code === 'HALF_DAY') || list[0]);
      const patch = {};
      if (this.data.role === 'customer' && first) {
        patch['form.itemCode'] = first.code;
        patch['form.itemName'] = first.name;
        patch['form.price'] = Number(first.price).toFixed(2);
      }
      if (this.data.role === 'opc') {
        const e = (m.escorts || []).find((x) => x.certified);
        if (e) patch['form.escortId'] = e.id;
      }
      if (Object.keys(patch).length) this.setData(patch);
    }).catch(() => {});
  },

  loadOrders() {
    // 生命周期台账（与后台「订单生命周期」页同一接口、同一判定）：单笔轨迹与卡单提示按订单挂到卡片上
    const lifeReq = request('GET', '/api/orders/lifecycle').catch(() => null);
    return Promise.all([request('GET', '/api/orders'), lifeReq]).then(([r, lr]) => {
      const life = {};
      ((lr && lr.rows) || []).forEach((row) => {
        life[row.id] = {
          stallText: row.stalled ? (row.stallHint || '已停滞，等待' + (row.nextOwnerLabel || '相关人员') + '推进') : '',
          nextText: Array.isArray(row.nextSteps) && row.nextSteps.length ? row.nextSteps.map((n) => n.label).join(' / ') : '',
          elapsedText: row.sinceMs ? (Math.floor(row.sinceMs / 60000) + ' 分钟') : '',
        };
      });
      const orders = r.orders.map((o) => {
        const d = decorate(o, this.data.items);
        const L2 = life[o.id];
        d.life = L2 || null;
        d.lifeText = L2 ? ('已停留 ' + L2.elapsedText + (L2.nextText ? ' · 下一步 ' + L2.nextText : '')) : '';
        d.stallText = L2 ? L2.stallText : '';
        return d;
      });
      let receivable = 0;
      let paid = 0;
      let diff = 0;
      let unbalanced = 0;
      orders.forEach((o) => {
        if (!o.settle) return;
        receivable += Number(o.settle.receivableText);
        paid += Number(o.settle.paidText);
        diff += Number(o.settle.diffText);
        if (!o.settle.ok) unbalanced += 1;
      });
      this.setData({
        orders,
        loaded: true,
        ordersMeta: {
          total: orders.length,
          receivable: receivable.toFixed(2),
          paid: paid.toFixed(2),
          diff: diff.toFixed(2),
          unbalanced,
        },
      });
    }).catch((e) => this.showNotice({ tone: 'error', text: '订单加载失败：' + (e.error || '') }));
  },

  /** 经营者端：经营摘要（与后台经营总览同值，接口为同一装配结果） */
  loadSummary() {
    request('GET', '/api/stats/mini?period=30d').then((r) => this.setData({ summary: r.summary })).catch(() => {});
  },

  startStream() {
    const self = this;
    this.stream = new EventStreamClient({
      base: app.globalData.base,
      token: app.globalData.token,
      onState: (s) => {
        self.setData({
          connState: s.state,
          connText: s.state === 'open' ? '实时同步中' : s.state === 'reconnecting' ? `重连中（第 ${s.attempt} 次）` : '连接中',
        });
      },
      onEvent: (ev) => self.onRemoteEvent(ev),
      onReset: () => { self.loadOrders(); if (self.data.role === 'opc') self.loadSummary(); },
    });
    this.stream.open();
  },

  /** 过程留痕：展开/收起某单的过程时间线（只读，回传给客户/经营者） */
  openRecords(e) {
    const id = e.currentTarget.dataset.order;
    const expand = !(this.data.rec.open && this.data.rec.orderId === id);
    this.loadRecords(id, expand);
  },

  /** 拉取过程时间线；expand=false 表示仅刷新已展开的那一单 */
  loadRecords(id, expand) {
    const self = this;
    request('GET', '/api/orders/' + id + '/records').then((r) => {
      const missing = (r.progress.missing || []).map((m) => m.label);
      this.setData({
        rec: {
          open: expand === undefined ? (self.data.rec.open && self.data.rec.orderId === id) : expand,
          orderId: id,
          orderNo: r.orderNo,
          percent: r.progress.percent,
          stateLabel: r.progress.stateLabel,
          missingText: missing.length ? '待补：' + missing.join('、') : '必录节点已齐',
          timeline: r.timeline.map((n) => Object.assign({}, n, { timeText: n.occurredAt ? fmtTime(n.occurredAt) : '未记录' })),
        },
      });
    }).catch((err) => wx.showToast({ title: (err && err.error) || '过程记录加载失败', icon: 'none' }));
  },

  /** 单笔生命周期：与后台同一接口，展示状态段、里程碑与下一步该谁做（双端同口径） */
  openLife(e) {
    const id = e.currentTarget.dataset.order;
    if (this.data.life.lifeOpen && this.data.life.orderId === id) {
      this.setData({ life: Object.assign({}, this.data.life, { lifeOpen: false }) });
      return;
    }
    request('GET', '/api/orders/' + id + '/lifecycle').then((r) => {
      const o = r.order || {};
      this.setData({
        life: {
          lifeOpen: true,
          orderId: id,
          orderNo: o.orderNo || '',
          totalText: o.totalMs ? (Math.round(o.totalMs / 60000) + ' 分钟') : '进行中',
          segments: (o.segments || []).map((g) => ({
            label: g.statusLabel,
            enterText: fmtTime(g.enteredAt),
            durText: g.durationMs == null ? '' : Math.round(g.durationMs / 60000) + ' 分钟',
            open: g.open,
          })),
          next: (o.nextSteps || []).slice(0, 3).map((n) => n.label + '（' + (n.roleLabel || n.role) + '）'),
          stallText: o.stall && o.stall.stalled ? ('已停留 ' + Math.round(o.stall.sinceMs / 60000) + ' 分钟：' + (o.stall.hint || '')) : '',
        },
      });
    }).catch((err) => wx.showToast({ title: (err && err.error) || '轨迹加载失败', icon: 'none' }));
  },

  /** 陪诊员留痕：选择节点 → 填写留痕内容 → 提交（到院节点带定位） */
  recordNode(e) {
    const { order, node } = e.currentTarget.dataset;
    const def = this.data.recordNodes.find((n) => n.nodeType === node);
    if (!def) return;
    const send = (payload) => {
      request('POST', '/api/records', {
        actionId: newActionId('R'),
        orderId: order,
        nodeType: node,
        payload,
      }).then((r) => {
        wx.vibrateShort && wx.vibrateShort({ type: 'medium' });
        wx.showToast({ title: (r.notice && r.notice.text) || '已留痕', icon: 'none' });
        this.loadRecords(order, true);
      }).catch((err) => wx.showToast({ title: (err && err.error) || '留痕失败', icon: 'none' }));
    };
    if (def.needs.indexOf('location') !== -1 && def.needs.indexOf('content') === -1) {
      wx.getLocation({
        type: 'gcj02',
        success: (loc) => send({ content: '到院签到', location: { latitude: loc.latitude, longitude: loc.longitude } }),
        fail: () => wx.showToast({ title: '需要定位权限才能记录到院', icon: 'none' }),
      });
      return;
    }
    wx.showModal({
      title: def.label,
      editable: true,
      placeholderText: def.hint,
      success: (m) => {
        if (!m.confirm) return;
        const content = (m.content || '').trim();
        if (!content) return wx.showToast({ title: '留痕内容不能为空', icon: 'none' });
        send({ content });
      },
    });
  },

  /** 对端事件：只做状态更新与视觉反馈，不做任何写入 */
  onRemoteEvent(ev) {
    request('GET', '/api/orders/' + ev.orderId).then((r) => {
      const fresh = decorate(r.order, this.data.items);
      const rest = this.data.orders.filter((o) => o.id !== ev.orderId);
      const merged = [...rest, fresh].sort((a, b) => String(a.data.appointmentAt).localeCompare(String(b.data.appointmentAt)));
      this.setData({ orders: merged });
      wx.vibrateShort && wx.vibrateShort({ type: 'light' });
      this.loadOrders();
    }).catch(() => {});
    if (ev.summary) wx.showToast({ title: ev.summary, icon: 'none' });
    if (ev.type === 'visit_recorded' || ev.recordId) {
      const cur = this.data.rec;
      if (cur.open && cur.orderId === ev.orderId) this.loadRecords(ev.orderId, true);
    }
  },

  /** 客户下单：选择服务品项（显示价格）→ 顺延就诊时间 → 提交 */
  pickItem(e) {
    const code = e.currentTarget.dataset.code;
    const it = this.data.items.find((i) => i.code === code);
    if (!it) return;
    this.setData({ 'form.itemCode': it.code, 'form.itemName': it.name, 'form.price': Number(it.price).toFixed(2) });
  },

  pickChannel(e) {
    this.setData({ 'form.channel': this.data.channels[Number(e.detail.value)] });
  },

  pickEscort(e) {
    const list = (this.data.escorts || []).filter((x) => x.certified);
    const picked = list[Number(e.detail.value)];
    if (picked) this.setData({ 'form.escortId': picked.id });
  },

  onPhone(e) {
    this.setData({ 'form.customerPhone': e.detail.value });
  },

  pickTime() {
    const base = new Date(this.data.form.appointmentAt);
    const next = new Date(base.getTime() + 24 * 3600 * 1000);
    next.setHours(9, 0, 0, 0);
    this.setData({ 'form.appointmentAt': next.toISOString() });
    wx.showToast({ title: '已顺延一天（9:00）', icon: 'none' });
  },

  createOrder() {
    if (this.data.busy) return;
    const f = this.data.form;
    if (!f.customerPhone || !/^1\d{10}$/.test(f.customerPhone)) {
      return wx.showToast({ title: '请填写 11 位联系电话（便于陪诊员到场联系）', icon: 'none' });
    }
    this.setData({ busy: true });
    const payload = {
      customerName: f.customerName || '本人',
      customerPhone: f.customerPhone,
      appointmentAt: f.appointmentAt,
      hospital: f.hospital,
      items: [{ code: f.itemCode, qty: 1 }],
      channel: f.channel,
    };
    // 经营者代客建单时带 escortId：服务端建单落库后随即派单，陪诊员端即时收到「已派单」
    if (this.data.role === 'opc' && f.escortId) payload.escortId = f.escortId;
    request('POST', '/api/actions', { actionId: newActionId('C'), action: 'dispatch', payload })
      .then((r) => {
        this.showNotice(r.notice, r.order && r.order.id);
      })
      .catch((e) => {
        this.showNotice(e.notice || { tone: 'error', text: e.error || '下单失败' });
        this.setData({ busy: false });
      });
  },

  /** 动作按钮：带必填凭据的动作先收集（到院定位、结束小结），其余直接提交 */
  submit(e) {
    const { order, action } = e.currentTarget.dataset;
    const orderObj = this.data.orders.find((o) => o.id === order);
    if (!orderObj) return;
    if (action === 'start') {
      wx.getLocation({
        type: 'gcj02',
        success: (loc) => this.doSubmit(orderObj, action, { location: { latitude: loc.latitude, longitude: loc.longitude } }),
        fail: () => wx.showToast({ title: '需要定位权限才能签到', icon: 'none' }),
      });
      return;
    }
    if (action === 'complete') {
      wx.showModal({
        title: '填写陪诊小结',
        editable: true,
        placeholderText: '服务内容、医嘱转述、下次复诊时间',
        success: (m) => {
          if (!m.confirm) return;
          const summary = (m.content || '').trim();
          if (!summary) return wx.showToast({ title: '小结不能为空', icon: 'none' });
          this.doSubmit(orderObj, action, { summary });
        },
      });
      return;
    }
    if (action === 'dispatch') {
      const list = (this.data.escorts || []).filter((x) => x.certified);
      wx.showActionSheet({
        itemList: list.map((x) => `${x.id} ${x.name}`),
        success: (m) => {
          const pick = list[m.tapIndex];
          if (pick) this.doSubmit(orderObj, action, { escortId: pick.id });
        },
      });
      return;
    }
    if (action === 'reject') {
      wx.showModal({
        title: '无法接单',
        editable: true,
        placeholderText: '原因（如临时有约、距离过远）',
        success: (m) => {
          if (!m.confirm) return;
          const r = (m.content || '').trim();
          if (!r) return wx.showToast({ title: '需说明原因', icon: 'none' });
          this.doSubmit(orderObj, action, { rejectReason: r });
        },
      });
      return;
    }
    if (action === 'settle') {
      wx.showModal({
        title: `登记收款（应收 ¥${orderObj.receivableText}）`,
        editable: true,
        placeholderText: '实收金额（元），收款方式默认线下转账',
        success: (m) => {
          if (!m.confirm) return;
          const amount = Number(String(m.content || '').trim());
          if (!Number.isFinite(amount) || amount < 0) return wx.showToast({ title: '实收金额需为数字', icon: 'none' });
          this.doSubmit(orderObj, action, { paidAmount: amount, payMethod: '线下转账' });
        },
      });
      return;
    }
    if (action === 'cancel') {
      wx.showModal({
        title: '取消订单',
        editable: true,
        placeholderText: '取消原因（取消单不计入收入，已收款自动退款冲减）',
        success: (m) => {
          if (!m.confirm) return;
          this.doSubmit(orderObj, action, { cancelReason: (m.content || '').trim() || '客户取消' });
        },
      });
      return;
    }
    this.doSubmit(orderObj, action, {});
  },

  doSubmit(orderObj, action, payload) {
    this.setData({ busy: true });
    request('POST', '/api/actions', { actionId: newActionId('A'), action, orderId: orderObj.id, version: orderObj.version, payload })
      .then((r) => this.showNotice(r.notice, r.order.id))
      .catch((e) => {
        this.showNotice(e.notice || { tone: 'error', text: e.error || '操作失败' });
        if (e.order) this.onRemoteEvent({ orderId: e.order.id, summary: '' });
        this.setData({ busy: false });
      });
  },

  /** 动作回执：按钮态 + 提示条 + 落库凭据；成功后再刷新本端数据 */
  showNotice(notice, orderId) {
    this.setData({ notice, noticeAtText: fmtTime(new Date().toISOString()) });
    if (notice && notice.tone === 'success') {
      wx.vibrateShort && wx.vibrateShort({ type: 'medium' });
    }
    this.loadOrders().then(() => {
      this.setData({ busy: false });
      if (orderId) {
        const row = this.data.orders.find((o) => o.id === orderId);
        if (row) wx.pageScrollTo && wx.pageScrollTo({ selector: `#order-${orderId}`, duration: 200 });
      }
    });
  },

  openProfile() {
    wx.navigateTo({ url: '/pages/profile/profile' });
  },

  logout() {
    if (this.stream) this.stream.close();
    app.saveAuth('', '', '');
    wx.redirectTo({ url: '/pages/login/login' });
  },
});
