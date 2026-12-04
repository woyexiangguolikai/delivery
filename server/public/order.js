/* 订单详情：按订单号从服务端读，只读。
 *
 * 身份只由请求头决定（本地测试用 X-Student-Id）。换一个学生身份读别人的单，
 * 服务端回 404 —— 页面照实说「不存在或不属于当前学生」，不猜。
 */
(function (g) {
  var Q = new URLSearchParams(location.search);
  if (Q.get('stu')) {
    try { localStorage.setItem('dshStudentId', Q.get('stu')); } catch (e) {}
  }

  var no = Q.get('no') || '';
  var S = { phase: 'boot', order: null, error: null };

  var $ = UI.$, esc = UI.esc, money = Api.money;

  async function load() {
    if (!no) { S.phase = 'missing'; render(); return; }
    S.phase = 'loading'; render();
    try {
      var r = await Api.call('/api/orders/' + encodeURIComponent(no));
      S.order = r.order; S.error = null; S.phase = 'ready';
    } catch (e) {
      S.order = null; S.error = e; S.phase = 'error';
    }
    render();
  }
  function retry() { load(); }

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
          ? '订单号不存在，或者它属于另一个本地测试学生。当前身份看不到别人的订单。'
          : esc(e.message || '')) + '</p>' +
        '<div class="why">' + esc(e.code || '') + (e.status ? ' · HTTP ' + e.status : '') +
        '<br>当前身份 ' + esc(Api.identity()) + '</div>' +
        '<button class="btn btn--ink" id="retry" style="margin-top:4px" onclick="retry()">重试</button>' +
        '<button class="btn btn--ghost" style="margin-top:8px" onclick="goHome()">回首页</button>' +
        '</div>';
    }

    var o = S.order;
    var pending = o.status === 'pending_payment';

    return '<div class="order-hero" id="order-hero" data-status="' + esc(o.status) + '">' +
        '<div class="st">' + (pending ? '待支付' : o.status) + '</div>' +
        '<p>' + (pending
          ? '订单已创建，价格已锁定。支付通道留到后续 Issue，现在不用付款。'
          : '订单状态：' + esc(o.status)) + '</p>' +
        '<div class="no mono" id="order-no">' + esc(o.no) + '</div>' +
        '<div class="at">' + esc(clock(o.createdAt)) + ' 下单</div>' +
      '</div>' +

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

      '<p class="small muted" style="margin:16px 2px;line-height:1.7">' +
        '本页只读。当前本地测试身份：<span class="mono">' + esc(o.studentId) + '</span>' +
        '（换成另一个身份打开这个订单号会被服务端拒绝）。</p>';
  }

  function goHome() { location.href = '/'; }

  $('#status').innerHTML = UI.statusHTML();
  g.retry = retry; g.goHome = goHome;
  load();
})(window);
