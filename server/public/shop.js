/* 门店页：地址栏带 site / building / shop 三件事。
 *
 * 三个参数必须一起送到服务端 —— 菜单本身由 shop 决定，
 * 但「送不送这栋楼、配送费多少、多久送到」由「店 × 楼」决定，
 * 缺任何一个都算不出正确的页面，所以缺参数直接报错，不做默认值兜底。
 */
(function (g) {
  var CART_KEY = 'dshServerCart';

  var Q = new URLSearchParams(location.search);
  var IDs = {
    siteId: Q.get('site') || '',
    buildingId: Q.get('building') || '',
    shopId: Q.get('shop') || ''
  };

  var S = { state: 'boot', data: null, error: null };
  var local = { cat: '全部' };
  var cart = { shopId: '', items: {} };

  var $ = UI.$, esc = UI.esc, money = Api.money, yuan = Api.yuan;

  /* ---------------- 购物车（只在本地，不落库） ---------------- */

  function loadCart() {
    try {
      var raw = JSON.parse(localStorage.getItem(CART_KEY) || 'null');
      if (raw && raw.shopId === IDs.shopId && raw.items) cart = raw;
    } catch (e) { /* 忽略损坏的本地数据 */ }
    if (cart.shopId !== IDs.shopId) cart = { shopId: IDs.shopId, items: {} };
    /* 结算页要拿这三件事去换报价，进店时就把校区与楼栋记进购物车 */
    cart.siteId = IDs.siteId;
    cart.buildingId = IDs.buildingId;
  }
  function saveCart() {
    try { localStorage.setItem(CART_KEY, JSON.stringify(cart)); } catch (e) {}
  }
  function qtyOf(dishId) { return cart.items[dishId] || 0; }
  function cartCount() {
    return Object.keys(cart.items).reduce(function (a, k) { return a + cart.items[k]; }, 0);
  }
  function cartSubtotal() {
    if (!S.data) return 0;
    return S.data.dishes.reduce(function (a, d) {
      return a + (cart.items[d.id] || 0) * d.priceCents;
    }, 0);
  }

  function add(dishId) {
    var d = (S.data && S.data.dishes || []).filter(function (x) { return x.id === dishId; })[0];
    if (!d) return;
    if (!isOpen()) { UI.toast(stateLabel() + '，现在不能加购'); return; }
    if (d.soldOut) { UI.toast(d.name + ' 已售罄'); return; }
    var now = qtyOf(dishId);
    if (d.stock > 0 && now + 1 > d.stock) { UI.toast(d.name + ' 只剩 ' + d.stock + ' 份'); return; }
    cart.items[dishId] = now + 1;
    saveCart(); renderBottom(); renderDishes();
  }
  function sub(dishId) {
    var now = qtyOf(dishId);
    if (now <= 0) return;
    if (now === 1) delete cart.items[dishId]; else cart.items[dishId] = now - 1;
    saveCart(); renderBottom(); renderDishes();
  }

  /* ---------------- 取数 ---------------- */

  function isOpen() { return !!(S.data && S.data.shop.status === 'open'); }
  function stateLabel() {
    if (!S.data) return '';
    return S.data.shop.status === 'paused' ? '商家暂停接单' : '商家休息中';
  }

  async function load() {
    if (!IDs.siteId || !IDs.buildingId || !IDs.shopId) {
      S.state = 'error';
      S.error = new Api.ApiFail(0, 'MISSING_PARAM', '地址里缺少 site / building / shop，无法确定这是哪家店在哪栋楼的菜单');
      render(); return;
    }
    S.state = 'loading'; S.error = null;
    render();
    try {
      S.data = await Api.call('/api/shops/' + encodeURIComponent(IDs.shopId), {
        siteId: IDs.siteId, buildingId: IDs.buildingId
      });
      S.state = 'ready';
      local.cat = '全部';
      loadCart();
      /* 记下「学生此刻看到的价」：结算页据此判断商家有没有改价。
         这里只有商品小计——真正的合计由服务端报价给。 */
      saveSeenPrices();
    } catch (e) {
      S.error = e; S.state = 'error'; S.data = null;
    }
    render();
  }
  function retry() { load(); }

  /* ---------------- 渲染 ---------------- */

  function render() {
    renderBar();
    var page = $('#page');
    page.className = 'page' + (S.state === 'ready' ? '' : ' page--nobar');
    page.innerHTML = bodyHTML();
    renderBottom();
  }

  function renderBar() {
    /* 报错时如果服务端把店名带回来了（比如「不配送到此楼栋」），
       标题就写店名，不要笼统地写「门店」 */
    var title = S.data ? S.data.shop.name
      : (S.error && S.error.details && S.error.details.shopName) || '门店';
    $('#bar').innerHTML = '<div class="appbar appbar--left">' +
      '<button class="icon-btn" onclick="goHome()" aria-label="返回">' + UI.ic('back', 21) + '</button>' +
      '<h1>' + esc(title) + '</h1><span></span></div>';
  }

  function bodyHTML() {
    if (S.state === 'boot' || S.state === 'loading') {
      return '<div class="loading">' + UI.ic('refresh', 18) + '正在读取门店菜单…</div>' +
        '<div class="skel"></div><div class="skel"></div><div class="skel"></div>';
    }
    if (S.state === 'error') return errorHTML();

    var d = S.data, sh = d.shop, del = d.delivery;

    var cats = ['全部'];
    d.dishes.forEach(function (x) { if (cats.indexOf(x.category) < 0) cats.push(x.category); });
    var cat = cats.indexOf(local.cat) >= 0 ? local.cat : '全部';

    var head = '<div class="shop-head" id="shop-meta"' +
        ' data-shop="' + esc(sh.id) + '" data-status="' + esc(sh.status) + '"' +
        ' data-min="' + sh.minOrderCents + '" data-fee="' + del.deliveryFeeCents + '" data-eta="' + del.etaMinutes + '">' +
      '<div class="m">起送 <b>' + yuan(sh.minOrderCents) + '</b><span class="dot2">·</span>' +
        '配送 ' + (del.freeDelivery
          ? '<b style="color:var(--jade);font-family:var(--font)">免配送费</b>'
          : '<b>' + yuan(del.deliveryFeeCents) + '</b>') +
        '<span class="dot2">·</span>约 <b>' + del.etaMinutes + '</b> 分钟' +
        '<span class="dot2">·</span><span>' + esc(sh.category) + '</span></div>' +
      '<div class="to">送到 <b>' + esc(d.site.name) + ' · ' + esc(d.building.name) + '</b></div>' +
    '</div>';

    var closed = isOpen() ? '' : '<div class="closedbar" id="shop-closed">' +
      UI.ic(sh.status === 'paused' ? 'ban' : 'clock', 16) +
      '<span>' + (sh.status === 'paused'
        ? '商家暂停接单，现在不能下单。菜单照常显示，恢复营业后可继续选餐。'
        : '商家休息中，现在不能下单。可以先看菜单。') +
      (sh.notice ? '（' + esc(sh.notice) + '）' : '') + '</span></div>';

    return head + closed +
      '<div class="cat">' + cats.map(function (c) {
        return '<button class="' + (c === cat ? 'on' : '') + '" onclick="setCat(\'' + esc(c) + '\')">' + esc(c) + '</button>';
      }).join('') + '</div>' +
      '<div id="dishes">' + dishesHTML(cat) + '</div>';
  }

  function dishesHTML(cat) {
    var d = S.data;
    var items = d.dishes.filter(function (x) { return cat === '全部' || x.category === cat; });
    if (!items.length) {
      return '<div class="empty">' + UI.ic('box', 30) + '<b>这一类还没有菜</b><p>换个分类看看。</p></div>';
    }
    var open = isOpen();
    return items.map(function (x) {
      var q = qtyOf(x.id);
      var act;
      if (x.soldOut) act = '<span class="soldout" id="soldout-' + esc(x.id) + '">售罄</span>';
      else if (!open) act = '<span class="soldout">' + (d.shop.status === 'paused' ? '暂停接单' : '休息中') + '</span>';
      else if (q > 0) {
        act = '<span class="step" id="step-' + esc(x.id) + '">' +
          '<button onclick="sub(\'' + esc(x.id) + '\')" aria-label="减一份">−</button>' +
          '<span>' + q + '</span>' +
          '<button onclick="add(\'' + esc(x.id) + '\')" aria-label="加一份">+</button></span>';
      } else {
        act = '<button class="addbtn" id="add-' + esc(x.id) + '" aria-label="加入 ' + esc(x.name) + '"' +
          ' onclick="add(\'' + esc(x.id) + '\')">' + UI.ic('plus', 15) + '</button>';
      }
      return '<div class="dish" id="dish-' + esc(x.id) + '" data-dish="' + esc(x.id) + '" data-price="' + x.priceCents + '">' +
        '<span class="pic">' + esc(x.name.slice(0, 1)) + '</span>' +
        '<div class="g"><b>' + esc(x.name) + '</b>' +
          '<div class="sp">' + esc(x.spec) + (x.stock > 0 && !x.soldOut ? ' · 剩 ' + x.stock + ' 份' : '') + '</div>' +
          '<div class="pr" id="price-' + esc(x.id) + '">' + money(x.priceCents) + '</div></div>' +
        '<div class="act">' + act + '</div>' +
      '</div>';
    }).join('');
  }

  function renderDishes() {
    var box = $('#dishes');
    if (box) box.innerHTML = dishesHTML(local.cat);
  }

  function renderBottom() {
    var box = $('#bottom');
    if (!box) return;
    if (S.state !== 'ready' || !S.data) { box.innerHTML = ''; return; }

    var d = S.data, sh = d.shop;
    var sub = cartSubtotal(), count = cartCount();
    var gap = Math.max(0, sh.minOrderCents - sub);
    var open = isOpen();
    var ready = open && count > 0 && gap === 0;

    var line;
    if (!open) line = stateLabel() + '，暂不能下单';
    else if (!count) line = '还没选餐';
    else if (gap > 0) line = '还差 ' + money(gap) + ' 起送 · ' + count + ' 件';
    else line = '已满足起送 · ' + count + ' 件';

    /* 能结算才给按钮：金额与能否下单都以服务端报价为准，
       这里只是不让人点了白跑一趟 */
    var action = ready
      ? '<button class="btn btn--signal" id="checkout" onclick="goCheckout()">去结算</button>'
      : '<button class="btn btn--ghost" id="checkout" disabled>' +
          (!open ? '暂不接单' : !count ? '还没选餐' : '差 ' + money(gap) + ' 起送') + '</button>';

    box.innerHTML = '<div class="cartbar" id="cartbar">' +
      '<div class="g"><div class="v" id="cart-sub">' + money(sub) + '</div>' +
        '<div class="s" id="cart-hint">' + esc(line) + '</div></div>' +
      action +
    '</div>';
  }

  /* 记住这次看到的菜价与商品小计，供结算页比对「商家改价」 */
  function saveSeenPrices() {
    if (!S.data) return;
    var items = {};
    S.data.dishes.forEach(function (d) { items[d.id] = d.priceCents; });
    var sub = 0;
    Object.keys(cart.items).forEach(function (id) {
      if (items[id] != null) sub += items[id] * cart.items[id];
    });
    try {
      localStorage.setItem('dshQuoteSeen', JSON.stringify({
        shopId: IDs.shopId, items: items, subtotalCents: sub, totalCents: null,
        at: new Date().toISOString()
      }));
    } catch (e) {}
  }

  function goCheckout() {
    location.href = '/checkout.html?site=' + encodeURIComponent(IDs.siteId) +
      '&building=' + encodeURIComponent(IDs.buildingId) +
      '&shop=' + encodeURIComponent(IDs.shopId);
  }

  function errorHTML() {
    var e = S.error || {};

    if (e.isNetwork) {
      return '<div class="retrybox" id="load-fail">' + UI.ic('alert', 28) +
        '<b>门店加载失败</b>' +
        '<p>没能连上服务端，菜单可能已经过期。请确认服务已启动后重试。</p>' +
        '<div class="why">' + esc(e.code || 'NETWORK') + ' · ' + esc(e.message || '') + '</div>' +
        '<button class="btn btn--signal" id="retry" style="margin-top:4px" onclick="retry()">' + UI.ic('refresh', 17) + '重新加载</button>' +
        '<button class="btn btn--ghost" style="margin-top:8px" onclick="goHome()">回首页</button>' +
        '</div>';
    }

    /* 不配送：门店存在、校区也对，就是这栋楼不在它的配送范围里。
       这里要把「它到底送哪几栋」列出来，学生才知道该换到哪栋。 */
    if (e.code === 'NOT_DELIVERABLE') {
      var det = e.details || {};
      var reach = det.deliverableBuildings || [];
      return '<div class="closedbar" id="not-deliverable">' + UI.ic('ban', 16) +
          '<span>「' + esc(det.shopName || '这家店') + '」不送' + esc(det.buildingName || '这栋楼') + '，现在不能下单。</span></div>' +
        '<div class="empty" id="undeliverable">' + UI.ic('pin', 30) +
          '<b>当前门店不配送到此楼栋</b>' +
          '<p>' + esc(det.shopName || '这家店') + ' 目前只送：' +
            (reach.length
              ? reach.map(function (b) { return esc(b.name) + '（配送 ' + (b.deliveryFeeCents === 0 ? '免配送费' : yuan(b.deliveryFeeCents)) + ' · 约 ' + b.etaMinutes + ' 分钟）'; }).join('、')
              : '暂无可送楼栋') +
          '。换一栋楼就能继续。</p>' +
          '<button class="btn btn--ink" style="margin-top:6px" onclick="goHome(true)">切换楼栋</button>' +
        '</div>';
    }

    var explain = {
      SHOP_SITE_MISMATCH: '请求里的楼栋和门店分属两个校区。服务端按门店的归属拒绝了这次查询，没有返回菜单。',
      BUILDING_SITE_MISMATCH: '请求里的楼栋不属于这个校区。两个校区都有「7 号楼」，混用会查出另一所学校的门店。',
      SHOP_NOT_FOUND: '服务端没有这家门店。',
      BUILDING_NOT_FOUND: '服务端没有这栋楼。',
      SITE_NOT_FOUND: '服务端没有这个校区。',
      MISSING_PARAM: '地址里缺少必要的参数，无法确定这是哪家店在哪栋楼的菜单。'
    }[e.code] || '服务端拒绝了这次请求。';

    return '<div class="errbox" id="load-fail">' + UI.ic('alert', 17) +
        '<div><b>' + esc(explain) + '</b>' +
        '<p>' + esc(e.message || '') + '</p>' +
        '<p class="mono" style="opacity:.75;margin-top:4px">' + esc(e.code || '') +
          (e.status ? ' · HTTP ' + e.status : '') + '</p>' +
        '<p class="mono" style="opacity:.6;margin-top:2px">' +
          'site=' + esc(IDs.siteId) + ' building=' + esc(IDs.buildingId) + ' shop=' + esc(IDs.shopId) + '</p></div>' +
      '</div>' +
      '<div class="center" style="gap:8px;padding:6px 0 20px">' +
        '<button class="btn btn--ink" onclick="goHome(true)">回到首页重选</button>' +
        '<button class="btn btn--ghost" onclick="retry()">原样重试</button>' +
      '</div>';
  }

  /* ---------------- 交互 ---------------- */

  function setCat(c) { local.cat = c; render(); }
  function goHome(openPicker) {
    location.href = '/' + (openPicker ? '?pick=1' : '');
  }

  g.add = add; g.sub = sub; g.setCat = setCat; g.retry = retry; g.goHome = goHome;
  g.goCheckout = goCheckout;

  $('#status').innerHTML = UI.statusHTML();
  load();
})(window);
