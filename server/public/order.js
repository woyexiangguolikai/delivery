/* 订单详情：按订单号从服务端读，只读。
 *
 * 身份来自服务端会话（HttpOnly cookie），页面拿不到也换不了。
 * 用另一个会话读别人的单，服务端回 404 —— 页面照实说「看不到」。
 */
(function (g) {
  var Q = new URLSearchParams(location.search);
  var no = Q.get('no') || '';
  var S = {
    phase: 'boot', order: null, error: null,
    session: null, demoEnabled: false,
    payments: null,     // 本单的支付尝试与有效流水
    paying: false       // 正在提交，防连点
  };

  var $ = UI.$, esc = UI.esc, money = Api.money;

  async function loadSession() {
    try {
      var h = await Api.call('/api/health');
      S.demoEnabled = !!(h && h.mode && h.mode.demoEnabled);
    } catch (e) { S.demoEnabled = false; }
    S.session = await Api.session().catch(function () { return null; });
  }

  async function pickIdentity(studentId) {
    try {
      S.session = await Api.startSession(studentId);
      UI.toast('已建立会话：' + (S.session.studentName || S.session.studentId));
      await load();
    } catch (e) {
      UI.toast(e.message || '建立会话失败');
    }
  }

  async function load() {
    if (!no) { S.phase = 'missing'; render(); return; }
    S.phase = 'loading'; render();
    try {
      var r = await Api.call('/api/orders/' + encodeURIComponent(no));
      S.order = r.order; S.error = null; S.phase = 'ready';
      S.payments = null;
      /* 支付记录总是取一次：已支付的单也要显示流水号与支付时间，
         进度里「支付成功」这一步靠它才说得清是什么时候。 */
      S.payments = await Api.call('/api/orders/' + encodeURIComponent(no) + '/payments')
        .then(function (x) { return x.payment; })
        .catch(function () { return null; });
    } catch (e) {
      S.order = null; S.error = e;
      S.phase = (e.status === 401) ? 'no-session' : 'error';
    }
    render();
  }
  function retry() { load(); }

  function statusText(s) {
    return ({
      pending_payment: '待支付',
      pending_acceptance: '已支付 · 待商家接单',
      preparing: '商家制作中',
      ready: '已出餐 · 待取',
      paid: '已支付',
      cancelled: '已取消'
    })[s] || s;
  }

  /* 已支付（含之后的履约状态）：钱已经收下，页面不再提供付款入口 */
  var PAID = { pending_acceptance: 1, preparing: 1, ready: 1, paid: 1 };

  /* 履约进度：下单 → 支付 → 商家接单 → 已出餐待取。
     每一步的时间只来自服务端（订单创建时间、支付流水时间、事件时间），
     页面不自己编时间。 */
  function stepsHTML(o) {
    var paidAt = S.payments && S.payments.transaction ? S.payments.transaction.createdAt : null;
    var ev = o.events || [];
    var acc = ev.filter(function (e) { return e.event === 'accepted'; })[0];
    var srv = ev.filter(function (e) { return e.event === 'served'; })[0];

    var steps = [
      { k: 'created', t: '下单', at: o.createdAt, done: true },
      { k: 'paid', t: '支付成功', at: paidAt, done: !!paidAt || !!PAID[o.status] || !!acc },
      { k: 'accepted', t: '商家接单', at: acc && acc.at, done: !!acc,
        by: acc && acc.actorName },
      { k: 'served', t: '已出餐待取', at: srv && srv.at, done: !!srv,
        by: srv && srv.actorName }
    ];
    var lastDone = -1;
    steps.forEach(function (s, i) { if (s.done) lastDone = i; });

    return '<div class="steps" id="order-steps" data-current="' +
        (steps[lastDone] ? steps[lastDone].k : 'created') + '">' +
      steps.map(function (s, i) {
        var cur = i === lastDone;
        var extra = s.by ? esc(s.by) + ' · ' : '';
        return '<div class="step' + (s.done ? ' done' : '') + (cur ? ' cur' : '') +
            '" data-step="' + s.k + '">' +
          '<i></i><b>' + s.t + '</b>' +
          '<span>' + (s.done ? extra + esc(clock(s.at)) : '等待中') + '</span></div>';
      }).join('') +
      '</div>';
  }

  /* ---------------- 模拟支付 ----------------
   * 金额不由页面决定：请求里只有 clientToken，服务端按订单快照算。
   * token 按「订单 + 这一次尝试」生成，双击与超时重试复用同一个；
   * 成功或失败后清掉，下一次重试就是新的尝试。
   */
  function payTokenKey() { return 'dshPayToken:' + no; }
  function payToken() {
    try {
      var t = sessionStorage.getItem(payTokenKey());
      if (t) return t;
      var nt = 'pay-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem(payTokenKey(), nt);
      return nt;
    } catch (e) {
      return 'pay-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }
  }
  function clearPayToken() {
    try { sessionStorage.removeItem(payTokenKey()); } catch (e) {}
  }
  function lastAttempt() {
    var list = (S.payments && S.payments.attempts) || [];
    return list.length ? list[list.length - 1] : null;
  }

  async function pay(reuseToken) {
    if (S.paying) return;
    var token = reuseToken && lastAttempt() ? lastAttempt().clientToken : payToken();
    S.paying = true;
    render();
    try {
      var r = await Api.post('/api/orders/' + encodeURIComponent(no) + '/pay', { clientToken: token });
      S.order = r.order;
      S.payments = r.payment;
      if (r.outcome !== 'pending') clearPayToken();
      if (r.outcome === 'succeeded' || r.outcome === 'already-paid') {
        UI.toast('支付成功，订单已进入待商家接单');
      } else if (r.outcome === 'failed') {
        UI.toast('支付失败，可以重试');
      } else {
        UI.toast('支付结果未知，请查询');
      }
    } catch (e) {
      UI.toast(e.message || '支付请求失败');
    } finally {
      S.paying = false;
      render();
    }
  }

  async function queryPayments() {
    try {
      var r = await Api.call('/api/orders/' + encodeURIComponent(no) + '/payments');
      S.payments = r.payment;
      if (r.payment.transaction) clearPayToken();
      await load();
    } catch (e) {
      UI.toast(e.message || '查询失败');
    }
  }

  function clock(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function render() {
    $('#bar').innerHTML = '<div class="appbar appbar--left">' +
      '<button class="icon-btn" onclick="goHome()" aria-label="返回">' + UI.ic('back', 21) + '</button>' +
      '<h1>订单详情</h1><span></span></div>';
    var page = $('#page');
    page.className = 'page page--nobar';
    page.innerHTML = bodyHTML();
  }

  function bodyHTML() {
    if (S.phase === 'boot' || S.phase === 'loading') {
      return '<div class="loading">' + UI.ic('refresh', 18) + '正在读取订单…</div>' +
        '<div class="skel"></div><div class="skel"></div>';
    }

    if (S.phase === 'missing') {
      return '<div class="empty" id="order-not-found">' + UI.ic('receipt', 30) +
        '<b>没有订单号</b><p>这个地址缺少订单号，回到首页重新下单。</p>' +
        '<button class="btn btn--ink" style="margin-top:6px" onclick="goHome()">回首页</button></div>';
    }

    if (S.phase === 'no-session') {
      return '<div class="retrybox" id="order-no-session">' + UI.ic('user', 28) +
        '<b>没有可信身份</b>' +
        '<p>当前没有服务端会话，读不到订单。' +
        (S.demoEnabled ? '这是本机测试模式，选一个测试身份即可。' : '这个环境没有开启本机测试身份入口。') +
        '</p>' +
        (S.demoEnabled
          ? '<div class="center" style="gap:8px;margin-top:6px">' +
            '<button class="btn btn--ink" id="session-stu-a" onclick="pickIdentity(\'stu-a\')">以学生 A 继续</button>' +
            '<button class="btn btn--ghost" id="session-stu-b" onclick="pickIdentity(\'stu-b\')">以学生 B 继续</button>' +
            '</div>'
          : '') +
        '<button class="btn btn--ghost" style="margin-top:10px" onclick="goHome()">回首页</button>' +
        '</div>';
    }

    if (S.phase === 'error') {
      var e = S.error || {};
      if (e.isNetwork) {
        return '<div class="retrybox" id="load-fail">' + UI.ic('alert', 28) +
          '<b>订单加载失败</b><p>没能连上服务端。订单本身已经存下来了，恢复后再看即可。</p>' +
          '<div class="why">' + esc(e.code || 'NETWORK') + ' · ' + esc(e.message || '') + '</div>' +
          '<button class="btn btn--signal" id="retry" style="margin-top:4px" onclick="retry()">' +
          UI.ic('refresh', 17) + '重新加载</button></div>';
      }
      var isNotFound = e.code === 'ORDER_NOT_FOUND';
      return '<div class="retrybox" id="order-not-found">' + UI.ic('receipt', 28) +
        '<b>' + (isNotFound ? '看不到这个订单' : '读不到这个订单') + '</b>' +
        '<p>' + (isNotFound
          ? '订单号不存在，或者它属于当前会话之外的学生。当前会话看不到别人的订单。'
          : esc(e.message || '')) + '</p>' +
        '<div class="why">' + esc(e.code || '') + (e.status ? ' · HTTP ' + e.status : '') +
        '<br>当前会话 ' + esc(S.session ? (S.session.studentName + '（' + S.session.studentId + '）') : '无') + '</div>' +
        '<button class="btn btn--ink" id="retry" style="margin-top:4px" onclick="retry()">重试</button>' +
        '<button class="btn btn--ghost" style="margin-top:8px" onclick="goHome()">回首页</button>' +
        '</div>';
    }

    var o = S.order;

    var heroCopy = {
      pending_payment: '订单已创建，金额按下单快照锁定。',
      pending_acceptance: '支付已完成，等待商家接单。',
      preparing: '商家已接单，正在制作。',
      ready: '已出餐，等待取餐。'
    }[o.status] || ('订单状态：' + statusText(o.status));

    return '<div class="order-hero" id="order-hero" data-status="' + esc(o.status) + '">' +
        '<div class="st">' + esc(statusText(o.status)) + '</div>' +
        '<p>' + esc(heroCopy) + '</p>' +
        '<div class="no mono" id="order-no">' + esc(o.no) + '</div>' +
        '<div class="at">' + esc(clock(o.createdAt)) + ' 下单</div>' +
      '</div>' +

      stepsHTML(o) +

      '<div class="card" style="margin-top:12px">' +
        '<div class="row" style="padding:12px 16px"><div class="grow">' +
          '<div class="t">' + esc(o.shopName) + '</div>' +
          '<div class="s">送到 ' + esc(o.buildingName) + ' · ' + esc(o.siteName || o.siteId) + '</div>' +
        '</div></div>' +
        '<div class="hr"></div>' +
        '<div id="order-items">' + o.items.map(function (it) {
          return '<div class="qrow" data-dish="' + esc(it.dishId) + '">' +
            '<div class="g"><b>' + esc(it.name) + '</b>' +
              '<div class="sp">' + esc(it.spec || '') + ' · ' + money(it.unitPriceCents) + ' × ' + it.qty + '</div></div>' +
            '<span class="lt">' + money(it.lineTotalCents) + '</span></div>';
        }).join('') + '</div>' +
        (o.note
          ? '<div class="hr"></div><div class="row" id="order-note"><div class="grow">' +
            '<div class="s">备注：' + esc(o.note) + '</div></div></div>'
          : '') +
      '</div>' +

      '<div class="card" style="margin-top:12px" id="order-amounts">' +
        '<div class="bill">' +
          '<div class="l"><span>商品小计</span><b>' + money(o.amounts.subtotalCents) + '</b></div>' +
          '<div class="l"><span>包装费</span><b>' + money(o.amounts.packingCents) + '</b></div>' +
          '<div class="l"><span>配送费' + (o.amounts.deliveryCents === 0 ? '（免配送费）' : '') + '</span>' +
            '<b>' + money(o.amounts.deliveryCents) + '</b></div>' +
          '<div class="l disc"><span>优惠' + (o.discount.ruleName ? '（' + esc(o.discount.ruleName) + '）' : '') + '</span>' +
            '<b>' + (o.amounts.discountCents ? '−' + money(o.amounts.discountCents) : '¥0.00') + '</b></div>' +
          '<div class="l sum"><span>应付合计</span><b id="order-total">' + money(o.amounts.totalCents) + '</b></div>' +
        '</div>' +
        '<p class="note">订单金额是下单时的快照，之后菜单改价、换楼或服务重启都不影响这一单。</p>' +
      '</div>' +

      payBoxHTML(o) +

      '<p class="small muted" style="margin:16px 2px;line-height:1.7">' +
        '当前会话：<span class="mono">' + esc(S.session ? S.session.studentId : '—') + '</span>' +
        '（换一个会话打开这个订单号会被服务端拒绝）。</p>';
  }

  /* 支付模块：四种可见状态 —— 待支付 / 确认中 / 失败可重试 / 已支付。
     已支付之后商家把单推进到制作中、已出餐，这里仍然是「已支付」：
     金额与流水不变，也不再提供任何付款入口。 */
  function payBoxHTML(o) {
    var paid = !!PAID[o.status];
    var p = S.payments || { attempts: [], transaction: null };
    var last = p.attempts.length ? p.attempts[p.attempts.length - 1] : null;

    if (paid) {
      var stage = {
        pending_acceptance: '待商家接单',
        preparing: '商家制作中',
        ready: '已出餐待取',
        paid: '已支付'
      }[o.status] || '已支付';
      return '<div class="paybox paid" id="pay-box" data-state="paid" data-stage="' + esc(o.status) + '">' +
        '<b>已支付 · ' + esc(stage) + '</b>' +
        '<p>实付 ' + money(o.amounts.totalCents) + '（下单快照金额）' +
          (p.transaction ? '，流水 ' + esc(p.transaction.txnNo) : '') + '</p>' +
        '<p class="small muted">商家推进履约不改金额、不重开付款；拒单退款、分账与骑手工资不在本轮范围。</p>' +
        '</div>';
    }

    if (!S.demoEnabled) {
      return '<div class="paybox" id="pay-box" data-state="unavailable">' +
        '<b>模拟支付不可用</b>' +
        '<p>当前不是本机演示模式，不能发起模拟资金操作。</p></div>';
    }

    if (S.paying) {
      return '<div class="paybox waiting" id="pay-box" data-state="confirming">' +
        '<b>支付结果确认中</b><p>正在向服务端确认这一笔，请不要重复付款。</p></div>';
    }

    if (last && last.status === 'processing') {
      return '<div class="paybox waiting" id="pay-box" data-state="confirming">' +
        '<b>支付结果确认中</b>' +
        '<p>上次提交没有拿到结果。先查询原尝试，确认没有再重付。</p>' +
        '<div class="payacts">' +
          '<button class="btn btn--signal" id="pay-query" onclick="queryPayments()">查询结果</button>' +
          '<button class="btn btn--ghost" id="pay-resubmit" onclick="pay(true)">重新提交本次尝试</button>' +
        '</div></div>';
    }

    if (last && last.status === 'failed') {
      return '<div class="paybox failed" id="pay-box" data-state="failed">' +
        '<b>支付失败，可以重试</b>' +
        '<p>' + esc(last.failureMessage || '渠道拒绝了这次支付') +
          '（失败记录已保留，重试会开一次新的尝试）</p>' +
        '<button class="btn btn--signal" id="pay-retry" onclick="pay(false)">重新支付 ' +
          money(o.amounts.totalCents) + '</button></div>';
    }

    return '<div class="paybox" id="pay-box" data-state="pending">' +
      '<b>待支付 ' + money(o.amounts.totalCents) + '</b>' +
      '<p>金额取自下单时的订单快照，不按当前菜单重新计价。</p>' +
      '<button class="btn btn--signal" id="pay-btn" onclick="pay(false)">模拟支付</button>' +
      '<p class="small muted">这是本机模拟支付，不接真实支付渠道，不产生真实扣款。</p></div>';
  }

  function goHome() { location.href = '/'; }

  $('#status').innerHTML = UI.statusHTML();
  g.retry = retry; g.goHome = goHome; g.pickIdentity = pickIdentity;
  g.pay = pay; g.queryPayments = queryPayments;

  (async function boot() {
    await loadSession();
    await load();
  })();
})(window);
