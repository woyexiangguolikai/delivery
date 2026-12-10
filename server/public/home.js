/* 服务端驱动的学生首页：选校区 → 选楼栋 → 服务端返回可送门店。
 *
 * 这里的每一条门店信息都来自 /api/shops?siteId=&buildingId=，
 * 前端只做筛选和排序，不自己算「谁送这栋楼」——
 * 算在客户端就等于绕过了服务端的归属校验。
 */
(function (g) {
  var PICK_KEY = 'dshServerPick';

  var S = {
    sites: [],
    bldgs: {},        // siteId -> Building[]
    site: null,
    building: null,
    data: null,       // /api/shops 的响应
    state: 'boot',    // boot | loading | ready | error
    error: null
  };

  var local = { q: '', cat: '全部', sort: 'eta' };

  var $ = UI.$, esc = UI.esc, yuan = Api.yuan;

  /* ---------------- 选择持久化 ---------------- */

  function savedPick() {
    try { return JSON.parse(localStorage.getItem(PICK_KEY) || 'null') || {}; }
    catch (e) { return {}; }
  }
  function savePick() {
    try {
      localStorage.setItem(PICK_KEY, JSON.stringify({
        siteId: S.site && S.site.id, buildingId: S.building && S.building.id
      }));
    } catch (e) { /* 隐私模式下忽略 */ }
  }

  /* ---------------- 取数 ---------------- */

  async function boot() {
    S.state = 'boot';
    render();
    try {
      var r = await Api.call('/api/sites');
      S.sites = r.sites || [];
      if (!S.sites.length) throw new Api.ApiFail(200, 'NO_SITE', '服务端没有配置任何校区');

      var lists = await Promise.all(S.sites.map(function (s) {
        return Api.call('/api/sites/' + encodeURIComponent(s.id) + '/buildings');
      }));
      S.sites.forEach(function (s, i) { S.bldgs[s.id] = (lists[i] && lists[i].buildings) || []; });

      var pick = savedPick();
      S.site = S.sites.filter(function (s) { return s.id === pick.siteId; })[0] || S.sites[0];
      S.building = chooseBuilding(S.site, pick.buildingId);

      await loadShops();

      /* 从门店页「切换楼栋」跳回时会带 ?pick=1，落地即打开选择器，
         不用再让用户自己找那个「切换」 */
      if (new URLSearchParams(location.search).get('pick') === '1') openBldg();
    } catch (e) {
      S.error = e; S.state = 'error'; render();
    }
  }

  /* 优先用上次选的楼；换到这个校区没有那栋楼时，退到「7 号楼」，再退到第一栋 */
  function chooseBuilding(site, wantId) {
    var list = S.bldgs[site.id] || [];
    if (!list.length) return null;
    return list.filter(function (b) { return b.id === wantId; })[0]
        || list.filter(function (b) { return b.name === '7 号楼'; })[0]
        || list[0];
  }

  async function loadShops() {
    if (!S.site || !S.building) { S.state = 'error'; S.error = new Api.ApiFail(200, 'NO_BUILDING', '这个校区还没有楼栋'); render(); return; }
    S.state = 'loading'; S.error = null;
    render();
    try {
      S.data = await Api.call('/api/shops', { siteId: S.site.id, buildingId: S.building.id });
      S.state = 'ready';
    } catch (e) {
      /* 失败时保留上一次的选择，但一定要显示「加载失败 + 重试」，
         不能把上一次的门店当成这一次的结果留在屏幕上 */
      S.error = e; S.state = 'error'; S.data = null;
    }
    render();
  }

  /* 重试要分清失败发生在哪一步：
     连校区都没取到时，重取门店没有意义（没有 site / building 可传），
     必须从 boot 重新来一遍，否则服务恢复了也永远停在失败页。 */
  function retry() {
    if (!S.site || !S.building) return boot();
    return loadShops();
  }

  /* ---------------- 校区 / 楼栋切换 ---------------- */

  function openBldg() {
    var box = $('#bldgBody');
    box.innerHTML = S.sites.map(function (site) {
      var list = S.bldgs[site.id] || [];
      return '<div class="sec-t" style="margin-top:6px"><h2>' + esc(site.name) + '</h2>' +
          '<span>' + esc(site.city) + '</span></div>' +
        list.map(function (b) {
          var on = S.site && S.site.id === site.id && S.building && S.building.id === b.id;
          return '<button class="opt' + (on ? ' on' : '') + '" id="pick-' + esc(site.id) + '-' + esc(b.id) + '" ' +
            'onclick="pick(\'' + esc(site.id) + '\',\'' + esc(b.id) + '\')">' +
            '<span class="rd"></span>' +
            '<span class="oi"><b>' + esc(b.name) + '</b>' +
            '<i>' + esc(site.name) + ' · 楼栋编号 ' + esc(b.id) + '</i></span>' +
            '</button>';
        }).join('');
    }).join('');
    UI.openSheet('bldg');
  }
  function closeBldg() { UI.closeSheet(); }

  async function pick(siteId, buildingId) {
    var site = S.sites.filter(function (s) { return s.id === siteId; })[0];
    if (!site) return;
    S.site = site;
    S.building = chooseBuilding(site, buildingId);
    savePick();
    UI.closeSheet();
    local.cat = '全部';
    await loadShops();
  }

  /* ---------------- 渲染 ---------------- */

  function render() {
    var page = $('#page');
    if (!page) return;
    page.className = 'page';
    page.innerHTML = topHTML() + '<div id="list"></div>';
    renderList();
  }

  function topHTML() {
    var site = S.site, b = S.building;
    var cats = ['全部'];
    ((S.data && S.data.openShops) || []).forEach(function (s) {
      if (cats.indexOf(s.category) < 0) cats.push(s.category);
    });
    var cat = cats.indexOf(local.cat) >= 0 ? local.cat : '全部';
    local.cat = cat;

    return '<div>' +
      '<button class="addrline" id="pick-btn" onclick="openBldg()">' + UI.ic('pin', 17) +
        '<b>' + esc(site ? site.name : '—') + '</b>' +
        '<span class="pt">' + esc(b ? b.name : '未选楼栋') + '</span>' +
        '<span class="chg">切换' + UI.ic('chev', 13) + '</span></button>' +
      '<div class="searchbar">' + UI.ic('search', 16) +
        '<input id="q" value="' + esc(local.q) + '" placeholder="搜店名，如 小炒" oninput="onSearch(this.value)">' +
        '<button class="clr" id="clr" style="display:' + (local.q ? 'grid' : 'none') + '" onclick="clearQ()" aria-label="清除搜索">' + UI.ic('x', 13) + '</button>' +
      '</div>' +
      '<div class="cats">' + cats.map(function (c) {
        return '<button class="' + (c === cat ? 'on' : '') + '" onclick="setCat(\'' + esc(c) + '\')">' + esc(c) + '</button>';
      }).join('') + '</div>' +
    '</div>';
  }

  /* 弹层每次打开时按最新状态重建，不缓存 DOM */

  function renderList() {
    var box = $('#list');
    if (!box) return;

    if (S.state === 'boot' || S.state === 'loading') {
      box.innerHTML = '<div class="loading">' + UI.ic('refresh', 18) + '正在从服务端读取可送门店…</div>' +
        '<div class="skel"></div><div class="skel"></div><div class="skel"></div>';
      return;
    }

    if (S.state === 'error') { box.innerHTML = errorHTML(); return; }

    var d = S.data;
    if (!d) { box.innerHTML = ''; return; }

    var all = (d.openShops || []).slice();
    var q = local.q.trim();
    if (q) all = all.filter(function (s) { return s.name.indexOf(q) >= 0; });
    if (local.cat !== '全部') all = all.filter(function (s) { return s.category === local.cat; });
    if (local.sort === 'eta') all.sort(function (a, b) { return a.etaMinutes - b.etaMinutes; });
    else all.sort(function (a, b) { return a.minOrderCents - b.minOrderCents; });

    var closed = (d.closedShops || []).slice();
    if (q) closed = closed.filter(function (s) { return s.name.indexOf(q) >= 0; });
    if (local.cat !== '全部') closed = closed.filter(function (s) { return s.category === local.cat; });

    if (!(d.openShops || []).length && !(d.closedShops || []).length) {
      box.innerHTML = '<div class="empty">' + UI.ic('pin', 30) +
        '<b>这栋楼暂时没有可送门店</b>' +
        '<p>服务端在「' + esc(d.site.name) + ' · ' + esc(d.building.name) + '」下没有查到任何门店，换一栋楼看看。</p>' +
        '<button class="btn btn--ink" style="margin-top:6px" onclick="openBldg()">切换楼栋</button></div>';
      return;
    }

    var html = '<div class="resbar"><span class="c"><b id="open-count">' + d.deliverableCount + '</b> 家可送' +
      (closed.length ? ' · ' + closed.length + ' 家暂停或休息' : '') + '</span>' +
      '<button class="sort" onclick="toggleSort()">' + UI.ic('nav', 12) +
        (local.sort === 'eta' ? '送达最快' : '起送最低') + '</button></div>';

    if (!all.length && q) {
      html += '<div class="empty">' + UI.ic('search', 30) + '<b>没找到「' + esc(q) + '」</b>' +
        '<p>换个店名试试，或清除搜索看这一栋的全部店铺。</p>' +
        '<button class="btn btn--ink" style="margin-top:6px" onclick="clearQ()">清除搜索</button></div>';
    } else {
      html += all.map(shopCard).join('');
    }

    if (closed.length) {
      html += '<div class="rest-head"><span>暂不可接单的店</span><span class="ln"></span></div>' +
        closed.map(restCard).join('');
    }

    html += '<p class="small muted" style="margin:14px 2px 0;line-height:1.7">' +
      '价格为菜品单价，配送费另计。可送店铺与送达时间按当前楼栋计算。</p>';

    box.innerHTML = html;
  }

  function errorHTML() {
    var e = S.error || {};
    if (e.isNetwork) {
      return '<div class="retrybox" id="load-fail">' + UI.ic('alert', 28) +
        '<b>门店加载失败</b>' +
        '<p>没能连上服务端，页面上的门店信息可能已经过期。请确认服务已启动后重试。</p>' +
        '<div class="why">' + esc(e.code || 'NETWORK') + ' · ' + esc(e.message || '') + '</div>' +
        '<button class="btn btn--signal" id="retry" style="margin-top:4px" onclick="retry()">' + UI.ic('refresh', 17) + '重新加载</button>' +
        '</div>';
    }
    return '<div class="retrybox" id="load-fail">' + UI.ic('alert', 28) +
      '<b>这次请求没有通过</b>' +
      '<p>' + esc(e.message || '服务端拒绝了这次请求') + '</p>' +
      '<div class="why">' + esc(e.code || '') + (e.status ? ' · HTTP ' + e.status : '') + '</div>' +
      '<button class="btn btn--ink" id="retry" style="margin-top:4px" onclick="retry()">' + UI.ic('refresh', 17) + '重试</button>' +
      '<button class="btn btn--ghost" style="margin-top:8px" onclick="openBldg()">换一栋楼</button>' +
      '</div>';
  }

  function shopCard(s) {
    var initial = s.name.slice(0, 1);
    /* data-* 是给验收脚本做「首页与店内一致」比对的锚点，
       人看到的同样是这几个数 */
    return '<article class="shop" id="shop-' + esc(s.id) + '" data-shop="' + esc(s.id) + '"' +
        ' data-min="' + s.minOrderCents + '" data-fee="' + s.deliveryFeeCents + '" data-eta="' + s.etaMinutes + '"' +
        ' onclick="openShop(\'' + esc(s.id) + '\')">' +
      '<div class="sv-top">' +
        '<span class="sv-photo">' + esc(initial) + '</span>' +
        '<div class="sv-info">' +
          '<div class="sv-name"><b>' + esc(s.name) + '</b></div>' +
          '<div class="sv-line"><span class="sv-kind">' + esc(s.category) + '</span>' +
            '<span class="dot2">·</span><span class="sv-count">' + s.liveDishCount + ' 款在售</span></div>' +
          '<div class="sv-fee">起送 <b>' + yuan(s.minOrderCents) + '</b><span class="dot2">·</span>' +
            '配送 ' + (s.freeDelivery
              ? '<span class="free">免配送费</span>'
              : '<b>' + yuan(s.deliveryFeeCents) + '</b>') +
            '<span class="dot2">·</span>约 <b>' + s.etaMinutes + '</b> 分钟</div>' +
        '</div>' +
      '</div>' +
    '</article>';
  }

  function restCard(s) {
    var label = s.status === 'paused' ? '暂停接单' : '休息中';
    return '<button class="restshop" id="shop-' + esc(s.id) + '" data-shop="' + esc(s.id) + '"' +
        ' data-status="' + esc(s.status) + '"' +
        ' onclick="openShop(\'' + esc(s.id) + '\')">' +
      '<span class="pic">' + esc(s.name.slice(0, 1)) + '</span>' +
      '<span class="g"><b>' + esc(s.name) + '</b>' +
        '<span class="s">' + label + ' · 可送这栋楼，但现在不能下单</span></span>' +
      '<span class="tag tag--warn">' + label + '</span>' +
    '</button>';
  }

  /* ---------------- 交互 ---------------- */

  function onSearch(v) {
    local.q = v;
    var c = $('#clr'); if (c) c.style.display = v ? 'grid' : 'none';
    renderList();
  }
  function clearQ() {
    local.q = '';
    var i = $('#q'); if (i) { i.value = ''; i.focus(); }
    var c = $('#clr'); if (c) c.style.display = 'none';
    renderList();
  }
  function setCat(c) { local.cat = c; render(); }
  function toggleSort() { local.sort = local.sort === 'eta' ? 'min' : 'eta'; renderList(); }
  function openShop(id) {
    location.href = '/shop.html?site=' + encodeURIComponent(S.site.id) +
      '&building=' + encodeURIComponent(S.building.id) +
      '&shop=' + encodeURIComponent(id);
  }

  /* 演示控制台与商家接单台的入口，只在服务端说「演示模式开着」时才露出来。
     藏起来只是少个点不开的按钮；接口能不能用由服务端判定，不靠这里。 */
  async function syncDemoEntries() {
    var consoleBtn = $('#console-btn');
    var merchantBtn = $('#merchant-btn');
    var riderBtn = $('#rider-btn');
    var payrollBtn = $('#payroll-btn');
    var closeBtn = $('#daily-close-btn');
    if (!consoleBtn && !merchantBtn && !riderBtn && !payrollBtn && !closeBtn) return;
    var on = false;
    try {
      var h = await Api.call('/api/health');
      on = !!(h && h.mode && h.mode.demoEnabled);
    } catch (e) { on = false; }
    if (consoleBtn) consoleBtn.style.display = on ? 'inline-grid' : 'none';
    if (merchantBtn) merchantBtn.style.display = on ? 'inline-grid' : 'none';
    if (riderBtn) riderBtn.style.display = on ? 'inline-grid' : 'none';
    if (payrollBtn) payrollBtn.style.display = on ? 'inline-grid' : 'none';
    if (closeBtn) closeBtn.style.display = on ? 'inline-grid' : 'none';
  }

  /* ---------------- 启动 ---------------- */

  $('#status').innerHTML = UI.statusHTML();
  g.openBldg = openBldg; g.closeBldg = closeBldg; g.pick = pick;
  g.retry = retry; g.onSearch = onSearch; g.clearQ = clearQ;
  g.setCat = setCat; g.toggleSort = toggleSort; g.openShop = openShop;

  syncDemoEntries();
  boot();
})(window);
