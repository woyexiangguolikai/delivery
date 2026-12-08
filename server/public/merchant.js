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
    /* 拒单面板：目标订单号与已填的原因 */
    rejectNo: null,
    rejectReason: '',
    rejectBusy: false,
    afterSales: null,
    asBusy: false,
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
      S.afterSales = await Api.call('/api/merchant/after-sales')
        .then(function (r) { return r; })
        .catch(function () { return { items: [] }; });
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

  /* ---------------- 拒单 + 全额退款 ----------------
   * 原因必填：拒单要留下为什么，学生和后台都要能查到。
   * 拒单与退款由服务端在同一个事务里落库，页面只负责把结果如实显示出来：
   * 处理中就写「退款处理中」，确认成功才写「已退款」。
   */

  function openReject(no) {
    S.rejectNo = no;
    S.rejectReason = '';
    S.rejectBusy = false;
    render();
    var el = document.querySelector('#rj-reason');
    if (el) el.focus();
  }

  function closeReject() {
    S.rejectNo = null;
    S.rejectReason = '';
    S.rejectBusy = false;
    render();
  }

  function onReasonInput(v) { S.rejectReason = v; }

  async function submitReject() {
    if (!S.rejectNo || S.rejectBusy) return;
    var reason = String(S.rejectReason || '').trim();
    if (!reason) { UI.toast('先写一句拒单原因'); return; }
    S.rejectBusy = true;
    render();
    try {
      var r = await Api.post('/api/merchant/orders/' + encodeURIComponent(S.rejectNo) + '/reject', { reason: reason });
      var rf = r.refund || {};
      if (rf.evidenceIssue || r.evidenceIssue) {
        UI.toast('已拒单；渠道记录暂时读不出来，退款待核实');
      } else {
        UI.toast(r.changed
          ? '已拒单，' + (rf.statusLabel || '退款已发起')
          : '这一单已经拒过了，' + (rf.statusLabel || '退款处理中'));
      }
      S.rejectNo = null;
      S.rejectReason = '';
      S.seg = 'pending_acceptance';
    } catch (e) {
      UI.toast(e.message || '拒单没有完成');
    } finally {
      S.rejectBusy = false;
      await load();
    }
  }

  function rejectSheetHTML() {
    return '<div class="grab"></div>' +
      '<h3>拒绝这一单？</h3>' +
      '<p class="lead">订单 ' + esc(S.rejectNo || '') + ' · 拒单后这一单不再制作、不会派给骑手，' +
        '并按学生实付金额发起全额退款。</p>' +
      '<label class="rj-lb" for="rj-reason">拒单原因（必填，最多 100 字）</label>' +
      '<input class="rj-in" id="rj-reason" maxlength="100" placeholder="例如：备料不足，无法出餐" ' +
        'oninput="onRejectReason(this.value)" value="' + esc(S.rejectReason) + '">' +
      '<div class="rj-row">' +
        '<button class="btn btn--ghost" id="rj-cancel" onclick="closeReject()">再想想</button>' +
        '<button class="btn btn--signal" id="rj-confirm"' + (S.rejectBusy ? ' disabled' : '') +
          ' onclick="submitReject()">' + (S.rejectBusy ? '处理中…' : '确认拒单并退款') + '</button>' +
      '</div>';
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

  /* 卡片上的状态词只来自服务端的汇总：商家不需要知道餐在中转站、
     是第几段、哪位骑手在送 —— 那些信息只会让卡片变得难读。 */
  var CARD_LABEL = {
    pending_acceptance: '待接单', preparing: '制作中', ready: '已出餐待取',
    delivering: '配送中'
  };

  function cardHTML(o) {
    var eventLabel = o.events && o.events.length
      ? o.events.map(function (e) {
          return esc(e.actorName) + (e.event === 'accepted' ? ' 接单 ' : ' 出餐 ') + esc(clock(e.at));
        }).join(' · ')
      : '';
    var qty = (o.items || []).reduce(function (a, i) { return a + i.qty; }, 0);
    var delivering = o.status === 'delivering';

    return '<article class="mq" id="mq-' + esc(o.no) + '" data-no="' + esc(o.no) +
        '" data-status="' + esc(o.status) + '">' +
      '<div class="top"><span class="no">' + esc(o.no) + '</span>' +
        '<span class="tag ' + (o.status === 'pending_acceptance' ? 'tag--signal'
          : o.status === 'preparing' ? 'tag--warn' : 'tag--jade') + '">' +
        esc(delivering ? ((o.delivery && o.delivery.label) || '配送中')
          : (CARD_LABEL[o.status] || o.status)) + '</span>' +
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
          ? '<div class="acts">' +
              '<button class="btn btn--sm btn--signal" id="acc-' + esc(o.no) + '"' +
                (S.busy ? ' disabled' : '') + ' onclick="doMove(\'' + esc(o.no) + '\',\'accept\')">接单</button>' +
              '<button class="btn btn--sm btn--ghost" id="rej-' + esc(o.no) + '"' +
                (S.busy ? ' disabled' : '') + ' onclick="openReject(\'' + esc(o.no) + '\')">拒单</button>' +
            '</div>'
          : o.status === 'preparing'
            ? '<button class="btn btn--sm btn--ink" id="serve-' + esc(o.no) + '"' +
              (S.busy ? ' disabled' : '') + ' onclick="doMove(\'' + esc(o.no) + '\',\'serve\')">已出餐</button>'
            : delivering
              ? '<span class="small muted" id="rd-state-' + esc(o.no) + '">等待送达</span>'
              : '<span class="small muted">等待骑手接单</span>') +
      '</div>' +
      (eventLabel
        ? '<div class="evt" id="evt-' + esc(o.no) + '">' + eventLabel + '</div>'
        : '') +
      '</article>';
  }

  /* ---------------- 少餐售后 ----------------
   * 只处理「已送达」订单的部分退款：同意就按申请金额发起一笔部分退款，
   * 驳回则释放占用的份数。金额是学生提交时按下单快照算好的，商家只能同意或驳回。
   */
  async function decideAfterSales(requestNo, decision) {
    if (S.asBusy) return;
    S.asBusy = true;
    render();
    try {
      var r = await Api.post('/api/merchant/after-sales/' + encodeURIComponent(requestNo) + '/' + decision, {});
      var st = (r.request && r.request.status) || '';
      if (decision === 'reject') UI.toast('已驳回，占用已释放');
      else if (r.evidenceIssue) UI.toast('已同意；渠道记录待核实，退款处理中');
      else UI.toast('已同意，退款状态：' + (((r.request || {}).refund || {}).statusLabel || st));
    } catch (e) {
      UI.toast(e.message || '处理没有完成');
    } finally {
      S.asBusy = false;
      await load();
    }
  }

  var AS_TAG = {
    pending: { label: '待审核', cls: 'tag--signal' },
    rejected: { label: '已驳回', cls: '' },
    processing: { label: '退款处理中', cls: 'tag--warn' },
    succeeded: { label: '已退款', cls: 'tag--jade' },
    failed: { label: '退款失败', cls: 'tag--signal' }
  };

  function afterSalesHTML() {
    var inbox = S.afterSales || { items: [] };
    var list = inbox.items || [];
    if (!list.length) return '';
    return '<div class="sec-t" id="as-head"><h2>售后申请</h2><span>' + list.length + ' 笔</span></div>' +
      list.map(function (row) {
        var q = row.request, o = row.order;
        var tag = AS_TAG[q.status] || { label: q.status, cls: '' };
        var items = (q.items || []).map(function (i) {
          return esc(i.name) + ' ×' + i.qty;
        }).join('、');
        return '<article class="mq" id="as-' + esc(q.requestNo) + '" data-status="' + esc(q.status) + '">' +
          '<div class="top"><span class="no">' + esc(q.requestNo) + '</span>' +
            '<span class="tag ' + tag.cls + '">' + esc(tag.label) + '</span>' +
            '<span class="at">' + esc(dayClock(q.createdAt)) + '</span></div>' +
          '<div class="items"><div class="li"><span class="n">' + esc(items) + '</span>' +
            '<span class="q">' + money(q.amountCents) + '</span></div></div>' +
          '<div class="note"><b>原因</b>' + esc(q.reason) +
            '<br>订单 ' + esc(o.no) + ' · 送到 ' + esc(o.buildingName) + '</div>' +
          '<div class="ft"><div class="sum">应退<b>' + money(q.amountCents) + '</b></div>' +
            (q.status === 'pending'
              ? '<button class="btn btn--sm btn--ghost" id="as-no-' + esc(q.requestNo) + '"' +
                  (S.asBusy ? ' disabled' : '') + ' onclick="decideAfterSales(\'' + esc(q.requestNo) + '\',\'reject\')">驳回</button>' +
                '<button class="btn btn--sm btn--signal" id="as-ok-' + esc(q.requestNo) + '"' +
                  (S.asBusy ? ' disabled' : '') + ' onclick="decideAfterSales(\'' + esc(q.requestNo) + '\',\'approve\')">同意退款</button>'
              : '<span class="small muted">' + esc((q.refund && q.refund.statusLabel) || tag.label) +
                (q.refund && q.refund.evidenceIssue ? ' · 渠道记录待核实' : '') + '</span>') +
          '</div></article>';
      }).join('');
  }

  /* 已拒单的单：不进四个在办分段，单列在下面。
     卡片上只写履约结果与退款结果两件事 —— 两者是独立的，
     不能因为「已拒单」就写成「已退款」。 */
  var REFUND_TAG = {
    processing: { label: '退款处理中', cls: 'tag--warn' },
    succeeded: { label: '已退款', cls: 'tag--jade' },
    failed: { label: '退款失败', cls: 'tag--signal' }
  };

  /* 退款卡住的单：给一个显式的「查询退款」入口。
     服务如果在发起渠道前后中断，这一单的退款会停在「处理中」——
     点这里会先查渠道，渠道从没收到才用原退款号补发，绝不退第二次。 */
  async function retryRefund(no) {
    if (S.busy) return;
    S.busy = true;
    render();
    try {
      var r = await Api.post('/api/merchant/orders/' + encodeURIComponent(no) + '/refund/retry', {});
      var rf = r.refund || {};
      UI.toast(rf.evidenceIssue
        ? '渠道记录待核实：' + (rf.statusLabel || '退款处理中')
        : '退款状态：' + (rf.statusLabel || '未知'));
    } catch (e) {
      UI.toast(e.message || '查询退款没有完成');
    } finally {
      S.busy = false;
      await load();
    }
  }

  function rejectedCardHTML(o) {
    var rj = (o.events || []).filter(function (e) { return e.event === 'rejected'; })[0];
    var rf = o.refund || {};
    var tag = REFUND_TAG[rf.status] || { label: '未发起退款', cls: '' };
    return '<article class="mq mq--rejected" id="mq-' + esc(o.no) + '" data-no="' + esc(o.no) +
        '" data-status="' + esc(o.status) + '">' +
      '<div class="top"><span class="no">' + esc(o.no) + '</span>' +
        '<span class="tag">已拒单</span>' +
        '<span class="at">' + esc(dayClock(o.createdAt)) + ' 下单</span></div>' +
      (rj ? '<div class="note" id="rjwhy-' + esc(o.no) + '"><b>原因</b>' + esc(rj.reason || '') +
        (rj.actorName ? ' · ' + esc(rj.actorName) + ' ' + esc(clock(rj.at)) : '') + '</div>' : '') +
      '<div class="ft"><div class="sum">实付<b>' + money(o.amounts.totalCents) + '</b></div>' +
        (rf.evidenceIssue
          ? '<span class="tag tag--warn" id="rfe-' + esc(o.no) + '">渠道记录待核实</span>'
          : '') +
        (rf.status === 'succeeded'
          ? '<span class="tag ' + tag.cls + '" id="rfd-' + esc(o.no) + '" data-refund="' + esc(rf.status || '') + '">' +
              esc(tag.label) + (rf.amountCents ? ' ' + money(rf.amountCents) : '') + '</span>'
          : '<button class="btn btn--sm btn--ghost" id="rrf-' + esc(o.no) + '"' +
              (S.busy ? ' disabled' : '') + ' onclick="retryRefund(\'' + esc(o.no) + '\')">' +
              (rf.status === 'failed' ? '重试退款' : '查询退款') + '</button>' +
            '<span class="tag ' + tag.cls + '" id="rfd-' + esc(o.no) + '" data-refund="' + esc(rf.status || '') + '">' +
              esc(tag.label) + (rf.amountCents ? ' ' + money(rf.amountCents) : '') + '</span>') +
      '</div>' +
      (rf.status === 'failed' && rf.failureMessage
        ? '<div class="evt">' + esc(rf.failureMessage) + '</div>' : '') +
      '</article>';
  }

  function rejectedHTML() {
    var q = S.queue || {};
    var list = q.rejected || [];
    if (!list.length) return '';
    return '<div class="sec-t" id="mq-rejected-head"><h2>已拒单</h2><span>' + list.length + ' 单</span></div>' +
      list.map(rejectedCardHTML).join('');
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
        '拒单只对「已支付 · 待接单」的单开放：拒单后不再制作、不派骑手，' +
        '并按学生实付金额发起全额退款，退款结果单独显示。' +
        '本轮不做部分退款、真实汇付与商户分账。</p>' +
      afterSalesHTML() +
      rejectedHTML();
  }

  function render() {
    $('#status').innerHTML = UI.statusHTML();
    $('#bar').innerHTML = appbarHTML();
    var page = $('#page');
    page.className = 'page page--nobar';
    page.innerHTML = bodyHTML();

    /* 拒单面板放在 #page 外面：重新渲染列表不会把用户正在填的原因冲掉 */
    var slot = $('#rj-sheet-slot');
    if (slot) {
      slot.innerHTML = S.rejectNo ? rejectSheetHTML() : '';
      if (S.rejectNo) UI.openSheet('rj-sheet-slot');
      else UI.closeSheet();
    }
  }

  function refreshQueue() { load(); }

  g.selectSeg = selectSeg;
  g.pickStaff = pick;
  g.leaveShop = leave;
  g.doMove = move;
  g.openReject = openReject;
  g.closeReject = closeReject;
  g.onRejectReason = onReasonInput;
  g.submitReject = submitReject;
  g.retryRefund = retryRefund;
  g.decideAfterSales = decideAfterSales;
  g.refreshQueue = refreshQueue;

  /* 切回标签页时刷新一次：手机上没有轮询，也不能靠一直开着的定时器 */
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && S.phase === 'ready' && !S.busy) load();
  });

  boot();
})(window);
