/* 演示数据控制台：把「商家暂停营业」「改一道菜的价格」变成可点击的动作，
 * 好让验收时能从学生页面看到一个真实的变化，而不是改测试里的假数据。
 */
(function (g) {
  var $ = UI.$, esc = UI.esc, money = Api.money;

  var S = { overview: null, error: null };

  async function load() {
    try {
      S.overview = await Api.call('/api/demo/overview');
      S.error = null;
    } catch (e) {
      S.error = e;
      S.overview = null;
    }
    render();
  }

  function render() {
    if (S.error) {
      $('#counts').textContent = '读取失败';
      $('#summary').innerHTML = '<div class="errbox">' + UI.ic('alert', 17) +
        '<div><b>读不到演示数据</b><p>' + esc(S.error.message || '') + '</p></div></div>' +
        '<button class="btn btn--signal" onclick="reload()">重新加载</button>';
      $('#grid').innerHTML = '';
      return;
    }
    if (!S.overview) { $('#counts').textContent = '读取中…'; return; }

    var rows = S.overview.rows.filter(function (r) { return r.shopId; });
    var sites = {};
    rows.forEach(function (r) {
      sites[r.siteId] = sites[r.siteId] || { name: r.siteName, shops: {} };
      sites[r.siteId].shops[r.shopId] = sites[r.siteId].shops[r.shopId] || {
        id: r.shopId, name: r.shopName, status: r.status, terms: []
      };
      sites[r.siteId].shops[r.shopId].terms.push({
        buildingId: r.buildingId, buildingName: r.buildingName,
        fee: r.deliveryFeeCents, eta: r.etaMinutes
      });
    });

    var shopCount = 0, openCount = 0;
    Object.keys(sites).forEach(function (k) {
      Object.keys(sites[k].shops).forEach(function (s) {
        shopCount++; if (sites[k].shops[s].status === 'open') openCount++;
      });
    });
    $('#counts').textContent = Object.keys(sites).length + ' 个校区 · ' + shopCount + ' 家门店 · ' + openCount + ' 家营业中';

    $('#summary').innerHTML =
      '<div class="line" style="display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:var(--ink-2)">' +
      Object.keys(sites).map(function (k) {
        var list = Object.keys(sites[k].shops).map(function (s) { return sites[k].shops[s]; });
        return '<span><b>' + esc(sites[k].name) + '</b>：' +
          list.filter(function (s) { return s.status === 'open'; }).length + '/' + list.length + ' 家营业中</span>';
      }).join('') + '</div>';

    $('#grid').innerHTML = Object.keys(sites).map(function (sid) {
      return Object.keys(sites[sid].shops).map(function (shopId) {
        return shopBox(sid, sites[sid].name, sites[sid].shops[shopId]);
      }).join('');
    }).join('');
  }

  function shopBox(siteId, siteName, shop) {
    var dishes = (S.overview.dishes || []).filter(function (d) { return d.shopId === shop.id; });
    var open = shop.status === 'open';
    var statusLabel = shop.status === 'open' ? '营业中' : shop.status === 'paused' ? '暂停接单' : '休息中';
    var tagCls = open ? 'tag--jade' : 'tag--warn';

    return '<section class="shopbox" id="box-' + esc(shop.id) + '">' +
      '<h3>' + esc(shop.name) + ' <span class="tag ' + tagCls + '" id="status-tag-' + esc(shop.id) + '">' + statusLabel + '</span>' +
        '<span class="code">' + esc(siteName) + ' · ' + esc(shop.id) + '</span></h3>' +
      '<div class="body">' +
        shop.terms.map(function (t) {
          return '<div class="line"><span class="k">' + esc(t.buildingName) + '</span>' +
            '<span class="v">' + (t.fee === 0 ? '免配送费' : money(t.fee)) + ' · 约 ' + t.eta + ' 分钟</span></div>';
        }).join('') +
        '<div class="btnrow">' +
          '<button class="btn btn--sm btn--ghost" id="status-open-' + esc(shop.id) + '"' +
            (open ? ' disabled' : '') + ' onclick="setStatus(\'' + esc(shop.id) + '\',\'open\')">恢复营业</button>' +
          '<button class="btn btn--sm btn--danger" id="status-paused-' + esc(shop.id) + '"' +
            (!open ? ' disabled' : '') + ' onclick="setStatus(\'' + esc(shop.id) + '\',\'paused\')">暂停营业</button>' +
        '</div>' +
        dishes.map(function (d) {
          return '<div class="dishrow">' +
            '<span class="n">' + esc(d.name) +
              '<i>' + esc(d.id) + (d.soldOut ? ' · 售罄' : ' · 剩 ' + d.stock + ' 份') + '</i></span>' +
            '<input id="price-' + esc(d.id) + '" value="' + (d.priceCents / 100).toFixed(2) + '" inputmode="decimal" aria-label="' + esc(d.name) + ' 价格（元）">' +
            '<button class="btn btn--sm btn--ink" id="save-' + esc(d.id) + '" onclick="savePrice(\'' + esc(d.id) + '\')">改价</button>' +
            '<button class="btn btn--sm btn--ghost" id="sold-' + esc(d.id) + '" onclick="toggleSoldOut(\'' + esc(d.id) + '\',' + (!d.soldOut) + ')">' +
              (d.soldOut ? '恢复在售' : '置为售罄') + '</button>' +
          '</div>';
        }).join('') +
      '</div>' +
    '</section>';
  }

  async function setStatus(shopId, status) {
    try {
      await Api.post('/api/demo/shops/' + encodeURIComponent(shopId) + '/status', { status: status });
      UI.toast(status === 'open' ? '已恢复营业' : '已暂停营业');
      await load();
    } catch (e) {
      UI.toast('操作失败：' + e.message);
    }
  }

  async function savePrice(dishId) {
    var input = $('#price-' + dishId);
    var yuan = Number(input && input.value);
    if (!Number.isFinite(yuan) || yuan <= 0) { UI.toast('价格要填大于 0 的数字'); return; }
    try {
      var r = await Api.post('/api/demo/dishes/' + encodeURIComponent(dishId) + '/price',
        { priceCents: Math.round(yuan * 100) });
      UI.toast('已改为 ' + money(r.priceCents) + '，刷新门店页即可看到');
      await load();
    } catch (e) {
      UI.toast('改价失败：' + e.message);
    }
  }

  async function toggleSoldOut(dishId, soldOut) {
    try {
      await Api.post('/api/demo/dishes/' + encodeURIComponent(dishId) + '/sold-out', { soldOut: soldOut });
      UI.toast(soldOut ? '已置为售罄' : '已恢复在售');
      await load();
    } catch (e) {
      UI.toast('操作失败：' + e.message);
    }
  }

  function reload() { load(); }

  g.setStatus = setStatus; g.savePrice = savePrice; g.toggleSoldOut = toggleSoldOut; g.reload = reload;
  load();
})(window);
