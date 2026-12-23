/**
 * 事件流客户端（Web 管理后台，浏览器内直接引入）。
 *
 * 职责：
 *   1. 建立 SSE 长连接，断线指数退避重连（1s→2s→4s…上限 15s）；
 *   2. 用 eventId 去重，同一事件跨「直推 + 补齐」不重复渲染；
 *   3. 断开期间记录 cursor，重连后调 /api/events?cursor= 补齐，缺口不丢；
 *   4. 服务端重启（bootId 变化）下发 reset，客户端全量拉取订单列表；
 *   5. 网络恢复（window online）立即重连，不等退避。
 *
 * 只读：客户端不做任何写入，状态与动作菜单一律以服务端返回为准。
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
  this.closed = false;
  this.onState({ state: 'connecting', attempt: this.attempt });
  var url = this.base + '/events' + (this.cursor ? ('?cursor=' + encodeURIComponent(this.cursor)) : '');
  var ctrl = new AbortController();
  this.conn = ctrl;
  fetch(url, { headers: { Authorization: 'Bearer ' + this.token, Accept: 'text/event-stream' }, signal: ctrl.signal })
    .then(function (res) {
      if (!res.ok) throw new Error('SSE HTTP ' + res.status);
      self.attempt = 0;
      self.onState({ state: 'open' });
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = '';
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) throw new Error('stream ended');
          buf += dec.decode(r.value, { stream: true });
          var idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            self._consumeBlock(buf.slice(0, idx));
            buf = buf.slice(idx + 2);
          }
          return pump();
        });
      }
      return pump();
    })
    .then(function () { self._retry(); }, function (e) {
      if (self.closed || (e && e.name === 'AbortError')) return;
      self._retry();
    });
};

EventStreamClient.prototype.close = function () {
  this.closed = true;
  clearTimeout(this.timer);
  this.timer = null;
  if (this.conn) {
    try { this.conn.abort(); } catch (e) { /* 已断开 */ }
  }
  this.conn = null;
  this.onState({ state: 'closed' });
};

EventStreamClient.prototype._consumeBlock = function (block) {
  var lines = block.split('\n');
  var data = null;
  var name = 'message';
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('data: ') === 0) data = lines[i].slice(6);
    else if (lines[i].indexOf('event: ') === 0) name = lines[i].slice(7);
  }
  if (!data) return;
  var payload;
  try { payload = JSON.parse(data); } catch (e) { return; }
  if (name === 'hello') { this.bootId = payload.bootId; return; }
  if (name === 'reset') { this.cursor = null; return this.handlers.reset(payload); }
  this._deliver(payload);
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
  this.timer = setTimeout(function () { self.open(); }, delay);
};

if (typeof module !== 'undefined' && module.exports) module.exports = { EventStreamClient: EventStreamClient };
