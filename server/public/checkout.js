/* 结算页：向服务端要报价，页面只负责展示与让用户改。
 *
 * 几条不能含糊的地方：
 *   1. 金额一律来自 /api/quote，页面不自己算合计；
 *   2. 换楼、改数量、返回本页（含 bfcache）都要重新报价；
 *   3. 报价被拒时购物车不动，页面要说清原因、给一个能立刻动手的入口；
 *   4. 商家改价要让学生看见「哪道菜变了、总额怎么变」——
 *      对照的是他上一次看到的价（门店页或上一次报价时记下的）。
 */
(function (g) {
  var CART_KEY = 'dshServerCart';
  var SEEN_KEY = 'dshQuoteSeen';
  var ORDER_TOKEN_KEY = 'dshOrderToken';

  var Q = new URLSearchParams(location.search);
  var S = {
    siteId: Q.get('site') || '',
    buildingId: Q.get('building') || '',
    shopId: Q.get('shop') || ''
  };

  var cart = { shopId: '', items: {} };
  var state = {
    phase: 'boot',        // boot | loading | ready | blocked | empty
    quote: null,
    menu: null,           // 门店详情（报价被拒时用来显示菜名与单价）
    error: null,
    change: null,         // 商家改价：{ items:[...], totalFrom, totalTo, ... }
    quoteChanged: null,   // 确认时服务端发现报价变了：{ changes:[...], expected, actual }
    submitting: false,
    note: '',             // 备注：随这一单提交一次，不参与报价
    session: null,        // 服务端会话里的学生，没有就是 null
    demoEnabled: false,   // 本机测试模式下才给「选测试身份」的入口
    sites: [],
    bldgs: {}
  };

  var $ = UI.$, esc = UI.esc, money = Api.money;
  var reqSeq = 0;

  /* ---------------- 本地数据 ---------------- */

  function loadCart() {
    try {
      var raw = JSON.parse(localStorage.getItem(CART_KEY) || 'null');
      if (raw && raw.shopId === S.shopId && raw.items) cart = raw;
    } catch (e) { /* 忽略损坏的本地数据 */ }
    if (cart.shopId !== S.shopId) cart = { shopId: S.shopId, items: {} };
    /* 地址栏没带校区/楼栋时，用购物车里记的那一份兜底 */
    if (!S.siteId && cart.siteId) S.siteId = cart.siteId;
    if (!S.buildingId && cart.buildingId) S.buildingId = cart.buildingId;
  }
  function saveCart() {
    cart.siteId = S.siteId;
    cart.buildingId = S.buildingId;
    try { localStorage.setItem(CART_KEY, JSON.stringify(cart)); } catch (e) {}
  }
  function cartItems() {
    return Object.keys(cart.items)
      .filter(function (id) { return cart.items[id] > 0; })
      .map(function (id) { return { dishId: id, qty: cart.items[id] }; });
  }

  /* 备注只改 state，不触发重渲染：正在输入的框不该被整页重绘抢焦点。
     提交时以输入框里的实际内容为准 —— 事件没触发也不会漏字。 */
  function setNote(v) { state.note = String(v == null ? '' : v).slice(0, 100); }
  function currentNote() {
    var el = document.querySelector('#order-note');
    var v = el ? el.value : (state.note || '');
    return String(v || '').trim().slice(0, 100);
  }
  function qtyOf(id) { return cart.items[id] || 0; }
  function totalQty() {
    return Object.keys(cart.items).reduce(function (a, k) { return a + cart.items[k]; }, 0);
  }

  function loadSeen() {
    try { return JSON.parse(localStorage.getItem(SEEN_KEY) || 'null'); } catch (e) { return null; }
  }
  function saveSeen(obj) {
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(obj)); } catch (e) {}
  }

  /* ---------------- 取数 ---------------- */

  async function boot() {
    loadCart();
    await loadSession();
    if (!cartItems().length) { state.phase = 'empty'; render(); return; }
    state.phase = 'loading';
    render();

    /* 选择器需要校区与楼栋；拿不到不影响报价 */
    try {
      var sitesRes = await Api.call('/api/sites');
      state.sites = sitesRes.sites || [];
      var lists = await Promise.all(state.sites.map(function (s) {
        return Api.call('/api/sites/' + encodeURIComponent(s.id) + '/buildings');
      }));
      state.sites.forEach(function (s, i) { state.bldgs[s.id] = (lists[i] && lists[i].buildings) || []; });
    } catch (e) { state.sites = []; }

    await refresh();
  }

  /* 会话与模式：能不能下单不取决于页面，取决于服务端有没有认出一个学生 */
  async function loadSession() {
    try {
      var h = await Api.call('/api/health');
      state.demoEnabled = !!(h && h.mode && h.mode.demoEnabled);
    } catch (e) { state.demoEnabled = false; }
    state.session = await Api.session().catch(function () { return null; });
  }

  async function pickIdentity(studentId) {
    try {
      state.session = await Api.startSession(studentId);
      UI.toast('已建立会话：' + (state.session.studentName || state.session.studentId));
      render();
    } catch (e) {
      UI.toast(e.message || '建立会话失败');
    }
  }

  async function refresh() {
    if (!cartItems().length) { state.phase = 'empty'; state.quote = null; render(); return; }

    var seq = ++reqSeq;
    state.phase = 'loading';
    render();

    /* 门店菜单与报价并行取：报价被拒时还要靠菜单显示菜名与单价 */
    var menuP = Api.call('/api/shops/' + encodeURIComponent(S.shopId), {
      siteId: S.siteId, buildingId: S.buildingId
    }).catch(function () { return null; });

    var quote = null, error = null;
    try {
      var r = await Api.post('/api/quote', {
        siteId: S.siteId, buildingId: S.buildingId, shopId: S.shopId, items: cartItems()
      });
      quote = r.quote;
    } catch (e) {
      error = e;
    }
    var menu = await menuP;
    if (seq !== reqSeq) return;   // 已经有更新的一次请求了，丢弃这次结果

    state.menu = menu;
    state.error = error;
    state.quote = quote;
    state.phase = quote ? 'ready' : 'blocked';

    if (quote) detectChange(quote);
    render();
  }

  /* 商家改价：与「学生上一次看到的价」比。
     这个快照由门店页在加载菜单时写入，结算页每次成功报价后更新。 */
  function detectChange(quote) {
    var seen = loadSeen();
    state.change = null;

    if (seen && seen.shopId === S.shopId && seen.items) {
      var diffs = [];
      quote.items.forEach(function (it) {
        var from = seen.items[it.dishId];
        if (typeof from === 'number' && from !== it.unitPriceCents) {
          diffs.push({
            dishId: it.dishId, name: it.name, qty: it.qty,
            from: from, to: it.unitPriceCents, delta: it.unitPriceCents - from
          });
        }
      });
      if (diffs.length) {
        /* 已经因为「确认时发现价格变了」弹过提示，就别再叠一条商家改价的横幅，
           两条说的是同一件事 */
        if (!state.quoteChanged) {
          state.change = {
            items: diffs,
            totalFrom: typeof seen.totalCents === 'number' ? seen.totalCents : null,
            totalTo: quote.amounts.totalCents,
            subtotalFrom: typeof seen.subtotalCents === 'number' ? seen.subtotalCents : null,
            subtotalTo: quote.amounts.subtotalCents
          };
        }
      }
    }

    saveSeen({
      shopId: S.shopId,
      items: quote.items.reduce(function (m, it) { m[it.dishId] = it.unitPriceCents; return m; }, {}),
      totalCents: quote.amounts.totalCents,
      subtotalCents: quote.amounts.subtotalCents,
      at: quote.quotedAt
    });
  }

  /* ---------------- 交互 ---------------- */

  function inc(dishId) {
    var d = menuDish(dishId);
    if (!d) return;
    var now = qtyOf(dishId);
    if (d.soldOut) { UI.toast(d.name + ' 已售罄'); return; }
    if (d.stock > 0 && now + 1 > d.stock) { UI.toast(d.name + ' 只剩 ' + d.stock + ' 份'); return; }
    cart.items[dishId] = now + 1;
    saveCart(); refresh();
  }
  function dec(dishId) {
    var now = qtyOf(dishId);
    if (now <= 0) return;
    if (now === 1) delete cart.items[dishId]; else cart.items[dishId] = now - 1;
    saveCart();
    if (!cartItems().length) { state.phase = 'empty'; state.quote = null; render(); return; }
    refresh();
  }
  function menuDish(dishId) {
    var list = (state.menu && state.menu.dishes) || [];
    return list.filter(function (d) { return d.id === dishId; })[0] || null;
  }

  function openBldg() {
    if (!state.sites.length) { UI.toast('楼栋列表没取到，回首页换一栋'); return; }
    var box = $('#bldgBody');
    box.innerHTML = state.sites.map(function (site) {
      var list = state.bldgs[site.id] || [];
      return '<div class="sec-t" style="margin-top:6px"><h2>' + esc(site.name) + '</h2>' +
          '<span>' + esc(site.city) + '</span></div>' +
        list.map(function (b) {
          var on = S.siteId === site.id && S.buildingId === b.id;
          return '<button class="opt' + (on ? ' on' : '') + '" id="pick-' + esc(site.id) + '-' + esc(b.id) + '" ' +
            'onclick="pick(\'' + esc(site.id) + '\',\'' + esc(b.id) + '\')">' +
            '<span class="rd"></span><span class="oi"><b>' + esc(b.name) + '</b>' +
            '<i>' + esc(site.name) + ' · 楼栋编号 ' + esc(b.id) + '</i></span></button>';
        }).join('');
    }).join('');
    UI.openSheet('bldg');
  }
  function closeBldg() { UI.closeSheet(); }

  async function pick(siteId, buildingId) {
    S.siteId = siteId; S.buildingId = buildingId;
    saveCart();
    /* 换楼后刷新仍停在这一栋：地址栏跟着改，购物车与页面状态都不丢 */
    var qs = '?site=' + encodeURIComponent(siteId) + '&building=' + encodeURIComponent(buildingId) +
      '&shop=' + encodeURIComponent(S.shopId);
    history.replaceState(null, '', '/checkout.html' + qs);
    UI.closeSheet();
    await refresh();
  }

  /* ---------------- 确认报价 → 创建待支付订单 ----------------
   *
   * 幂等键按「这一次提交」生成：内容（门店/楼栋/明细/合计）不变就复用同一个 token，
   * 所以双击、或超时后点重试，服务端认成同一次提交，只产生一笔订单；
   * 改了数量或换了楼栋，签名就变了，会用新的 token 变成一次独立下单。
   */
  function orderSignature(q) {
    return JSON.stringify({
      shopId: S.shopId,
      buildingId: S.buildingId,
      items: cartItems().slice().sort(function (a, b) { return a.dishId < b.dishId ? -1 : 1; }),
      total: q.amounts.totalCents,
      /* 备注算进「这一次提交」：改了备注再点，就是另一次提交，
         不该被当成同一笔把旧备注原样还回来 */
      note: currentNote()
    });
  }

  function newToken() {
    return 'tok-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function ensureClientToken(sig) {
    try {
      var raw = sessionStorage.getItem(ORDER_TOKEN_KEY);
      var obj = raw ? JSON.parse(raw) : null;
      if (obj && obj.sig === sig && obj.token) return obj.token;
      var token = newToken();
      sessionStorage.setItem(ORDER_TOKEN_KEY, JSON.stringify({ sig: sig, token: token }));
      return token;
    } catch (e) {
      return newToken();
    }
  }

  function clearClientToken() {
    try { sessionStorage.removeItem(ORDER_TOKEN_KEY); } catch (e) {}
  }

  async function confirmQuote() {
    if (state.phase !== 'ready' || !state.quote || state.submitting) return;
    if (!state.session) {
      UI.toast(state.demoEnabled ? '请先选择测试身份，再确认下单' : '当前环境没有可信身份，不能下单');
      return;
    }
    var q = state.quote;

    state.submitting = true;
    state.quoteChanged = null;
    render();

    try {
      var r = await Api.post('/api/orders', {
        siteId: S.siteId,
        buildingId: S.buildingId,
        shopId: S.shopId,
        items: cartItems(),
        clientToken: ensureClientToken(orderSignature(q)),
        note: currentNote(),
        /* 学生对过的价：服务端会拿它和自己重算的比 */
        expected: {
          totalCents: q.amounts.totalCents,
          subtotalCents: q.amounts.subtotalCents,
          packingCents: q.amounts.packingCents,
          deliveryCents: q.amounts.deliveryCents,
          discountCents: q.amounts.discountCents,
          items: q.items.map(function (it) {
            return { dishId: it.dishId, unitPriceCents: it.unitPriceCents };
          })
        }
      });

      /* 下单成功：清掉幂等键与购物车，进订单详情页 */
      clearClientToken();
      try { localStorage.removeItem(CART_KEY); localStorage.removeItem(SEEN_KEY); } catch (e) {}
      location.href = '/order.html?no=' + encodeURIComponent(r.order.no);
      return;
    } catch (e) {
      state.submitting = false;

      if (e.code === 'QUOTE_CHANGED') {
        /* 价格变了：把新金额拉回来展示，并列出变化原因，请学生再确认一次。
           这一次不建单。 */
        state.quoteChanged = {
          changes: (e.details && e.details.changes) || [],
          expected: e.details && e.details.expectedTotalCents,
          actual: e.details && e.details.actualTotalCents
        };
        state.change = null;
        await refresh();
        return;
      }

      if (e.code === 'SESSION_REQUIRED' || e.code === 'STUDENT_REQUIRED') {
        /* 会话失效（过期 / 服务换了环境）：回到「没有可信身份」的状态 */
        state.session = null;
        UI.toast('会话不可用，请重新选择测试身份');
        render();
        return;
      }

      state.error = e;
      state.quote = null;
      state.phase = 'blocked';
      render();
    }
  }

  function backToShop() {
    location.href = '/shop.html?site=' + encodeURIComponent(S.siteId) +
      '&building=' + encodeURIComponent(S.buildingId) +
      '&shop=' + encodeURIComponent(S.shopId);
  }

  /* ---------------- 渲染 ---------------- */

  function render() {
    $('#bar').innerHTML = '<div class="appbar appbar--left">' +
      '<button class="icon-btn" onclick="backToShop()" aria-label="返回">' + UI.ic('back', 21) + '</button>' +
      '<h1>确认订单</h1><span></span></div>';

    var page = $('#page');
    page.className = 'page' + (state.phase === 'ready' ? '' : ' page--nobar');
    page.innerHTML = bodyHTML();
    renderBottom();
  }

  /* 身份条：会话由服务端发放，页面只能「选一个测试身份建立会话」，
     不能声明自己是谁。非本机测试模式下根本没有这个入口。 */
  function identityBar() {
    var s = state.session;
    if (s && state.demoEnabled) {
      var other = s.studentId === 'stu-a' ? 'stu-b' : 'stu-a';
      return '<div class="idbar" id="identity-bar" data-student="' + esc(s.studentId) + '">' +
        '<span>' + UI.ic('user', 13) + '本地测试身份：' + esc(s.studentName || s.studentId) + '</span>' +
        '<button id="switch-student" onclick="pickIdentity(\'' + other + '\')">切换</button></div>';
    }
    if (state.demoEnabled) {
      return '<div class="idbar" id="identity-bar" data-student="">' +
        '<span>' + UI.ic('alert', 13) + '还没有测试会话，不能下单</span>' +
        '<span style="display:flex;gap:6px;flex:none">' +
        '<button id="session-stu-a" onclick="pickIdentity(\'stu-a\')">学生 A</button>' +
        '<button id="session-stu-b" onclick="pickIdentity(\'stu-b\')">学生 B</button></span></div>';
    }
    return '<div class="idbar" id="identity-bar" data-student="">' +
      '<span>' + UI.ic('ban', 13) + '未登录：当前环境没有可信身份，无法下单</span></div>';
  }

  function bodyHTML() {
    if (state.phase === 'boot' || state.phase === 'loading') {
      return '<div class="loading">' + UI.ic('refresh', 18) + '正在向服务端确认价格…</div>' +
        '<div class="skel"></div><div class="skel"></div>';
    }
    if (state.phase === 'empty') {
      return '<div class="empty" id="cart-empty">' + UI.ic('box', 30) +
        '<b>购物车是空的</b><p>回门店选几样菜，再来确认价格。</p>' +
        '<button class="btn btn--ink" style="margin-top:6px" onclick="backToShop()">去点餐</button></div>';
    }

    var html = identityBar();
    if (state.phase === 'blocked') html += blockBanner();

    var q = state.quote;
    var det = (state.error && state.error.details) || {};
    var siteOf = state.sites.filter(function (x) { return x.id === S.siteId; })[0];

    /* 报价被拒、菜单也取不到（比如不可送）时，店名与楼栋从错误详情里取，
       不要在页面上露出「门店 / •」这种内部占位 */
    var shopName = q ? q.shop.name
      : state.menu ? state.menu.shop.name
      : det.shopName || '当前门店';
    var siteName = q ? q.site.name
      : state.menu ? state.menu.site.name
      : siteOf ? siteOf.name : '';
    var bName = q ? q.building.name
      : state.menu ? state.menu.building.name
      : det.buildingName || '';
    var eta = q ? q.delivery.etaMinutes : (state.menu ? state.menu.delivery.etaMinutes : null);

    html += '<div class="shop-head" id="order-head" style="margin-top:4px">' +
      '<div class="m"><b style="font-family:var(--font);font-size:14.5px;color:var(--ink-1)">' + esc(shopName) + '</b>' +
        (eta ? '<span class="dot2">·</span><span>约 ' + eta + ' 分钟</span>' : '') + '</div>' +
      '<button class="addrline" id="pick-btn" style="padding:6px 0 0" onclick="openBldg()">' + UI.ic('pin', 15) +
        '<b style="font-size:12.5px;font-weight:650">' + esc([siteName, bName].filter(Boolean).join(' · ')) + '</b>' +
        '<span class="chg">换楼栋' + UI.ic('chev', 12) + '</span></button>' +
    '</div>';

    if (state.change) html += changeBox(state.change);
    if (state.quoteChanged) html += quoteChangedBox(state.quoteChanged);

    /* 只有拿到报价或菜单时才列明细；金额只在报价成功时给 ——
       报价没通过就不摆一排假合计，原因与入口在上面已经说清了 */
    if (q || state.menu) {
      html += '<div class="card" style="margin-top:12px;overflow:hidden" id="item-list">' +
        itemsHTML() + '</div>';
    }
    if (q) html += amountCard();
    if (q) html += noteCard();

    if (q && q.rules) {
      html += '<div class="sec-t"><h2>这笔钱怎么算的</h2><span>服务端规则</span></div>' +
        '<ul class="rulelist" id="rules">' + q.rules.map(function (r) {
          return '<li>' + esc(r) + '</li>';
        }).join('') + '</ul>';
    }

    return html;
  }

  /* 报价没通过时的说明：原因 + 能立刻动手的入口 */
  function blockBanner() {
    var e = state.error || {};
    var code = e.code || 'ERROR';
    var det = e.details || {};
    var acts = [];

    if (e.isNetwork) {
      return '<div class="retrybox" id="load-fail">' + UI.ic('alert', 28) +
        '<b>报价加载失败</b><p>没能连上服务端，价格没确认下来。购物车还在。</p>' +
        '<div class="why">' + esc(code) + ' · ' + esc(e.message || '') + '</div>' +
        '<button class="btn btn--signal" id="retry" style="margin-top:4px" onclick="retry()">' +
        UI.ic('refresh', 17) + '重新报价</button></div>';
    }

    if (code === 'NOT_DELIVERABLE') {
      var reach = det.deliverableBuildings || [];
      return '<div class="closedbar" id="block" data-code="' + esc(code) + '">' + UI.ic('ban', 16) +
          '<span>「' + esc(det.shopName || '这家店') + '」不送' + esc(det.buildingName || '这栋楼') + '，这笔单下不了。</span></div>' +
        '<div class="card" style="padding:14px 16px">' +
          '<b style="font-size:13.5px">当前门店不配送到此楼栋</b>' +
          '<p class="small muted" style="margin-top:6px;line-height:1.7">它只送：' +
            (reach.length ? reach.map(function (b) { return esc(b.name); }).join('、') : '暂无') +
            '。购物车里的 ' + totalQty() + ' 件菜都还在。</p>' +
          '<button class="btn btn--ink" style="margin-top:10px" id="swap-building" onclick="openBldg()">换一栋楼</button>' +
        '</div>';
    }

    var map = {
      BELOW_MIN_ORDER: function () {
        acts.push('<button class="btn btn--signal" onclick="backToShop()">去加菜</button>');
        acts.push('<button class="btn btn--ghost" onclick="openBldg()">换楼栋</button>');
        return '已选 ' + money(det.subtotalCents || 0) + '，还差 ' + money(det.gapCents || 0) + ' 起送（起送价 ' + money(det.minOrderCents || 0) + '）';
      },
      SHOP_PAUSED: function () {
        acts.push('<button class="btn btn--signal" onclick="retry()">稍后重试</button>');
        acts.push('<button class="btn btn--ghost" onclick="backToShop()">回门店</button>');
        return '商家暂停接单，现在下不了单。购物车已保留，恢复营业后直接回来确认即可。';
      },
      SHOP_CLOSED: function () {
        acts.push('<button class="btn btn--signal" onclick="retry()">稍后重试</button>');
        acts.push('<button class="btn btn--ghost" onclick="backToShop()">回门店</button>');
        return '商家休息中，现在下不了单。购物车已保留。';
      },
      DISH_SOLD_OUT: function () {
        acts.push('<button class="btn btn--signal" onclick="backToShop()">去移除售罄菜</button>');
        return (det.dishes || []).map(function (d) { return d.name; }).join('、') + ' 已售罄，请先移除再确认。';
      },
      DISH_STOCK_SHORT: function () {
        acts.push('<button class="btn btn--signal" onclick="backToShop()">去调整数量</button>');
        return (det.dishes || []).map(function (d) {
          return d.name + ' 只剩 ' + d.stock + ' 份（已选 ' + d.qty + '）';
        }).join('、');
      },
      SHOP_SITE_MISMATCH: function () {
        acts.push('<button class="btn btn--ink" onclick="goHome()">回首页重选</button>');
        return '门店与楼栋分属两个校区，服务端拒绝了这次报价。';
      },
      BUILDING_SITE_MISMATCH: function () {
        acts.push('<button class="btn btn--ink" onclick="goHome()">回首页重选</button>');
        return '楼栋不属于这个校区，服务端拒绝了这次报价。';
      },
      EMPTY_CART: function () {
        acts.push('<button class="btn btn--ink" onclick="backToShop()">去点餐</button>');
        return '购物车是空的。';
      }
    };

    var text = map[code] ? map[code]() : (e.message || '服务端拒绝了这次报价');
    return '<div class="errbox" id="block" data-code="' + esc(code) + '">' + UI.ic('alert', 17) +
        '<div><b>' + esc(headline(code)) + '</b><p>' + esc(text) + '</p>' +
        '<p class="mono" style="opacity:.7;margin-top:4px">' + esc(code) + (e.status ? ' · HTTP ' + e.status : '') + '</p></div>' +
      '</div>' +
      (acts.length ? '<div class="center" id="block-actions" style="gap:8px;padding:0 0 14px;align-items:stretch">' + acts.join('') + '</div>' : '');
  }

  function headline(code) {
    return ({
      BELOW_MIN_ORDER: '还不够起送价',
      SHOP_PAUSED: '商家暂停接单',
      SHOP_CLOSED: '商家休息中',
      DISH_SOLD_OUT: '有菜已售罄',
      DISH_STOCK_SHORT: '库存不够',
      SHOP_SITE_MISMATCH: '参数来自两个校区',
      BUILDING_SITE_MISMATCH: '参数来自两个校区',
      EMPTY_CART: '购物车是空的'
    })[code] || '这次报价没有通过';
  }

  function itemsHTML() {
    var list = state.quote ? state.quote.items
      : cartItems().map(function (it) {
          var d = menuDish(it.dishId);
          var unit = d ? d.priceCents : 0;
          return {
            dishId: it.dishId, name: d ? d.name : it.dishId, spec: d ? d.spec : '',
            unitPriceCents: unit, qty: it.qty, lineTotalCents: unit * it.qty
          };
        });

    return list.map(function (it) {
      var canEdit = !!state.menu;
      return '<div class="qrow" id="qrow-' + esc(it.dishId) + '" data-dish="' + esc(it.dishId) + '"' +
          ' data-unit="' + it.unitPriceCents + '" data-qty="' + it.qty + '">' +
        '<span class="pic" style="width:38px;height:38px;border-radius:8px;background:var(--inset);' +
          'display:grid;place-items:center;font-size:14px;font-weight:700;color:var(--ink-3);flex:none">' +
          esc(String(it.name).slice(0, 1)) + '</span>' +
        '<div class="g"><b>' + esc(it.name) + '</b>' +
          '<div class="sp">' + esc(it.spec || '') + '</div>' +
          '<div class="u" id="unit-' + esc(it.dishId) + '">' + money(it.unitPriceCents) + '</div></div>' +
        (canEdit
          ? '<span class="step" id="step-' + esc(it.dishId) + '">' +
              '<button onclick="dec(\'' + esc(it.dishId) + '\')" aria-label="减一份">−</button>' +
              '<span id="qty-' + esc(it.dishId) + '">' + it.qty + '</span>' +
              '<button onclick="inc(\'' + esc(it.dishId) + '\')" aria-label="加一份">+</button></span>'
          : '<span class="tag">× ' + it.qty + '</span>') +
        '<span class="lt">' + money(it.lineTotalCents) + '</span>' +
      '</div>';
    }).join('');
  }

  /* 确认那一刻服务端发现价格变了：列清变了哪几项，让学生看完再确认 */
  function quoteChangedBox(qc) {
    var label = {
      'dish-price': function (c) { return (c.name || c.dishId) + ' 单价'; },
      'packing-fee': function () { return '包装费'; },
      'delivery-fee': function () { return '配送费'; },
      discount: function () { return '优惠'; },
      subtotal: function () { return '商品小计'; }
    };
    var lines = qc.changes.map(function (c) {
      var up = c.to > c.from;
      return '<li><span class="n">' + esc((label[c.field] || function () { return c.field; })(c)) + '</span>' +
        '<span class="p"><s>' + money(c.from) + '</s>' +
        '<em style="color:' + (up ? 'var(--ox)' : 'var(--jade)') + '">' + money(c.to) + '</em></span></li>';
    }).join('');

    var sum = (qc.expected != null && qc.actual != null)
      ? '<div class="sum"><span>合计</span><span><s style="color:var(--ink-3)">' +
        money(qc.expected) + '</s> <b>' + money(qc.actual) + '</b></span></div>'
      : '';

    return '<div class="changebox" id="quote-changed" data-count="' + qc.changes.length + '">' +
      '<div class="h">' + UI.ic('alert', 15) + '价格有变化，这笔单还没下</div>' +
      '<ul>' + lines + '</ul>' + sum +
      '<div class="sum" style="border-top:0;margin-top:2px;padding-top:0;color:var(--ink-3)">' +
        '<span>下面的金额已按新价格更新，确认后才会创建订单。</span></div>' +
    '</div>';
  }

  function changeBox(ch) {
    var lines = ch.items.map(function (d) {
      /* 差额按「这一行」算（单价差 × 数量），与下面合计的差额对得上；
         只写单价差的话，买 2 份时会出现「+4 元」却「合计 +8 元」的矛盾 */
      var lineDelta = d.delta * d.qty;
      var up = lineDelta > 0;
      return '<li><span class="n">' + esc(d.name) + (d.qty > 1 ? ' × ' + d.qty : '') + '</span>' +
        '<span class="p"><s>' + money(d.from) + '</s>' +
        '<em style="color:' + (up ? 'var(--ox)' : 'var(--jade)') + '">' + money(d.to) + '</em> ' +
        (up ? '+' : '−') + money(Math.abs(lineDelta)) + '</span></li>';
    }).join('');

    var sum = '';
    if (ch.totalFrom != null) {
      sum = '<div class="sum"><span>合计</span><span><s style="color:var(--ink-3)">' +
        money(ch.totalFrom) + '</s> <b>' + money(ch.totalTo) + '</b></span></div>';
    } else if (ch.subtotalFrom != null) {
      sum = '<div class="sum"><span>商品小计</span><span><s style="color:var(--ink-3)">' +
        money(ch.subtotalFrom) + '</s> <b>' + money(ch.subtotalTo) + '</b></span></div>';
    }

    return '<div class="changebox" id="change-banner" data-changed="' +
        esc(ch.items.map(function (d) { return d.dishId; }).join(',')) + '">' +
      '<div class="h">' + UI.ic('alert', 15) + '商家改价了，报价已按新价格重算</div>' +
      '<ul>' + lines + '</ul>' + sum +
    '</div>';
  }

  function amountCard() {
    var q = state.quote;
    if (!q) {
      return '<div class="card" style="margin-top:12px" id="amounts">' +
        '<div class="bill"><div class="l"><span>金额</span><b>报价未通过，暂不展示</b></div></div></div>';
    }
    var a = q.amounts;
    return '<div class="card" style="margin-top:12px" id="amounts" data-total="' + a.totalCents + '">' +
      '<div class="bill">' +
        '<div class="l"><span>商品小计</span><b id="amt-subtotal">' + money(a.subtotalCents) + '</b></div>' +
        '<div class="l"><span>包装费</span><b id="amt-packing">' + money(a.packingCents) + '</b></div>' +
        '<div class="l"><span>配送费' + (q.delivery.freeDelivery ? '（本楼栋免配送费）' : '') + '</span>' +
          '<b id="amt-delivery">' + (q.delivery.freeDelivery ? '¥0.00' : money(a.deliveryCents)) + '</b></div>' +
        '<div class="l disc"><span>优惠' + (q.discount.applied ? '（' + esc(q.discount.applied.name) + '）' : '') + '</span>' +
          '<b id="amt-discount">' + (a.discountCents ? '−' + money(a.discountCents) : '¥0.00') + '</b></div>' +
        '<div class="l sum"><span>应付合计</span><b id="amt-total">' + money(a.totalCents) + '</b></div>' +
      '</div>' +
      '<p class="note">起送价 ' + money(q.minOrder.minOrderCents) + '（按商品小计判断）</p>' +
    '</div>';
  }

  /* 备注：只随这一单存一次，不参与计价。
     输入框在重新渲染后从 state.note 还原，避免改楼栋时把学生写了一半的字冲掉。 */
  function noteCard() {
    return '<div class="card" style="margin-top:12px;padding:12px 16px" id="note-card">' +
      '<label class="small muted" for="order-note" style="display:block;margin-bottom:6px">' +
        '备注（给商家看，最长 100 字）</label>' +
      '<input id="order-note" maxlength="100" placeholder="例如：少放辣、不要香菜" ' +
        'value="' + esc(state.note || '') + '" oninput="setNote(this.value)" ' +
        'style="width:100%;height:38px;border:1px solid var(--border-2);border-radius:9px;' +
        'background:var(--bg);padding:0 10px;font:inherit;font-size:13px">' +
    '</div>';
  }

  function renderBottom() {
    var box = $('#bottom');
    if (!box) return;
    if (state.phase === 'empty' || state.phase === 'boot') { box.innerHTML = ''; return; }

    if (state.phase === 'loading') {
      box.innerHTML = '<div class="cartbar"><div class="g"><div class="v" id="quote-total">—</div>' +
        '<div class="s">正在确认价格…</div></div>' +
        '<button class="btn btn--ghost" disabled>请稍候</button></div>';
      return;
    }

    if (state.phase === 'blocked') {
      box.innerHTML = '<div class="cartbar" id="cartbar"><div class="g">' +
        '<div class="v" id="quote-total">—</div>' +
        '<div class="s" id="bottom-hint">' + esc(headline((state.error || {}).code || '')) + '，暂时不能确认</div></div>' +
        '<button class="btn btn--ghost" id="confirm-btn" disabled>不能确认</button></div>';
      return;
    }

    var a = state.quote.amounts;
    var action;
    if (!state.session) {
      action = '<button class="btn btn--ghost" id="confirm-btn" disabled>需要会话</button>';
    } else if (state.submitting) {
      action = '<button class="btn btn--ghost" id="confirm-btn" disabled>提交中…</button>';
    } else {
      action = '<button class="btn btn--signal" id="confirm-btn" onclick="confirmQuote()">确认报价</button>';
    }

    box.innerHTML = '<div class="cartbar" id="cartbar">' +
      '<div class="g"><div class="v" id="quote-total">' + money(a.totalCents) + '</div>' +
        '<div class="s" id="bottom-hint">共 ' + totalQty() + ' 件 · 含包装 ' + money(a.packingCents) +
        (a.deliveryCents ? ' · 配送 ' + money(a.deliveryCents) : ' · 免配送费') + '</div></div>' +
      action +
    '</div>';
  }

  function retry() { refresh(); }
  function goHome() { location.href = '/'; }

  /* ---------------- 启动 ---------------- */

  $('#status').innerHTML = UI.statusHTML();
  g.inc = inc; g.dec = dec; g.openBldg = openBldg; g.closeBldg = closeBldg; g.pick = pick;
  g.setNote = setNote;
  g.confirmQuote = confirmQuote; g.backToShop = backToShop; g.retry = retry; g.goHome = goHome;
  g.pickIdentity = pickIdentity;

  /* 换楼、改数量由交互触发；「返回结算页」靠这两个事件兜住：
     浏览器前进后退会走 bfcache（pageshow.persisted），切标签回来走 visibilitychange */
  window.addEventListener('pageshow', function (e) { if (e.persisted) refresh(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });

  boot();
})(window);
