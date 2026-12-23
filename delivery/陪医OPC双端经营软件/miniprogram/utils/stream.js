/**
 * 事件流客户端（小程序端，基于 wx.connectSocket）。
 *
 * 与 Web 端 web/stream.js 行为一致：
 *   1. 建立 WebSocket 长连接，断线指数退避重连（1s→2s→4s…上限 15s）；
 *   2. 用 eventId 去重，同一事件跨「直推 + 补齐」不重复渲染；
 *   3. 重连后用 /api/events?cursor= 补齐断连期间的事件；
 *   4. 服务端重启（bootId 变化）下发 reset，客户端按 onReset 全量拉取；
 *   5. 网络恢复立即重连，不等退避。
 *
 * 只读：客户端只做状态更新与视觉反馈，不做任何写入。
 */
function EventStreamClient(opts) {
  this.base = (opts.base || '').replace(/\/$/, '');
  this.token = opts.token;
  this.onEvent = opts.onEvent || function () {};
  this.onState = opts.onState || function () {};
  this.handlers = { reset: opts.onReset || function () {} };
  this.seen = new Set();
  this.cursor = null;
  this.bootId = null;
  this.attempt = 0;
  this.closed = false;
  this.timer = null;
  this.conn = null;
}

EventStreamClient.prototype.open = function () {
  var self = this;
  if (this.closed === false && this.conn) return;
  this.closed = false;
  this.onState({ state: 'connecting', attempt: this.attempt });
  var proto = this.base.indexOf('https://') === 0 ? 'wss://' : 'ws://';
  var host = this.base.replace(/^https?:\/\//, '');
  var task = wx.connectSocket({ url: proto + host + '/events', header: { Authorization: 'Bearer ' + this.token } });
  this.conn = task;
  task.onOpen(function () {
    self.attempt = 0;
    self.onState({ state: 'open' });
    // WebSocket 握手无法携带游标，重连后用 REST 补齐
    if (self.cursor) self._catchUp();
  });
  task.onMessage(function (m) {
    var msg;
    try { msg = JSON.parse(m.data); } catch (e) { return; }
    if (msg.type === 'hello') { self.bootId = msg.bootId; return; }
    if (msg.type === 'event') self._deliver(msg.event);
  });
  task.onClose(function () { self.conn = null; self._retry(); });
  task.onError(function () { self.conn = null; self._retry(); });
  return task;
};

EventStreamClient.prototype.close = function () {
  this.closed = true;
  clearTimeout(this.timer);
  this.timer = null;
  if (this.conn) {
    try { this.conn.close(); } catch (e) { /* 已断开 */ }
  }
  this.conn = null;
  this.onState({ state: 'closed' });
};

EventStreamClient.prototype._catchUp = function () {
  var self = this;
  wx.request({
    url: this.base + '/api/events?cursor=' + encodeURIComponent(this.cursor),
    header: { Authorization: 'Bearer ' + this.token },
    success: function (res) {
      var j = res.data || {};
      if (j.reset) return self.handlers.reset(j);
      (j.events || []).forEach(function (e) { self._deliver(e); });
    },
    fail: function () { /* 补齐失败留待下次重连 */ },
  });
};

EventStreamClient.prototype._deliver = function (ev) {
  if (!ev || !ev.eventId) return;
  if (this.seen.has(ev.eventId)) return;
  this.seen.add(ev.eventId);
  if (this.seen.size > 500) {
    this.seen.delete(this.seen.values().next().value);
  }
  this.cursor = ev.eventId;
  this.onEvent(ev);
};

EventStreamClient.prototype._retry = function () {
  var self = this;
  if (this.closed) return;
  this.attempt += 1;
  var delay = Math.min(15000, 1000 * Math.pow(2, this.attempt - 1));
  this.onState({ state: 'reconnecting', attempt: this.attempt, delay: delay });
  clearTimeout(this.timer);
  this.timer = setTimeout(function () { self.conn = null; self.open(); }, delay);
};

module.exports = EventStreamClient;
