/* 站长日终对账（只读）：按北京时间选一天，看本站收进来多少、退出去多少、净收多少。
 *
 * 页面不做任何金额计算：
 *   · 每一组的合计、当天的净收都由服务端给，页面只排版；
 *   · 净收可以是负数，照原样显示（带负号），不在这里截零；
 *   · 站点不来自页面 —— 服务端按站长会话确定，所以页面不去传 stationId。
 *
 * 「点回流水」：每一行都能点开，看这一单的收款/退款流水与各自成功时间。
 */
(function (g) {
  var S = {
    phase: 'boot',      // boot / no-session / loading / ready / error
    session: null,
    date: '',
    close: null,
    detail: null,       // { orderNo, data }
    managers: [],
    error: null
  };

  var $ = UI.$, esc = UI.esc;

  function money(cents) {
    var n = Number(cents || 0) / 100;
    var s = n.toFixed(2).split('.');
    s[0] = s[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return '¥' + s.join('.');
  }
  /* 净收为负时把符号放在货币符号前面：-¥9.67，读起来是「倒挂」而不是「少了点钱」 */
  function signedMoney(cents) {
    var n = Number(cents || 0);
    return n < 0 ? '-' + money(Math.abs(n)) : money(n);
  }

  /* 时间统一按北京时间显示，不依赖浏览器时区 */
  function fmtBJ(iso) {
    if (!iso) return '—';
    var t = new Date(iso).getTime() + 8 * 3600 * 1000;
    var d = new Date(t);
    var p2 = function (n) { return String(n).padStart(2, '0'); };
    return p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()) + ' ' +
      p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes());
  }
  function hhmmBJ(iso) {
    if (!iso) return '—';
    var t = new Date(new Date(iso).getTime() + 8 * 3600 * 1000);
    return String(t.getUTCHours()).padStart(2, '0') + ':' + String(t.getUTCMinutes()).padStart(2, '0');
  }

  function todayBJ() {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }
  function shiftDate(date, delta) {
    var t = new Date(date + 'T00:00:00Z').getTime() + delta * 86400000;
    return new Date(t).toISOString().slice(0, 10);
  }

  /* ---------------- 数据 ---------------- */

  async function boot() {
    S.session = await Api.call('/api/manager/session')
      .then(function (r) { return r.session; })
      .catch(function () { return null; });

    if (!S.session) {
      var demo = await Api.call('/api/health')
        .then(function (h) { return !!(h && h.mode && h.mode.demoEnabled); })
        .catch(function () { return false; });
      if (demo) {
        S.managers = await Api.call('/api/demo/station-managers')
          .then(function (r) { return r.managers || []; })
          .catch(function () { return []; });
      }
      S.phase = 'no-session';
      render();
      return;
    }
    if (!S.date) S.date = todayBJ();
    await load();
  }

  async function load() {
    if (!S.session) { S.phase = 'no-session'; render(); return; }
    S.phase = 'loading'; S.error = null; render();
    try {
      S.close = (await Api.call('/api/manager/daily-close', { date: S.date })).close;
      S.detail = null;
      S.phase = 'ready';
    } catch (e) {
      if (e.status === 401) { S.session = null; await boot(); return; }
      S.error = e; S.phase = 'error';
    }
    render();
  }

  async function openOrder(orderNo) {
    try {
      var r = await Api.call('/api/manager/daily-close/orders/' + encodeURIComponent(orderNo));
      S.detail = { orderNo: orderNo, data: r.detail };
      render();
      /* 明细就渲染在合计下面；点完把它带到视野里，否则点了一行像没反应 */
      var el = document.getElementById('dc-detail');
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
    } catch (e) {
      UI.toast(e.message || '读不到这一单的流水');
    }
  }

  function closeDetail() { S.detail = null; render(); }

  async function pickManager(managerId) {
    try {
      var r = await Api.post('/api/manager/session', { managerId: managerId });
      S.session = r.session;
      S.date = S.date || todayBJ();
      await load();
    } catch (e) { UI.toast(e.message || '建立站长会话失败'); }
  }

  function stepDate(delta) {
    S.date = shiftDate(S.date || todayBJ(), delta);
    load();
  }
  function pickDate(v) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return;
    S.date = v;
    load();
  }

  /* ---------------- 渲染 ---------------- */

  function appbarHTML() {
    return '<div class="appbar appbar--plain">' +
      '<h1>日终对账</h1>' +
      '<div style="display:flex;gap:2px">' +
      '<button class="icon-btn" id="dc-refresh" onclick="dcRefresh()" aria-label="刷新">' +
        UI.ic('refresh', 20) + '</button>' +
      '</div></div>';
  }

  function datebarHTML() {
    return '<div class="pr-period" id="dc-datebar">' +
      '<button class="pr-step" id="dc-prev" onclick="dcStep(-1)" aria-label="前一天">' + UI.ic('chev', 16) + '</button>' +
      '<div class="pr-now"><b id="dc-date-label" class="mono">' + esc(S.date) + '</b>' +
        '<span>' + esc(S.close ? S.close.station.name : '本站') + ' · 北京时间</span></div>' +
      '<button class="pr-step" id="dc-next" onclick="dcStep(1)" aria-label="后一天">' + UI.ic('chev', 16) + '</button>' +
      '</div>' +
      '<div class="dc-pick"><input type="date" id="dc-date" value="' + esc(S.date) + '" ' +
        'onchange="dcPick(this.value)" aria-label="选择营业日期"></div>';
  }

  function totalsHTML(c) {
    var net = Number(c.netCents || 0);
    return '<div class="pr-totals dc-totals" id="dc-totals"' +
        ' data-date="' + esc(c.date) + '"' +
        ' data-received="' + c.received.totalCents + '"' +
        ' data-full="' + c.fullRefunds.totalCents + '"' +
        ' data-partial="' + c.partialRefunds.totalCents + '"' +
        ' data-net="' + net + '">' +
      '<div class="it"><span>成功收款</span><b id="dc-received">' + money(c.received.totalCents) + '</b></div>' +
      '<div class="it"><span>整单退款</span><b id="dc-full">' + money(c.fullRefunds.totalCents) + '</b></div>' +
      '<div class="it"><span>部分退款</span><b id="dc-partial">' + money(c.partialRefunds.totalCents) + '</b></div>' +
      '</div>' +
      '<div class="dc-net' + (net < 0 ? ' neg' : '') + '" id="dc-net" data-cents="' + net + '">' +
        '<span>当日净收</span><b>' + signedMoney(net) + '</b>' +
        '<em>' + (net < 0 ? '当天退款多于收款' : '收款减退款') + '</em>' +
      '</div>';
  }

  function rowsHTML(group, kind) {
    if (!group.entries.length) {
      return '<div class="dc-empty">这一天没有记录</div>';
    }
    return group.entries.map(function (e) {
      var no = kind === 'received' ? e.txnNo : e.refundNo;
      var sub = kind === 'received'
        ? '收款流水 ' + esc(no)
        : (kind === 'full' ? '退款流水 ' + esc(no) + ' · 原收款 ' + esc(e.txnNo || '')
                           : '退款流水 ' + esc(no) + ' · 申请 ' + esc(e.requestNo || ''));
      return '<button class="dc-row" data-kind="' + kind + '" data-no="' + esc(e.orderNo) + '"' +
        ' data-amount="' + e.amountCents + '" data-ref="' + esc(no) + '"' +
        ' onclick="dcOpen(\'' + esc(e.orderNo) + '\')">' +
        '<div class="dc-row-main"><b class="mono">' + esc(e.orderNo) + '</b>' +
          '<span class="dc-amt">' + money(e.amountCents) + '</span></div>' +
        '<div class="dc-row-sub"><span>' + sub + '</span>' +
          '<span class="mono">' + hhmmBJ(e.at) + '</span></div>' +
        '</button>';
    }).join('');
  }

  function sectionHTML(id, title, group, kind, hint) {
    return '<section class="dc-sect" id="' + id + '" data-total="' + group.totalCents + '" data-count="' + group.count + '">' +
      '<div class="dc-sect-head"><h2>' + title + '</h2>' +
        '<span class="dc-sum">' + group.count + ' 笔 · ' + money(group.totalCents) + '</span></div>' +
      (hint ? '<p class="dc-hint">' + hint + '</p>' : '') +
      rowsHTML(group, kind) +
      '</section>';
  }

  function openHTML(c) {
    if (!c.open.length) {
      return '<section class="dc-sect" id="dc-open-sec"><div class="dc-sect-head"><h2>未计入净收</h2>' +
        '<span class="dc-sum">0 笔</span></div><div class="dc-empty">没有待处理的单据</div></section>';
    }
    var rows = c.open.map(function (o) {
      return '<div class="dc-row dc-row--static" data-status="' + esc(o.status) + '" data-ref="' + esc(o.refundNo) + '">' +
        '<div class="dc-row-main"><b class="mono">' + esc(o.orderNo) + '</b>' +
          '<span class="dc-amt">' + money(o.amountCents) + '</span></div>' +
        '<div class="dc-row-sub"><span>' + (o.kind === 'partial' ? '部分退款' : '整单退款') +
          ' ' + esc(o.refundNo) + '</span><span class="mono">' + fmtBJ(o.requestedAt) + '</span></div>' +
        '<div class="dc-why"><span class="dc-tag dc-tag--' + esc(o.status) + '">' + esc(o.statusLabel) + '</span>' +
          esc(o.reason) + '</div>' +
        '</div>';
    }).join('');
    return '<section class="dc-sect" id="dc-open-sec" data-count="' + c.open.length + '">' +
      '<div class="dc-sect-head"><h2>未计入净收</h2><span class="dc-sum">' + c.open.length + ' 笔</span></div>' +
      '<p class="dc-hint">这些单据没有「确认成功」这个事实，所以一分钱都不进上面的数字。' +
        '处理中、失败、证据待核实、缺成功时间（历史数据）都列在这里，不按申请日归日。</p>' +
      rows + '</section>';
  }

  function unattributedHTML(c) {
    if (!c.unattributed.count) return '';
    return '<section class="dc-sect dc-warn" id="dc-unattr" data-count="' + c.unattributed.count + '">' +
      '<div class="dc-sect-head"><h2>未归属站点</h2>' +
        '<span class="dc-sum">' + c.unattributed.count + ' 笔 · ' + money(c.unattributed.totalCents) + '</span></div>' +
      '<p class="dc-hint">这些收款发生在 ' + esc(c.station.siteName) + '，但楼栋还没有分配到站点，' +
        '所以不计入本站，也不能假装不存在。</p>' +
      c.unattributed.entries.map(function (e) {
        return '<div class="dc-row dc-row--static" data-ref="' + esc(e.txnNo) + '">' +
          '<div class="dc-row-main"><b class="mono">' + esc(e.orderNo) + '</b>' +
            '<span class="dc-amt">' + money(e.amountCents) + '</span></div>' +
          '<div class="dc-row-sub"><span>收款流水 ' + esc(e.txnNo) + '</span>' +
            '<span class="mono">' + hhmmBJ(e.at) + '</span></div></div>';
      }).join('') + '</section>';
  }

  function detailHTML() {
    if (!S.detail) return '';
    var d = S.detail.data;
    var pays = d.payments.map(function (p) {
      return '<li><span>收款 ' + esc(p.txnNo) + '</span><b>' + money(p.amountCents) + '</b>' +
        '<em class="mono">' + fmtBJ(p.succeededAt) + '</em></li>';
    }).join('') || '<li class="dc-empty">没有收款流水</li>';
    var fulls = d.fullRefunds.map(function (r) {
      return '<li><span>整单退款 ' + esc(r.refundNo) + '</span><b>' + money(r.amountCents) + '</b>' +
        '<em class="mono">' + (r.succeededAt ? fmtBJ(r.succeededAt) : '无成功时间') + '</em></li>';
    }).join('');
    var parts = d.partialRefunds.map(function (r) {
      return '<li><span>部分退款 ' + esc(r.refundNo) + '（' + esc(r.requestNo) + '）</span>' +
        '<b>' + money(r.amountCents) + '</b>' +
        '<em class="mono">' + (r.succeededAt ? fmtBJ(r.succeededAt) : '无成功时间') + '</em></li>';
    }).join('');
    return '<div class="dc-detail" id="dc-detail" data-order="' + esc(d.order.no) + '">' +
      '<div class="dc-sect-head"><h2>订单流水</h2>' +
        '<button class="dc-close" onclick="dcClose()" aria-label="关闭">' + UI.ic('x', 16) + '</button></div>' +
      '<div class="dc-detail-head"><b class="mono">' + esc(d.order.no) + '</b>' +
        '<span>' + esc(d.order.buildingName) + ' · ' + esc(d.order.shopName) + ' · ' + money(d.order.totalCents) + '</span></div>' +
      '<ul class="dc-lines">' + pays + fulls + parts + '</ul></div>';
  }

  function noSessionHTML() {
    if (!S.managers.length) {
      return '<div class="dc-empty">没有可信站长身份。请在已开启的本机测试模式下建立站长会话。</div>';
    }
    return '<div class="dc-pick-list">' + S.managers.map(function (m) {
      return '<button class="dc-row" onclick="dcPickManager(\'' + esc(m.id) + '\')">' +
        '<div class="dc-row-main"><b>' + esc(m.name) + '</b><span class="dc-amt">' + esc(m.stationName) + '</span></div>' +
        '<div class="dc-row-sub"><span>' + esc(m.siteName) + '</span></div></button>';
    }).join('') + '</div>';
  }

  function render() {
    var app = $('#app');
    if (S.phase === 'no-session') {
      app.innerHTML = appbarHTML() + noSessionHTML();
      return;
    }
    if (S.phase === 'boot' || S.phase === 'loading') {
      app.innerHTML = appbarHTML() + '<div class="dc-empty">正在读对账数据…</div>';
      return;
    }
    if (S.phase === 'error') {
      app.innerHTML = appbarHTML() + datebarHTML() +
        '<div class="dc-empty">读不到对账数据：' + esc(S.error && S.error.message || '未知错误') +
        '<br><button class="dc-retry" onclick="dcRefresh()">重试</button></div>';
      return;
    }
    var c = S.close;
    app.innerHTML = appbarHTML() + datebarHTML() + totalsHTML(c) + detailHTML() +
      sectionHTML('dc-received-sec', '成功收款', c.received, 'received',
        '按支付成功时刻归日，哪怕下单在前一天。') +
      sectionHTML('dc-full-sec', '成功整单退款', c.fullRefunds, 'full',
        '商家拒单的全额退款，归在退款确认成功的时刻。') +
      sectionHTML('dc-partial-sec', '成功部分退款', c.partialRefunds, 'partial',
        '售后的部分退款，归在退款确认成功的时刻 —— 与申请日无关。') +
      openHTML(c) + unattributedHTML(c) +
      '<div class="dc-foot">站点由服务端按你的会话确定；这里的数字只覆盖本站。</div>';
  }

  /* ---------------- 导出给内联事件 ---------------- */
  g.dcRefresh = function () { load(); };
  g.dcStep = function (d) { stepDate(d); };
  g.dcPick = function (v) { pickDate(v); };
  g.dcOpen = function (no) { openOrder(no); };
  g.dcClose = function () { closeDetail(); };
  g.dcPickManager = function (id) { pickManager(id); };

  boot();
})(window);
