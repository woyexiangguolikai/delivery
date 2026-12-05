/* 服务端 API 客户端。
 *
 * 两种失败必须分开：
 *   NETWORK（status=0）—— 连不上服务，页面要提示「加载失败 + 重试」；
 *   API（4xx/5xx）     —— 服务在，但这次请求不成立，页面要解释原因。
 * 混成一种，学生就分不清「网断了」和「这家店就是不送这栋楼」。
 */
(function (g) {
  var BASE = (g.__API_BASE__ || '').replace(/\/+$/, '');

  function ApiFail(status, code, message, details) {
    this.name = 'ApiFail';
    this.status = status;
    this.code = code;
    this.message = message;
    this.details = details || null;
    this.isNetwork = status === 0;
  }
  ApiFail.prototype = Object.create(Error.prototype);
  ApiFail.prototype.constructor = ApiFail;

  function qs(params) {
    if (!params) return '';
    var sp = new URLSearchParams();
    Object.keys(params).forEach(function (k) {
      var v = params[k];
      if (v !== undefined && v !== null && v !== '') sp.set(k, v);
    });
    var s = sp.toString();
    return s ? '?' + s : '';
  }

  /* 本地测试会话：身份由服务端会话 cookie 决定，页面不再声明「我是谁」。
     cookie 是 HttpOnly，JS 读不到，只能通过 /api/session 问服务端。 */
  function headers(extra) {
    var h = { Accept: 'application/json' };
    if (extra) Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
    return h;
  }

  var sessionCache = { loaded: false, student: null };

  async function session() {
    if (sessionCache.loaded) return sessionCache.student;
    try {
      var r = await call('/api/session');
      sessionCache = { loaded: true, student: r.session };
      return r.session;
    } catch (e) {
      if (e.status === 401) { sessionCache = { loaded: true, student: null }; return null; }
      throw e;
    }
  }

  async function startSession(studentId) {
    var r = await post('/api/session', { studentId: studentId });
    sessionCache = { loaded: true, student: r.session };
    return r.session;
  }

  function identity() {
    return sessionCache.student ? sessionCache.student.studentId : '';
  }

  async function parse(res) {
    var body = null;
    try { body = await res.json(); } catch (e) { body = null; }
    if (!res.ok) {
      var err = (body && body.error) || {};
      throw new ApiFail(
        res.status,
        err.code || 'HTTP_' + res.status,
        err.message || '请求失败（HTTP ' + res.status + '）',
        err.details
      );
    }
    return body;
  }

  async function call(path, params) {
    var res;
    try {
      res = await fetch(BASE + path + qs(params), { headers: headers(), credentials: 'include' });
    } catch (e) {
      throw new ApiFail(0, 'NETWORK', '连不上服务', { cause: String(e && e.message || e) });
    }
    return parse(res);
  }

  async function post(path, payload) {
    var res;
    try {
      res = await fetch(BASE + path, {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify(payload || {})
      });
    } catch (e) {
      throw new ApiFail(0, 'NETWORK', '连不上服务', { cause: String(e && e.message || e) });
    }
    return parse(res);
  }

  /* 金额统一走分，展示时才转元 */
  function money(cents) {
    return '¥' + (Number(cents || 0) / 100).toFixed(2);
  }
  /* 起送价、配送费这类约定金额：整元不带两位小数（¥12 而不是 ¥12.00），
     带角分时才补齐 —— 与原型门店卡的写法一致 */
  function yuan(cents) {
    var n = Number(cents || 0);
    return '¥' + (n % 100 === 0 ? (n / 100).toFixed(0) : (n / 100).toFixed(2));
  }
  /* 配送费：0 元要写成「免配送费」，不能写成 ¥0 —— 学生看到 ¥0 会以为是没取到。
     「可送但免配送费」与「不可送」是两种状态：后者服务端根本不返回这一行。 */
  function feeText(feeCents) {
    return Number(feeCents) === 0 ? '免配送费' : yuan(feeCents);
  }

  g.Api = {
    call: call, post: post, ApiFail: ApiFail,
    money: money, yuan: yuan, feeText: feeText,
    session: session, startSession: startSession, identity: identity, base: BASE
  };
})(window);
