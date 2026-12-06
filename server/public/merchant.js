/* 商家工作台：本店已支付订单的接单、出餐。
 *
 * 三件事都不由页面决定：
 *   · 是哪家店 —— 服务端按商家会话推出，页面只说自己「持有哪条 cookie」；
 *   · 能不能接 —— 未支付、未接单都被服务端拒绝，页面照实显示原因；
 *   · 推进了几次 —— 服务端返回 changed，false 就说明这一单已经被推进过，
 *     页面据此提示「没有重复操作」，而不是假装又成功了一次。
 *
 * 页面不做轮询：每次动作后重新拉队列，另给一个显式的刷新按钮。
 * 自动刷新会在「点下去的那一瞬间」重绘列表，把点击吃掉。
 */
(function (g) {
  var S = {
    phase: 'boot',        // boot / no-session / ready / error
    session: null,
    queue: null,
    seg: null,            // pending_acceptance / preparing / ready
    staff: [],            // 本机测试员工清单（仅演示模式下发）
    demoEnabled: false,
    busy: false,
    error: null
  };

  var $ = UI.$, esc = UI.esc, money = Api.money;

  /* 前三段是商家自己的动作，第四段是「已出餐、正在送到学生手上」——
     骑手接单、取餐、入站、二段接力都落在这里，商家只需要一个汇总状态。 */
  /* 四段按钮在 390 宽下每个只有 ~84px，第三段用「待取」而不是「已出餐待取」，
     否则会和右边的计数挤在一起；卡片与头部仍写全称。 */
  var SEGS = [
    ['pending_acceptance', '待接单', 'tag--signal'],
    ['preparing', '制作中', 'tag--warn'],
    ['ready', '待取', 'tag--jade'],
    ['delivering', '配送中', 'tag--jade']
  ];
  var SEG_LABEL = {};
  SEGS.forEach(function (s) { SEG_LABEL[s[0]] = s[1]; });

  function clock(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function dayClock(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /* ---------------- 数据 ---------------- */

  async function boot() {
    try {
      var h = await Api.call('/api/health');
      S.demoEnabled = !!(h && h.mode && h.mode.demoEnabled);
    } catch (e) { S.demoEnabled = false; }

    S.session = await Api.call('/api/merchant/session')
      .then(function (r) { return r.session; })
      .catch(function () { return null; });

    if (!S.session && S.demoEnabled) {
      S.staff = await Api.call('/api/demo/merchant-staff')
        .then(function (r) { return r.staff || []; })
        .catch(function () { return []; });
    }
    await load();
  }

  async function load() {
    if (!S.session) { S.phase = 'no-session'; render(); return; }
    if (S.phase !== 'ready') { S.phase = 'loading'; render(); }
    try {
      S.queue = await Api.call('/api/merchant/queue');
      S.error = null;
      S.phase = 'ready';
      /* 还没选分段，或选中的分段已经空了：落到第一个有单的分段 */
      if (!S.seg || !(S.queue.buckets[S.seg] || []).length) {
        S.seg = ['pending_acceptance', 'preparing', 'ready']
          .filter(function (k) { return (S.queue.buckets[k] || []).length; })[0] || 'pending_acceptance';
      }
    } catch (e) {
      if (e.status === 401) {
        S.session = null; S.phase = 'no-session';
        await boot();
        return;
      }
      S.error = e; S.phase = 'error';
    }
    render();
  }

  async function pick(staffId) {
    try {
      var r = await Api.post('/api/merchant/session', { staffId: staffId });
      S.session = r.session;
      S.seg = null;
      UI.toast('已进入 ' + r.session.shopName + '：' + r.session.staffName);
      await load();
    } catch (e) {
      UI.toast(e.message || '建立商家会话失败');
    }
  }

  async function leave() {
    try {
      await fetch((Api.base || '') + '/api/merchant/session', { method: 'DELETE', credentials: 'include' });
    } catch (e) { /* 关不掉也无所谓，重新选身份会覆盖 */ }
    S.session = null; S.queue = null; S.seg = null;
    await boot();
  }

  function selectSeg(k) { S.seg = k; render(); }

  /* ---------------- 接单 / 出餐 ---------------- */

  async function move(no, action) {
    if (S.busy) return;
    S.busy = true;
    render();
    try {
      var r = await Api.post('/api/merchant/orders/' + encodeURIComponent(no) + '/' + action, {});
      if (r.changed) {
        UI.toast(action === 'accept' ? '已接单，进入制作中' : '已出餐，等待取餐');
        S.seg = action === 'accept' ? 'preparing' : 'ready';
      } else {
        UI.toast('这一单已经推进过了，没有重复操作');
        S.seg = r.order.status;
      }
    } catch (e) {
      UI.toast(e.message || '操作没有完成');
    } finally {
      S.busy = false;
      await load();
    }
  }

  /* ---------------- 渲染 ---------------- */

  function appbarHTML() {
    var canRefresh = S.phase === 'ready';
    return '<div class="appbar appbar--plain">' +
      '<h1>接单台</h1>' +
      '<div style="display:flex;gap:2px">' +
      (canRefresh ? '<button class="icon-btn" id="mq-refresh" onclick="refreshQueue()" aria-label="刷新">' +
        UI.ic('refresh', 20) + '</button>' : '') +
      (S.session ? '<button class="icon-btn" id="mq-switch" onclick="leaveShop()" aria-label="更换身份">' +
        UI.ic('user', 20) + '</button>' : '') +
      '</div></div>';
  }

  function headHTML() {
    var q = S.queue || { shop: {}, staff: {}, counts: {} };
    var c = q.counts || {};
    var role = q.staff && q.staff.role === 'owner' ? '店主' : '店员';
    return '<div class="mq-head" id="mq-head" data-shop="' + esc(q.shop && q.shop.id) + '"' +
        ' data-staff="' + esc(q.staff && q.staff.id) + '">' +
      '<h1>' + esc((q.shop && q.shop.name) || '本店') + '<span>' + esc(q.staff && q.staff.name) +
        ' · ' + role + '</span></h1>' +
      '<div class="sub"><span>待接 ' + (c.pending_acceptance || 0) + '</span><span class="dot2">·</span>' +
        '<span>制作中 ' + (c.preparing || 0) + '</span><span class="dot2">·</span>' +
        '<span>待取 ' + (c.ready || 0) + '</span><span class="dot2">·</span>' +
        '<span>配送中 ' + (c.delivering || 0) + '</span></div>' +
      '</div>';
  }

  function segHTML() {
    var q = S.queue || { counts: {} };
    return '<div class="seg" id="mq-seg">' + SEGS.map(function (s) {
      return '<button id="seg-' + s[0] + '" class="' + (S.seg === s[0] ? 'on' : '') + '"' +
        ' onclick="selectSeg(\'' + s[0] + '\')">' + s[1] +
        ' <b>' + ((q.counts || {})[s[0]] || 0) + '</b></button>';
    }).join('') + '</div>';
  }

  /* 内部状态 → 商家卡片上的那一句话。四个分段各自的第一种状态是常态，
     其余是配送过程中的细分（骑手已接单但没取、已入站、二段已接单……）。 */
  var CARD_LABEL = {
    pending_acceptance: '待接单', preparing: '制作中', ready: '已出餐待取',
    rider_assigned: '骑手已接单 · 待取餐', picked_up: '骑手配送中',
    at_station: '已到中转站', seg2_assigned: '二段骑手已接单', seg2_picked_up: '二段配送中'
  };

  function cardHTML(o) {
    var eventLabel = o.events && o.events.length
      ? o.events.map(function (e) {
          return esc(e.actorName) + (e.event === 'accepted' ? ' 接单 ' : ' 出餐 ') + esc(clock(e.at));
        }).join(' · ')
      : '';
    var qty = (o.items || []).reduce(function (a, i) { return a + i.qty; }, 0);
    var delivering = o.delivery && (o.status === 'rider_assigned' || o.status === 'picked_up' ||
      o.status === 'at_station' || o.status === 'seg2_assigned' || o.status === 'seg2_picked_up');

    return '<article class="mq" id="mq-' + esc(o.no) + '" data-no="' + esc(o.no) +
        '" data-status="' + esc(o.status) + '">' +
      '<div class="top"><span class="no">' + esc(o.no) + '</span>' +
        '<span class="tag ' + (o.status === 'pending_acceptance' ? 'tag--signal'
          : o.status === 'preparing' ? 'tag--warn' : 'tag--jade') + '">' +
        esc(CARD_LABEL[o.status] || o.status) + '</span>' +
        '<span class="at">' + esc(dayClock(o.createdAt)) + ' 下单</span></div>' +
      '<div class="items">' + (o.items || []).map(function (i) {
        return '<div class="li"><span class="n">' + esc(i.name) +
          (i.spec ? '<em>' + esc(i.spec) + '</em>' : '') + '</span>' +
          '<span class="q">×' + i.qty + '</span></div>';
      }).join('') + '</div>' +
      (o.note ? '<div class="note" id="note-' + esc(o.no) + '"><b>备注</b>' + esc(o.note) + '</div>' : '') +
      '<div class="cut"></div>' +
      '<div class="ft"><div class="sum">' + qty + ' 件 · 实付<b>' + money(o.amounts.totalCents) + '</b></div>' +
        (o.status === 'pending_acceptance'
          ? '<button class="btn btn--sm btn--signal" id="acc-' + esc(o.no) + '"' +
            (S.busy ? ' disabled' : '') + ' onclick="doMove(\'' + esc(o.no) + '\',\'accept\')">接单</button>'
          : o.status === 'preparing'
            ? '<button class="btn btn--sm btn--ink" id="serve-' + esc(o.no) + '"' +
              (S.busy ? ' disabled' : '') + ' onclick="doMove(\'' + esc(o.no) + '\',\'serve\')">已出餐</button>'
            : delivering
              ? '<span class="small muted" id="rd-state-' + esc(o.no) + '">' +
                (o.delivery.itemLocation.kind === 'station' ? '在中转站'
                  : o.delivery.itemLocation.kind === 'rider' ? '在骑手手上' : '已交接') + '</span>'
              : '<span class="small muted">等待骑手接单</span>') +
      '</div>' +
      (eventLabel || delivering
        ? '<div class="evt" id="evt-' + esc(o.no) + '">' +
          (delivering && o.delivery.itemLocation
            ? '餐在：' + esc(o.delivery.itemLocation.name) + (eventLabel ? ' · ' : '') : '') +
          eventLabel + '</div>'
        : '') +
      '</article>';
  }

  function bodyHTML() {
    if (S.phase === 'boot' || S.phase === 'loading') {
      return '<div class="loading">' + UI.ic('refresh', 18) + '正在读取本店订单…</div>' +
        '<div class="skel"></div><div class="skel"></div>';
    }

    if (S.phase === 'no-session') {
      var byShop = {};
      S.staff.forEach(function (s) { (byShop[s.shopName] = byShop[s.shopName] || []).push(s); });
      return '<div class="retrybox" id="mq-no-session">' + UI.ic('store', 30) +
        '<b>没有可信商家身份</b>' +
        '<p>接单台按服务端会话确定门店：没有会话时读不到任何一家店的队列。' +
        (S.demoEnabled ? '这是本机测试模式，选一位店员进入。' : '这个环境没有开启本机测试商家身份入口。') +
        '</p>' +
        (S.demoEnabled
          ? Object.keys(byShop).map(function (shop) {
              return '<div class="mq-picks"><div class="mq-picks-shop">' + esc(shop) + '</div>' +
                byShop[shop].map(function (s) {
                  return '<button class="btn btn--ghost" id="mq-pick-' + esc(s.id) + '"' +
                    ' onclick="pickStaff(\'' + esc(s.id) + '\')">' + esc(s.name) +
                    '（' + (s.role === 'owner' ? '店主' : '店员') + '）</button>';
                }).join('') + '</div>';
            }).join('')
          : '') +
        '</div>';
    }

    if (S.phase === 'error') {
      var e = S.error || {};
      return '<div class="retrybox" id="mq-error">' + UI.ic('alert', 28) +
        '<b>队列加载失败</b><p>' + esc(e.message || '服务暂时不可用') + '</p>' +
        '<div class="why">' + esc(e.code || '') + (e.status ? ' · HTTP ' + e.status : '') + '</div>' +
        '<button class="btn btn--ink" style="margin-top:6px" onclick="refreshQueue()">重新加载</button>' +
        '</div>';
    }

    var q = S.queue;
    var list = (q.buckets && q.buckets[S.seg]) || [];
    return headHTML() + segHTML() +
      (list.length
        ? list.map(cardHTML).join('')
        : '<div class="empty" id="mq-empty">' + UI.ic('receipt', 30) +
          '<b>' + (S.seg === 'pending_acceptance' ? '没有待接的单'
            : S.seg === 'preparing' ? '没有制作中的单' : '没有已出餐待取的单') + '</b>' +
          '<p>' + (S.seg === 'pending_acceptance' ? '学生支付成功后，这一单会出现在这里。'
            : S.seg === 'preparing' ? '接单后进入这一段。' : '出餐后进入这一段，等待取餐。') + '</p></div>') +
      '<p class="small muted" style="margin:16px 2px;line-height:1.7">' +
        '这里的每一单都属于本店（按会话确定，不看页面自报的门店）。' +
        '本轮不做拒单退款、打印机与骑手派单。</p>';
  }

  function render() {
    $('#status').innerHTML = UI.statusHTML();
    $('#bar').innerHTML = appbarHTML();
    var page = $('#page');
    page.className = 'page page--nobar';
    page.innerHTML = bodyHTML();
  }

  function refreshQueue() { load(); }

  g.selectSeg = selectSeg;
  g.pickStaff = pick;
  g.leaveShop = leave;
  g.doMove = move;
  g.refreshQueue = refreshQueue;

  /* 切回标签页时刷新一次：手机上没有轮询，也不能靠一直开着的定时器 */
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && S.phase === 'ready' && !S.busy) load();
  });

  boot();
})(window);
