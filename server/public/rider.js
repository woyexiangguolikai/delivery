/* 骑手任务板：可接的任务、我手上的任务、取餐 / 入站 / 送达。
 *
 * 页面不判断「我能不能做」这件事：按钮显不显示只是省事，
 * 真正能不能推进由服务端按会话、站点、当前任务和前置状态判定。
 * 服务端回 409 / 403，页面照实把原因说出来，不假装成功。
 *
 * 不做轮询：每次动作后重新拉任务板，另给显式刷新。
 * 自动重绘会在「点下去的那一瞬间」把按钮换掉，点击就丢了。
 */
(function (g) {
  var S = {
    phase: 'boot',        // boot / no-session / ready / error
    session: null,
    board: null,
    riders: [],
    stations: [],
    busy: false,
    error: null,
    arriveTask: null      // 正在选中转站的那一段
  };

  var $ = UI.$, esc = UI.esc, money = Api.money;

  function clock(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getHours()) + ':' + p(d.getMinutes());
  }

  var SEG_NAME = { 1: '一段', 2: '二段' };

  /* ---------------- 数据 ---------------- */

  async function boot() {
    S.session = await Api.call('/api/rider/session')
      .then(function (r) { return r.session; })
      .catch(function () { return null; });

    S.stations = await Api.call('/api/rider/stations')
      .then(function (r) { return r.stations || []; })
      .catch(function () { return []; });

    if (!S.session) {
      var demo = await Api.call('/api/health')
        .then(function (h) { return !!(h && h.mode && h.mode.demoEnabled); })
        .catch(function () { return false; });
      S.demoEnabled = demo;
      if (demo) {
        S.riders = await Api.call('/api/demo/riders')
          .then(function (r) { return r.riders || []; })
          .catch(function () { return []; });
      }
      S.phase = 'no-session';
      render();
      return;
    }
    await load();
  }

  async function load() {
    if (!S.session) { S.phase = 'no-session'; render(); return; }
    if (S.phase !== 'ready') { S.phase = 'loading'; render(); }
    try {
      S.board = await Api.call('/api/rider/board');
      S.error = null;
      S.phase = 'ready';
    } catch (e) {
      if (e.status === 401) { S.session = null; S.phase = 'no-session'; await boot(); return; }
      S.error = e; S.phase = 'error';
    }
    render();
  }

  async function pick(riderId) {
    try {
      var r = await Api.post('/api/rider/session', { riderId: riderId });
      S.session = r.session;
      UI.toast('已进入 ' + r.session.stationName + '：' + r.session.riderName);
      await boot();
    } catch (e) {
      UI.toast(e.message || '建立骑手会话失败');
    }
  }

  async function leave() {
    try {
      await fetch((Api.base || '') + '/api/rider/session', { method: 'DELETE', credentials: 'include' });
    } catch (e) {}
    S.session = null; S.board = null;
    await boot();
  }

  /* ---------------- 动作 ---------------- */

  async function move(taskId, action, extra) {
    if (S.busy) return;
    S.busy = true;
    render();
    try {
      var r = await Api.post('/api/rider/tasks/' + taskId + '/' + action, extra || {});
      if (r.changed) {
        UI.toast(action === 'claim' ? '已接任务，请到店取餐'
          : action === 'pickup' ? '已确认取餐'
          : action === 'arrive' ? '已入站，二段已开放，由本站其他骑手接力'
          : '已确认送达');
      } else {
        UI.toast('这一步已经确认过了，没有重复记录');
      }
    } catch (e) {
      UI.toast(e.message || '操作没有完成');
    } finally {
      S.busy = false;
      await load();
    }
  }

  function openStationSheet(taskId) {
    S.arriveTask = taskId;
    $('#station-sheet').innerHTML = '<div class="grab"></div>' +
      '<h3>选择中转站</h3>' +
      '<p class="lead">确认入站后：这一段完成、餐品位置改为中转站、二段任务对本站骑手开放。' +
      '三件事一起生效，重复确认不会多出一条二段。</p>' +
      (S.stations.length
        ? S.stations.map(function (s, i) {
            return '<button class="opt ' + (i === 0 ? 'on' : '') + '" id="st-' + esc(s.id) + '"' +
              ' onclick="confirmArrive(\'' + esc(s.id) + '\')">' +
              '<span class="rd"></span><span class="oi"><b>' + esc(s.name) + '</b>' +
              '<i>' + esc((S.session && S.session.siteName) || '') + ' · ' +
              (S.session && s.id === S.session.stationId ? '你的站点' : '中转站') +
              '</i></span></button>';
          }).join('')
        : '<p class="small muted">本校区还没有配置中转站。</p>') +
      '<button class="btn btn--ghost btn--block" style="margin-top:8px" onclick="closeStationSheet()">先不入站</button>';
    UI.openSheet('station-sheet');
  }

  async function confirmArrive(stationId) {
    var id = S.arriveTask;
    S.arriveTask = null;
    UI.closeSheet();
    if (id == null) return;
    await move(id, 'arrive', { stationId: stationId });
  }

  function closeStationSheet() { UI.closeSheet(); S.arriveTask = null; }

  /* ---------------- 渲染 ---------------- */

  function appbarHTML() {
    return '<div class="appbar appbar--plain">' +
      '<h1>任务板</h1>' +
      '<div style="display:flex;gap:2px">' +
      (S.phase === 'ready'
        ? '<button class="icon-btn" id="rd-refresh" onclick="refreshBoard()" aria-label="刷新">' +
          UI.ic('refresh', 20) + '</button>' : '') +
      (S.session
        ? '<button class="icon-btn" id="rd-switch" onclick="leaveStation()" aria-label="更换身份">' +
          UI.ic('user', 20) + '</button>' : '') +
      '</div></div>';
  }

  function headHTML() {
    var r = (S.board && S.board.rider) || S.session || {};
    var emp = r.employment === 'part_time' ? '兼职' : '全职';
    return '<div class="rd-head" id="rd-head" data-rider="' + esc(r.id) + '"' +
        ' data-station="' + esc(r.stationId) + '">' +
      '<h1>' + esc(r.stationName || '未绑定站点') + '<span>' + esc(r.name) + ' · ' + emp + '</span></h1>' +
      '<div class="sub"><span>' + esc(r.siteName || '') + '</span>' +
        '<span class="dot2">·</span><span>可接 ' + ((S.board && S.board.open) || []).length + '</span>' +
        '<span class="dot2">·</span><span>进行中 ' + ((S.board && S.board.mine) || []).length + '</span></div>' +
      '</div>';
  }

  /** 一段骑手在「已取餐」之后要决定：直接送，还是送到中转站接力 */
  function actionsHTML(t) {
    var seg = Number(t.segment);
    if (t.status === 'open') {
      return '<button class="btn btn--sm btn--signal" id="rd-claim-' + t.id + '"' +
        (S.busy ? ' disabled' : '') + ' onclick="doMove(' + t.id + ',\'claim\')">接任务</button>';
    }
    if (t.status === 'claimed') {
      return '<button class="btn btn--sm btn--ink" id="rd-pickup-' + t.id + '"' +
        (S.busy ? ' disabled' : '') + ' onclick="doMove(' + t.id + ',\'pickup\')">确认取餐</button>';
    }
    if (t.status === 'picked_up') {
      return seg === 1
        ? '<button class="btn btn--sm btn--ghost" id="rd-arrive-' + t.id + '"' +
            (S.busy ? ' disabled' : '') + ' onclick="openStationSheet(' + t.id + ')">送到中转站</button>' +
          '<button class="btn btn--sm btn--ink" id="rd-deliver-' + t.id + '"' +
            (S.busy ? ' disabled' : '') + ' onclick="doMove(' + t.id + ',\'deliver\')">直接送达</button>'
        : '<button class="btn btn--sm btn--ink" id="rd-deliver-' + t.id + '"' +
            (S.busy ? ' disabled' : '') + ' onclick="doMove(' + t.id + ',\'deliver\')">确认送达</button>';
    }
    return '<span class="small muted">这一段已完成</span>';
  }

  function cardHTML(t) {
    var seg = Number(t.segment);
    var open = t.status === 'open';
    var chip = seg === 1 ? 'tag--signal' : 'tag--warn';
    var to = t.dest.kind === 'station' ? t.dest.name : t.order.buildingName;

    return '<article class="rd" id="rd-task-' + t.id + '" data-task="' + t.id + '"' +
        ' data-seg="' + seg + '" data-status="' + esc(t.status) + '"' +
        ' data-order="' + esc(t.order.no) + '">' +
      '<div class="top"><span class="tag ' + chip + '">' + SEG_NAME[seg] + '</span>' +
        '<span class="no">' + esc(t.order.no) + '</span>' +
        '<span class="at">' + t.order.itemCount + ' 件 · ' + money(t.order.totalCents) + '</span></div>' +
      '<div class="route">' +
        '<div class="pt"><i class="from"></i><b>' + esc(t.origin.name) + '</b>' +
          '<span>' + (t.origin.kind === 'shop' ? '取餐' : '中转站取件') + '</span></div>' +
        '<div class="ln"></div>' +
        '<div class="pt"><i class="to"></i><b>' + esc(to) + '</b>' +
          '<span>' + (t.dest.kind === 'station' ? '入站' : '送到学生') + '</span></div>' +
      '</div>' +
      (t.order.note
        ? '<div class="note"><b>备注</b>' + esc(t.order.note) + '</div>' : '') +
      '<div class="status" id="rd-status-' + t.id + '">' + esc(statusText(t)) + '</div>' +
      '<div class="acts">' + actionsHTML(t) + '</div>' +
      '</article>';
  }

  function statusText(t) {
    if (t.status === 'open') return '待接单 · 接了就归你';
    if (t.status === 'claimed') return '已接任务 · 还没从取餐点取走';
    if (t.status === 'picked_up') {
      return Number(t.segment) === 1 && t.mode !== 'relay'
        ? '已取餐 · 可以直接送达，或送到中转站'
        : '已取餐 · 请送达学生';
    }
    if (t.completedAt) return '已完成 · ' + clock(t.completedAt) +
      (t.station ? ' · 已入站 ' + t.station.name : '');
    return '已完成';
  }

  function bodyHTML() {
    if (S.phase === 'boot' || S.phase === 'loading') {
      return '<div class="loading">' + UI.ic('refresh', 18) + '正在读取任务…</div>' +
        '<div class="skel"></div><div class="skel"></div>';
    }

    if (S.phase === 'no-session') {
      var byStation = {};
      S.riders.forEach(function (r) {
        (byStation[r.stationName] = byStation[r.stationName] || []).push(r);
      });
      return '<div class="retrybox" id="rd-no-session">' + UI.ic('bike', 30) +
        '<b>没有可信骑手身份</b>' +
        '<p>任务板按服务端会话确定骑手与所属站点：没有会话时看不到任何一段任务。' +
        (S.demoEnabled ? '这是本机测试模式，选一名骑手进入。' : '这个环境没有开启本机测试骑手身份入口。') +
        '</p>' +
        (S.demoEnabled
          ? Object.keys(byStation).map(function (st) {
              return '<div class="rd-picks"><div class="rd-picks-st">' + esc(st) + '</div>' +
                byStation[st].map(function (r) {
                  return '<button class="btn btn--ghost" id="rd-pick-' + esc(r.id) + '"' +
                    ' onclick="pickRider(\'' + esc(r.id) + '\')">' + esc(r.name) +
                    '（' + (r.employment === 'part_time' ? '兼职' : '全职') + '）</button>';
                }).join('') + '</div>';
            }).join('')
          : '') +
        '</div>';
    }

    if (S.phase === 'error') {
      var e = S.error || {};
      return '<div class="retrybox" id="rd-error">' + UI.ic('alert', 28) +
        '<b>任务板加载失败</b><p>' + esc(e.message || '服务暂时不可用') + '</p>' +
        '<div class="why">' + esc(e.code || '') + (e.status ? ' · HTTP ' + e.status : '') + '</div>' +
        '<button class="btn btn--ink" style="margin-top:6px" onclick="refreshBoard()">重新加载</button>' +
        '</div>';
    }

    var b = S.board;
    var mine = b.mine || [];
    var open = b.open || [];
    var done = b.done || [];

    return headHTML() +
      '<div class="sec-t"><h2>我的任务</h2><span>' + (mine.length ? mine.length + ' 段在手上' : '手上没有任务') + '</span></div>' +
      (mine.length
        ? mine.map(cardHTML).join('')
        : '<div class="empty" id="rd-empty-mine">' + UI.ic('bike', 30) +
          '<b>手上没有任务</b><p>接一段任务后，取餐、入站、送达都在这里操作。</p></div>') +

      '<div class="sec-t"><h2>可接任务</h2><span>一段：本校区 · 二段：本站</span></div>' +
      (open.length
        ? open.map(cardHTML).join('')
        : '<div class="empty" id="rd-empty-open">' + UI.ic('receipt', 28) +
          '<b>暂时没有可接的任务</b><p>商家出餐后会出现一段；二段只对中转站所属的骑手开放。</p></div>') +

      (done.length
        ? '<div class="sec-t"><h2>刚完成</h2><span>近 2 小时</span></div>' + done.map(cardHTML).join('')
        : '') +
      '<p class="small muted" style="margin:16px 2px;line-height:1.7">' +
        '二段任务只对本中转站的骑手开放；同一订单的两段由不同骑手完成。' +
        '本轮不做路线规划、薪资结算与超时申诉。</p>';
  }

  function render() {
    $('#status').innerHTML = UI.statusHTML();
    $('#bar').innerHTML = appbarHTML();
    var page = $('#page');
    page.className = 'page page--nobar';
    page.innerHTML = bodyHTML();
  }

  function refreshBoard() { load(); }

  g.pickRider = pick;
  g.leaveStation = leave;
  g.doMove = move;
  g.refreshBoard = refreshBoard;
  g.openStationSheet = openStationSheet;
  g.confirmArrive = confirmArrive;
  g.closeStationSheet = closeStationSheet;

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && S.phase === 'ready' && !S.busy) load();
  });

  boot();
})(window);
