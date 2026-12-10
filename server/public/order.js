/* 订单详情：按订单号从服务端读，只读。
 *
 * 身份来自服务端会话（HttpOnly cookie），页面拿不到也换不了。
 * 用另一个会话读别人的单，服务端回 404 —— 页面照实说「看不到」。
 */
(function (g) {
  var Q = new URLSearchParams(location.search);
  var no = Q.get('no') || '';
  var S = {
    afterSales: null,
    asQty: {},
    asReason: '',
    asBusy: false,
    phase: 'boot', order: null, error: null,
    session: null, demoEnabled: false,
    payments: null,     // 本单的支付尝试与有效流水
    paying: false,      // 正在提交，防连点
    cancelOpen: false,  // 取消确认面板是否展开
    cancelReason: '',
    cancelling: false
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
      /* 少餐售后只对已送达的单有意义；别的状态不请求，省一次往返 */
      S.afterSales = null;
      if (S.order && S.order.status === 'delivered') {
        S.afterSales = await Api.call('/api/orders/' + encodeURIComponent(no) + '/after-sales')
          .then(function (x) { return x; })
          .catch(function () { return null; });
      }
    } catch (e) {
      S.order = null; S.error = e;
      S.phase = (e.status === 401) ? 'no-session' : 'error';
    }
    render();
  }
  function retry() { load(); }

  /* 状态文案只认服务端：列表、详情、时间线、提示同一口径，
     页面不再自己维护一份映射表（两份必然分叉）。 */
  function statusText(o) { return o.statusLabel || o.status; }

  /* 已支付（含之后的履约状态）：钱已经收下，页面不再提供付款入口 */
  /* 服务端只下发公开状态，这里也就不再出现内部状态名 */
  var PAID = {
    pending_acceptance: 1, preparing: 1, ready: 1, delivering: 1, delivered: 1,
    /* 拒单后钱也收过了：退款是另一件事，这里不能再给付款入口 */
    rejected: 1,
    /* 取消后同样如此：钱收过、退款另有状态，页面不能再出现付款入口 */
    cancelled: 1
  };

  /* 履约进度：下单 → 支付 → 商家接单 → 已出餐待取 → 配送中 → 已送达。
     步骤、文案与时间全部由服务端下发（order.timeline），页面不拼、
     也不推断 —— 学生端看到的每一步都必须与列表、接口是同一套口径。
     商家接单 / 出餐两步额外补一句操作人，那一份来自 order.events，
     配送段不显示骑手与中转站（服务端本来就不下发）。 */
  function stepsHTML(o) {
    var tl = o.timeline || [];
    var ev = o.events || [];
    var byKey = {
      accepted: (ev.filter(function (e) { return e.event === 'accepted'; })[0] || {}).actorName,
      served: (ev.filter(function (e) { return e.event === 'served'; })[0] || {}).actorName
    };
    var lastDone = -1;
    tl.forEach(function (s, i) { if (s.done) lastDone = i; });

    return '<div class="steps" id="order-steps" data-current="' +
        (tl[lastDone] ? tl[lastDone].key : 'created') + '"' +
        ' data-public="' + esc(o.publicStatus || '') + '">' +
      tl.map(function (s, i) {
        var cur = i === lastDone;
        var by = s.done && byKey[s.key] ? esc(byKey[s.key]) + ' · ' : '';
        return '<div class="step' + (s.done ? ' done' : '') + (cur ? ' cur' : '') +
            '" data-step="' + esc(s.key) + '">' +
          '<i></i><b>' + esc(s.label) + '</b>' +
          '<span>' + (s.done ? by + esc(clockShort(s.at)) : '等待中') + '</span></div>';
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

  /* 进度行只需要「几点几分」：同一天不重复写日期，跨天才带上月日。
     六步都写完整日期会把进度条变成一串日期，反而看不清先后。 */
  function clockShort(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    var today = new Date();
    var sameDay = d.getFullYear() === today.getFullYear() &&
      d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    return (sameDay ? '' : p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ') +
      p(d.getHours()) + ':' + p(d.getMinutes());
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
      ready: '已出餐，等待骑手取餐。',
      delivering: '骑手已从商家取餐，正在送往你的楼栋。',
      delivered: '餐已送到，请及时取用。',
      rejected: '商家已拒单，这一单不再制作，退款进度见下方。',
      cancelled: '这一单已取消，商家不会再接单或出餐。'
    }[o.publicStatus] || ('订单状态：' + statusText(o));

    return '<div class="order-hero" id="order-hero" data-status="' + esc(o.status) + '"' +
        ' data-public="' + esc(o.publicStatus || '') + '">' +
        '<div class="st" id="order-status-label">' + esc(statusText(o)) + '</div>' +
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
      afterSalesHTML(o) +

      '<p class="small muted" style="margin:16px 2px;line-height:1.7">' +
        '当前会话：<span class="mono">' + esc(S.session ? S.session.studentId : '—') + '</span>' +
        '（换一个会话打开这个订单号会被服务端拒绝）。</p>';
  }

  /* 退款与对账：只认服务端给的状态与金额。
     处理中与失败都不许写成「已退款」—— 那等于告诉学生钱到账了，
     而实际上渠道还没给结论。 */
  function refundHTML(o, p, state) {
    var rf = o.refund;
    if (!rf) return '';
    var rec = (p && p.reconciliation) || {};
    var tone = rf.status === 'succeeded' ? 'ok' : (rf.status === 'failed' ? 'bad' : 'wait');
    return '<div class="paybox refund ' + tone + '" id="pay-box-refund" data-refund="' + esc(rf.status) + '"' +
        (state ? ' data-state="' + esc(state) + '"' : '') + '>' +
      '<b id="rf-status">' + esc(rf.label || '退款处理中') + ' · ' + money(rf.amountCents) + '</b>' +
      '<p>' + (rf.status === 'succeeded'
        ? '钱已按原支付金额退回你的付款账户（本地模拟，未产生真实资金流）。'
        : rf.status === 'failed'
          ? '这次退款没有成功，商家或客服可以查到并处理。'
          : '退款已经发起，正在等渠道结果；确认成功前不会显示「已退款」。') + '</p>' +
      (rf.evidenceIssue
        ? '<p class="small muted" id="rf-evidence">渠道记录待核实（' + esc(rf.evidenceIssue) +
          '），确认之前不会显示「已退款」。重新打开这一单会按原退款号继续核对。</p>'
        : '') +
      /* 取消后的退款还停在处理中：给学生一个「按原退款号再核对」的入口。
         它不会发起第二笔退款 —— 服务端只会查询原尝试（可信台账证明没收到才补发）。 */
      (rf.status === 'processing' && o.status === 'cancelled' && S.demoEnabled
        ? '<div class="payacts"><button class="btn btn--signal" id="rf-query" ' +
          'onclick="refreshCancelRefund()">重新核对退款</button></div>'
        : '') +
      (rec.paidCents !== undefined
        ? '<div class="rec" id="rf-reconcile">' +
            '<div class="l"><span>收款</span><b id="rec-paid">' + money(rec.paidCents) + '</b></div>' +
            '<div class="l"><span>退款</span><b id="rec-refunded">' + money(rec.refundedCents) + '</b></div>' +
            '<div class="l"><span>净收</span><b id="rec-net">' + money(rec.netCents) + '</b></div>' +
            '<div class="l"><span>剩余可退</span><b id="rec-refundable">' + money(rec.refundableCents) + '</b></div>' +
          '</div>'
        : '') +
      '</div>';
  }

  /* ---------------- 少餐售后 ----------------
   * 只对「已送达」开放。金额由服务端按下单快照算好（商品实付分摊到每一份），
   * 页面只负责让学生挑份数、写原因；包装费与配送费不在可退范围。
   */
  function asTag(status) {
    return {
      pending: { label: '待商家审核', cls: 'wait' },
      rejected: { label: '已驳回', cls: 'bad' },
      processing: { label: '退款处理中', cls: 'wait' },
      succeeded: { label: '已退款', cls: 'ok' },
      failed: { label: '退款失败', cls: 'bad' }
    }[status] || { label: status, cls: 'wait' };
  }

  function afterSalesHTML(o) {
    var as = S.afterSales;
    if (o.status !== 'delivered' || !as) return '';
    var sum = as.summary || { lines: [], requests: [] };
    var lines = (sum.lines || []).filter(function (l) { return l.refundableQty > 0; });
    var reqs = as.requests || [];

    var picked = Object.keys(S.asQty).reduce(function (a, k) {
      a[k] = Number(S.asQty[k]) || 0;
      return a;
    }, {});
    var anyPicked = Object.keys(picked).some(function (k) { return picked[k] > 0; });

    return '<div class="card as-box" id="as-box" style="margin-top:12px">' +
      '<div class="row" style="padding:12px 16px 0"><div class="grow">' +
        '<div class="t">少餐售后</div>' +
        '<div class="s">按你下单时的价格和优惠算，包装费与配送费不退</div>' +
      '</div></div>' +
      '<div class="as-sum" id="as-summary">' +
        '<span>商品实付 <b id="as-item-paid">' + money(sum.itemPaidCents || 0) + '</b></span>' +
        '<span>已退 <b id="as-refunded">' + money(sum.refundedCents || 0) + '</b></span>' +
        '<span>申请中 <b id="as-occupied">' + money(sum.occupiedCents || 0) + '</b></span>' +
        '<span>可申请 <b id="as-remaining">' + money(sum.remainingCents || 0) + '</b></span>' +
      '</div>' +
      (lines.length
        ? '<div class="as-lines">' + lines.map(function (l) {
            var max = l.refundableQty;
            var cur = Math.min(picked[l.lineId] || 0, max);
            return '<div class="as-line" id="as-line-' + l.lineId + '" data-max="' + max + '">' +
              '<div class="g"><b>' + esc(l.name) + '</b>' +
                '<div class="sp" id="as-line-meta-' + l.lineId + '" data-left="' + max + '"' +
                  ' data-refundable="' + l.refundableCents + '">下单单价 ' + money(l.unitPriceCents) +
                  '/份 · 剩余 ' + max + ' 份 · 可申请 ' + money(l.refundableCents) + '</div></div>' +
              '<input class="as-qty" id="as-qty-' + l.lineId + '" type="number" min="0" max="' + max + '"' +
                ' value="' + cur + '" oninput="onAfterSalesQty(' + l.lineId + ', this.value)">' +
            '</div>';
          }).join('') + '</div>' +
          '<input class="as-reason" id="as-reason" maxlength="200" placeholder="说明少了什么，例如：只收到两份"' +
            ' value="' + esc(S.asReason) + '" oninput="onAfterSalesReason(this.value)">' +
          '<button class="btn btn--ink" id="as-submit" style="margin:10px 16px 14px;width:calc(100% - 32px)"' +
            (S.asBusy ? ' disabled' : '') + ' onclick="submitAfterSales()">' +
            (S.asBusy ? '提交中…' : '提交售后申请') + '</button>'
        : '<p class="small muted" style="padding:10px 16px">这一单的可退份数已经全部申请过了。</p>') +
      (reqs.length
        ? '<div class="as-reqs" id="as-reqs">' + reqs.map(function (r) {
            var t = asTag(r.status);
            return '<div class="qrow" id="as-req-' + esc(r.requestNo) + '" data-status="' + esc(r.status) + '">' +
              '<div class="g"><b>' + esc((r.items || []).map(function (i) { return i.name + ' ×' + i.qty; }).join('、')) +
                '</b><div class="sp">' + esc(r.statusLabel) + ' · ' + esc(r.reason) + '</div></div>' +
              '<span class="lt">' + money(r.amountCents) + '</span></div>';
          }).join('') + '</div>'
        : '') +
    '</div>';
  }

  function onAfterSalesQty(lineId, v) { S.asQty[lineId] = v; }
  function onAfterSalesReason(v) { S.asReason = v; }

  async function submitAfterSales() {
    if (S.asBusy) return;
    var items = Object.keys(S.asQty).map(function (k) {
      return { lineId: Number(k), qty: Number(S.asQty[k]) || 0 };
    }).filter(function (i) { return i.qty > 0; });
    if (!items.length) { UI.toast('先选要退的份数'); return; }
    if (!String(S.asReason || '').trim()) { UI.toast('写一句少餐原因'); return; }
    S.asBusy = true; render();
    try {
      await Api.post('/api/orders/' + encodeURIComponent(no) + '/after-sales', {
        items: items, reason: String(S.asReason).trim()
      });
      UI.toast('已提交，等商家处理');
      S.asQty = {}; S.asReason = '';
      await load();
    } catch (e) {
      UI.toast(e.message || '提交没有完成');
    } finally {
      S.asBusy = false; render();
    }
  }

  /* ---------------- 学生取消 ----------------
   * 两种订单能取消：「待支付」（没付过钱，取消不产生任何扣款）和
   * 「已支付 · 待商家接单」（走全额退款）。两者都要和支付/接单抢同一把锁：
   * 服务端用条件更新保证只有一个生效。页面只做两件事 ——
   * 让本人再确认一次，然后把结论原样显示（取消与退款是两条状态）。
   * 支付结果未知（确认中）时不出取消按钮：服务端也会拦，先核对原尝试。
   */
  function cancelAreaHTML(o) {
    var unpaid = o.publicStatus === 'pending_payment';
    var paidPending = o.publicStatus === 'pending_acceptance';
    if (!unpaid && !paidPending) return '';
    if (!S.demoEnabled) {
      return '<p class="small muted" id="cancel-unavailable">' +
        '当前不是本机演示模式，取消' + (paidPending ? '（含模拟退款）' : '') + '不可用。</p>';
    }
    if (S.cancelling) {
      return '<div class="payacts" id="cancel-busy"><span class="small muted">正在取消…</span></div>';
    }
    if (!S.cancelOpen) {
      return '<div class="payacts" id="cancel-acts">' +
        '<button class="btn btn--ghost" id="cancel-btn" onclick="openCancel()">取消订单</button></div>';
    }
    return '<div class="cancel-box" id="cancel-sheet">' +
      '<b>确认取消这一单？</b>' +
      '<p>' + (paidPending
        ? '取消后商家不能再接单或出餐，这一单不会派给骑手，' +
          '并按你实付的 ' + money(o.amounts.totalCents) + ' 全额退回（本地模拟，不产生真实资金流）。'
        : '这一单还没有付款，取消后不会再产生扣款，商家不会再接单或出餐。') + '</p>' +
      '<label class="rj-lb" for="cancel-reason">说明（可选，最多 100 字）</label>' +
      '<input class="rj-in" id="cancel-reason" maxlength="100" placeholder="例如：点错了，不想要了" ' +
        'value="' + esc(S.cancelReason) + '" oninput="onCancelReason(this.value)">' +
      '<div class="payacts">' +
        '<button class="btn btn--ghost" id="cancel-giveup" onclick="closeCancel()">再想想</button>' +
        '<button class="btn btn--signal" id="cancel-confirm" onclick="submitCancel()">确认取消</button>' +
      '</div></div>';
  }

  function onCancelReason(v) { S.cancelReason = v; }
  function openCancel() { S.cancelOpen = true; render(); }
  function closeCancel() { S.cancelOpen = false; S.cancelReason = ''; render(); }

  /* 「重新核对退款」：对已取消的单再提交一次取消请求。
     服务端认出这是同一条退款，只会查询原尝试，不会发起第二笔。 */
  async function refreshCancelRefund() {
    if (S.cancelling) return;
    S.cancelling = true;
    render();
    try {
      var r = await Api.post('/api/orders/' + encodeURIComponent(no) + '/cancel', {});
      S.order = r.order;
      UI.toast(r.refund && r.refund.status === 'succeeded'
        ? '已按原退款号核对：退款成功'
        : '已按原退款号核对，渠道还没有结论');
      await load();
    } catch (e) {
      UI.toast(e.message || '核对没有完成');
    } finally {
      S.cancelling = false;
      render();
    }
  }

  async function submitCancel() {
    if (S.cancelling) return;
    S.cancelling = true;
    render();
    try {
      var r = await Api.post('/api/orders/' + encodeURIComponent(no) + '/cancel', {
        reason: String(S.cancelReason || '').trim()
      });
      S.order = r.order;
      S.cancelOpen = false; S.cancelReason = '';
      if (r.refund && r.refund.status === 'succeeded') {
        UI.toast('已取消，退款 ' + money(r.refund.amountCents) + ' 已退回');
      } else if (r.refund && r.refund.status === 'failed') {
        UI.toast('已取消，但这次退款没有成功');
      } else if (r.refund) {
        UI.toast('已取消，退款正在处理中');
      } else {
        UI.toast('已取消，这一单没有产生扣款');
      }
      await load();
    } catch (e) {
      UI.toast(e.message || '取消没有完成');
    } finally {
      S.cancelling = false;
      render();
    }
  }

  /* 支付模块：四种可见状态 —— 待支付 / 确认中 / 失败可重试 / 已支付。
     已支付之后商家把单推进到制作中、已出餐，这里仍然是「已支付」：
     金额与流水不变，也不再提供任何付款入口。 */
  function payBoxHTML(o) {
    var paid = !!PAID[o.status];
    var p = S.payments || { attempts: [], transaction: null };
    var last = p.attempts.length ? p.attempts[p.attempts.length - 1] : null;

    /* 学生已取消：钱收过、退款另有状态。这一块只显示取消结论与退款进度，
       不出现任何付款入口。 */
    if (o.status === 'cancelled') {
      var cBox = refundHTML(o, p, 'cancelled');
      return cBox || '<div class="paybox paid" id="pay-box" data-state="cancelled" ' +
        'data-stage="cancelled"><b>订单已取消</b>' +
        '<p>这一单已经取消，商家不会再接单或出餐。</p></div>';
    }

    if (paid) {
      var rfBox = refundHTML(o, p);
      /* 已拒单：退款块就是全部结论，不再叠一个「已支付」框 */
      if (rfBox) return rfBox;
      /* 待接单的状态文案本身已经以「已支付 ·」开头，别再加一次前缀 */
      var label = statusText(o);
      var head = label.indexOf('已支付') === 0 ? label : '已支付 · ' + label;
      return '<div class="paybox paid" id="pay-box" data-state="paid" data-stage="' + esc(o.status) + '">' +
        '<b>' + esc(head) + '</b>' +
        '<p>实付 ' + money(o.amounts.totalCents) + '（下单快照金额）' +
          (p.transaction ? '，流水 ' + esc(p.transaction.txnNo) : '') + '</p>' +
        '<p class="small muted">商家推进履约不改金额、不重开付款；' +
          (o.publicStatus === 'pending_acceptance'
            ? '商家接单前可以取消，取消后按实付金额全额退回。'
            : '拒单退款只对未接单的单开放。') + '</p>' +
        cancelAreaHTML(o) +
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
          money(o.amounts.totalCents) + '</button>' +
      /* 已有尝试都明确失败：允许取消（#38），失败尝试原样保留 */
      cancelAreaHTML(o) +
      '</div>';
    }

    return '<div class="paybox" id="pay-box" data-state="pending">' +
      '<b>待支付 ' + money(o.amounts.totalCents) + '</b>' +
      '<p>金额取自下单时的订单快照，不按当前菜单重新计价。</p>' +
      '<button class="btn btn--signal" id="pay-btn" onclick="pay(false)">模拟支付</button>' +
      '<p class="small muted">这是本机模拟支付，不接真实支付渠道，不产生真实扣款。</p>' +
      /* 还没付钱也能取消（#38）：取消不产生任何扣款 */
      cancelAreaHTML(o) +
      '</div>';
  }

  function goHome() { location.href = '/'; }

  $('#status').innerHTML = UI.statusHTML();
  g.retry = retry; g.goHome = goHome; g.pickIdentity = pickIdentity;
  g.pay = pay; g.queryPayments = queryPayments;
  g.onAfterSalesQty = onAfterSalesQty;
  g.onAfterSalesReason = onAfterSalesReason;
  g.submitAfterSales = submitAfterSales;
  g.openCancel = openCancel; g.closeCancel = closeCancel;
  g.onCancelReason = onCancelReason; g.submitCancel = submitCancel;
  g.refreshCancelRefund = refreshCancelRefund;

  (async function boot() {
    await loadSession();
    await load();
  })();
})(window);
