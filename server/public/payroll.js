/* 骑手薪酬：站长看本站、登记线下实付；骑手只看自己那本账。
 *
 * 页面不参与任何计算：
 *   · 应付由服务端按「履约记录 × 当时生效的单价」算出来，页面只展示；
 *   · 余额也由服务端给，登记成功后重新拉一遍，不在本地减；
 *   · 期间切换只是换个 period 重新问服务端，页面不推算归期。
 */
(function (g) {
  var S = {
    phase: 'boot',        // boot / no-session / ready / error
    role: null,           // manager / rider
    session: null,
    period: null,         // 'YYYY-MM'
    station: null,        // 站长视角的本站总览
    detail: null,         // 当前展开的骑手明细
    managers: [],
    riders: [],
    busy: false,
    error: null
  };

  var $ = UI.$, esc = UI.esc;

  /* 金额带千分位：4,500.00 比 4500.00 好读 */
  function money(cents) {
    var n = Number(cents || 0) / 100;
    var s = n.toFixed(2).split('.');
    s[0] = s[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return '¥' + s.join('.');
  }
  var EMP = { part_time: '兼职', full_time: '全职' };
  var KIND = { direct: '直送', seg1: '一段', seg2: '二段', monthly: '月薪' };

  function shiftPeriod(period, delta) {
    var y = Number(period.slice(0, 4));
    var m = Number(period.slice(5, 7)) + delta;
    while (m < 1) { m += 12; y -= 1; }
    while (m > 12) { m -= 12; y += 1; }
    return y + '-' + String(m).padStart(2, '0');
  }

  /* ---------------- 身份 ---------------- */

  async function boot() {
    S.session = await Api.call('/api/manager/session')
      .then(function (r) { S.role = 'manager'; return r.session; })
      .catch(function () { return null; });

    if (!S.session) {
      S.session = await Api.call('/api/rider/session')
        .then(function (r) { S.role = 'rider'; return r.session; })
        .catch(function () { return null; });
    }

    if (!S.session) {
      S.demoEnabled = await Api.call('/api/health')
        .then(function (h) { return !!(h && h.mode && h.mode.demoEnabled); })
        .catch(function () { return false; });
      if (S.demoEnabled) {
        S.managers = await Api.call('/api/demo/station-managers')
          .then(function (r) { return r.managers || []; })
          .catch(function () { return []; });
        S.riders = await Api.call('/api/demo/riders')
          .then(function (r) { return r.riders || []; })
          .catch(function () { return []; });
      }
      S.phase = 'no-session';
      render();
      return;
    }

    if (!S.period) S.period = (await Api.call('/api/health')).now.slice(0, 7);
    await load();
  }

  async function load() {
    if (!S.session) { S.phase = 'no-session'; render(); return; }
    if (S.phase !== 'ready') { S.phase = 'loading'; render(); }
    try {
      if (S.role === 'manager') {
        S.station = (await Api.call('/api/payroll/station', { period: S.period })).payroll;
        /* 明细跟着总览走：当前选中的骑手不在本站就清掉 */
        if (S.detail) {
          var still = (S.station.rows || []).some(function (r) { return r.rider.id === S.detail.rider.id; });
          if (still) await loadDetail(S.detail.rider.id);
          else S.detail = null;
        }
      } else {
        S.detail = (await Api.call('/api/payroll/me', { period: S.period })).payroll;
      }
      S.error = null;
      S.phase = 'ready';
    } catch (e) {
      if (e.status === 401) { S.session = null; S.role = null; await boot(); return; }
      S.error = e; S.phase = 'error';
    }
    render();
  }

  async function loadDetail(riderId) {
    var p = S.role === 'manager'
      ? await Api.call('/api/payroll/riders/' + encodeURIComponent(riderId), { period: S.period })
      : await Api.call('/api/payroll/me', { period: S.period });
    S.detail = p.payroll;
  }

  async function pickManager(managerId) {
    try {
      var r = await Api.post('/api/manager/session', { managerId: managerId });
      S.role = 'manager'; S.session = r.session; S.detail = null;
      S.period = (await Api.call('/api/health')).now.slice(0, 7);
      await load();
    } catch (e) { UI.toast(e.message || '建立站长会话失败'); }
  }

  async function pickRider(riderId) {
    try {
      var r = await Api.post('/api/rider/session', { riderId: riderId });
      S.role = 'rider'; S.session = r.session; S.detail = null;
      S.period = (await Api.call('/api/health')).now.slice(0, 7);
      await load();
    } catch (e) { UI.toast(e.message || '建立骑手会话失败'); }
  }

  function step(delta) {
    S.period = shiftPeriod(S.period, delta);
    load();
  }

  async function openRider(riderId) {
    try {
      await loadDetail(riderId);
      render();
    } catch (e) {
      UI.toast(e.message || '读不到这位骑手的账');
    }
  }

  /* 登记一笔线下实付。金额按「元」输入，换算成分再提交；
     服务端会再判一次余额与凭证，页面这边只做空值提示。 */
  async function submitPayout() {
    if (S.busy || !S.detail || S.role !== 'manager') return;
    var amountEl = $('#pay-amount');
    var voucherEl = $('#pay-voucher');
    var yuan = String((amountEl && amountEl.value) || '').trim();
    var voucher = String((voucherEl && voucherEl.value) || '').trim();
    var cents = Math.round(Number(yuan) * 100);

    if (!(cents > 0)) { UI.toast('先填一个大于 0 的金额'); return; }
    if (!voucher) { UI.toast('凭证编号必填'); return; }

    S.busy = true;
    render();
    try {
      var r = await Api.post('/api/payroll/payouts', {
        riderId: S.detail.rider.id, period: S.period,
        amountCents: cents, voucherNo: voucher
      });
      S.detail = r.payroll;
      await load();      // 总览与明细一起刷新
      if (r.duplicate) {
        UI.toast('这张凭证已经登记过，没有重复记账');
      } else {
        UI.toast('已登记 ' + money(cents) + '（凭证 ' + voucher + '）');
      }
    } catch (e) {
      UI.toast(e.message || '登记没有完成');
    } finally {
      S.busy = false;
      render();
    }
  }

  /* ---------------- 渲染 ---------------- */

  function appbarHTML() {
    return '<div class="appbar appbar--plain">' +
      '<h1>薪酬</h1>' +
      '<div style="display:flex;gap:2px">' +
      '<button class="icon-btn" id="pay-refresh" onclick="refreshPayroll()" aria-label="刷新">' +
        UI.ic('refresh', 20) + '</button>' +
      '</div></div>';
  }

  function periodHTML() {
    return '<div class="pr-period" id="pay-periodbar">' +
      '<button class="pr-step" id="pay-prev" onclick="stepPeriod(-1)" aria-label="上一个月">' + UI.ic('chev', 16) + '</button>' +
      '<div class="pr-now"><b id="pay-period" class="mono">' + esc(S.period || '') + '</b>' +
        '<span>' + (S.role === 'manager' ? '本站在办' : '我的账') + '</span></div>' +
      '<button class="pr-step" id="pay-next" onclick="stepPeriod(1)" aria-label="下一个月">' + UI.ic('chev', 16) + '</button>' +
      '</div>';
  }

  /* 总览与明细各有一组数字，id 必须分开：同一个 id 在页面上出现两次，
     querySelector 只会拿到第一个，测试与肉眼都会看串。 */
  function totalsHTML(p, suffix) {
    var sfx = suffix || '';
    return '<div class="pr-totals" id="pay-totals' + sfx + '" data-payable="' + p.payableCents +
        '" data-paid="' + p.paidCents + '" data-balance="' + p.balanceCents + '">' +
      '<div class="it"><span>应付</span><b id="pay-payable' + sfx + '">' + money(p.payableCents) + '</b></div>' +
      '<div class="it"><span>已实付</span><b id="pay-paid' + sfx + '">' + money(p.paidCents) + '</b></div>' +
      '<div class="it ' + (p.balanceCents > 0 ? 'due' : 'clear') + '"><span>待付</span>' +
        '<b id="pay-balance' + sfx + '">' + money(p.balanceCents) + '</b></div>' +
      '</div>';
  }

  /* 导出入口（#42）：打印版页面 + CSV 下载，都是只读导出 */
  function exportHTML() {
    if (!S.station) return '';
    var q = '?period=' + encodeURIComponent(S.period || '');
    return '<div class="pr-export" id="pay-export">' +
      '<a class="btn btn--ghost" id="pay-export-print" href="/payroll-export.html' + q + '">打印版工资单</a>' +
      '<a class="btn btn--ghost" id="pay-export-csv" href="/api/payroll/station/export.csv' + q + '" download>下载 CSV</a>' +
      '</div>';
  }

  function stationHTML() {
    var st = S.station;
    if (!st) return '';
    return '<div class="pr-head" id="pay-station" data-station="' + esc(st.station.id) + '"' +
        ' data-manager="' + esc(st.manager.id) + '">' +
      '<h2>' + esc(st.station.name) + '<span>' + esc(st.manager.name) + '</span></h2>' +
      '<div class="sub">' + esc(st.station.siteName) + ' · 只含本站骑手</div></div>' +
      exportHTML() +
      totalsHTML({
        payableCents: st.totals.payableCents, paidCents: st.totals.paidCents,
        balanceCents: st.totals.balanceCents
      }, '-station') +
      '<div class="pr-riders" id="pay-riders">' + (st.rows || []).map(function (r) {
        var on = S.detail && S.detail.rider.id === r.rider.id;
        return '<button class="pr-rider' + (on ? ' on' : '') + '" id="pay-rider-' + esc(r.rider.id) + '"' +
          ' data-rider="' + esc(r.rider.id) + '" onclick="openRider(\'' + esc(r.rider.id) + '\')">' +
          '<span class="nm">' + esc(r.rider.name) + '<i>' + EMP[r.rider.employment] + '</i>' +
            (!r.rider.active ? '<i class="warn">已停用</i>' : '') +
            (r.employment && r.employment.prorationPending ? '<i class="warn">折算未定</i>' : '') + '</span>' +
          '<span class="amt"><b>' + money(r.payableCents) + '</b>' +
            '<em class="' + (r.balanceCents > 0 ? 'due' : 'clear') + '">待付 ' + money(r.balanceCents) + '</em></span>' +
          '</button>';
      }).join('') + '</div>';
  }

  /* 任职期间说明：月薪出不出账由它决定，所以必须写在明细上，
     否则「整月在职零单」和「月中入职」在看页面上分不出来。 */
  function employmentHTML(d) {
    var e = d.employment;
    if (!e) return '';
    var day = function (s) { return s ? s.slice(5) : ''; };
    var text, cls = 'pr-emp';
    if (e.monthStatus === 'covered') {
      text = '本月整月在职（入职 ' + day(e.hiredOn) + (e.leftOn ? ' · 离职 ' + day(e.leftOn) : '') + '）';
    } else if (e.monthStatus === 'partial') {
      cls += ' pr-emp--warn';
      text = '本月只在职 ' + e.coveredDays + '/' + e.monthDays + ' 天：' +
        '月中入职或离职的折算规则未定，本月暂不出基本工资';
    } else {
      text = '本月不在职（入职 ' + e.hiredOn + (e.leftOn ? ' · 离职 ' + e.leftOn : '') + '）';
    }
    return '<div class="' + cls + '" id="pay-employment" data-month="' + e.monthStatus + '">' +
      text + '</div>';
  }

  /* 明细为空时说清楚是哪种空：兼职零单 / 不在职 / 折算未定，处理方式完全不同 */
  function emptyLinesHTML(d) {
    var e = d.employment || {};
    var t, p;
    if (d.rider.employment === 'part_time') {
      t = '这个月没有完成的段';
      p = '兼职按完成段计件，没有段就没有应付。';
    } else if (e.monthStatus === 'outside') {
      t = '这个月不在职';
      p = '入职前与离职后的整月不出工资。';
    } else if (e.monthStatus === 'partial') {
      t = '月中入职或离职，折算规则未定';
      p = '本月覆盖 ' + e.coveredDays + '/' + e.monthDays + ' 天，按天折算还是按月发放还没有业务规则，' +
        '所以这里不出账。';
    } else {
      t = '这个月没有应付';
      p = '';
    }
    return '<div class="empty" id="pay-no-lines"><b>' + t + '</b>' +
      (p ? '<p>' + p + '</p>' : '') + '</div>';
  }

  function detailHTML() {
    var d = S.detail;
    if (!d) {
      return S.role === 'manager'
        ? '<div class="empty" id="pay-pick"><b>选一位骑手</b><p>点上面的名字看他的明细、登记线下实付。</p></div>'
        : '';
    }
    var w = d.workload || {};
    return '<div class="pr-detail" id="pay-detail" data-rider="' + esc(d.rider.id) + '"' +
        ' data-period="' + esc(d.period) + '">' +
      '<h3>' + esc(d.rider.name) + '<span>' + EMP[d.rider.employment] + ' · ' +
        esc(d.rider.stationName) + '</span></h3>' +
      employmentHTML(d) +
      (d.rider.employment === 'full_time'
        ? '<div class="pr-work" id="pay-workload">工作量：一段 ' + (w.seg1 || 0) +
          ' · 二段 ' + (w.seg2 || 0) + ' · 直送 ' + (w.direct || 0) + '</div>'
        : '') +
      totalsHTML(d) +
      '<div class="sec-t"><h2>应付明细</h2><span>' + d.lines.length + ' 笔</span></div>' +
      (d.lines.length
        ? '<div class="pr-lines" id="pay-lines">' + d.lines.map(function (l) {
            return '<div class="ln" data-kind="' + esc(l.kind) + '">' +
              '<div class="l"><b>' + KIND[l.kind] + '</b>' +
                (l.orderNo ? '<span class="mono">' + esc(l.orderNo) + '</span>' : '<span>固定月薪</span>') +
                '<em>' + money(l.amountCents) + '</em></div>' +
              '<div class="s">' +
                (l.completedAt
                  ? '完成 ' + esc(clock(l.completedAt)) + ' · 单价 ' + money(l.unitCents)
                  : '按月计发 · 单价 ' + money(l.unitCents)) +
                '<span class="muted"> · 单价版本 ' + esc(l.rateEffectiveFrom) + '</span>' +
              '</div></div>';
          }).join('') + '</div>'
        : emptyLinesHTML(d)) +

      '<div class="sec-t"><h2>线下实付</h2><span>' + d.payouts.length + ' 笔</span></div>' +
      (d.payouts.length
        ? '<div class="pr-payouts" id="pay-payouts">' + d.payouts.map(function (p) {
            return '<div class="po" data-voucher="' + esc(p.voucherNo) + '">' +
              '<div class="l"><b>' + money(p.amountCents) + '</b>' +
                '<span class="mono">' + esc(p.voucherNo) + '</span></div>' +
              '<div class="s">' + esc(clock(p.paidAt)) + ' · 经办 ' + esc(p.handlerName) + '</div>' +
              '</div>';
          }).join('') + '</div>'
        : '<div class="empty" id="pay-no-payouts"><b>还没有实付记录</b>' +
          '<p>' + (S.role === 'manager' ? '线下付完在这里登记，凭证号要唯一。' : '站长登记后会出现在这里。') + '</p></div>') +

      (S.role === 'manager' && d.balanceCents > 0
        ? '<div class="pr-form" id="pay-form">' +
            '<div class="hd">登记一笔线下实付</div>' +
            '<label>金额（元）</label>' +
            '<input id="pay-amount" inputmode="decimal" placeholder="例如 2.00">' +
            '<label>凭证编号</label>' +
            '<input id="pay-voucher" maxlength="64" placeholder="例如 PV-2026-11-003">' +
            '<button class="btn btn--signal btn--block" id="pay-submit"' +
              (S.busy ? ' disabled' : '') + ' onclick="submitPayout()">' +
              (S.busy ? '正在提交…' : '登记实付') + '</button>' +
            '<p class="small muted">重复提交同一张凭证不会重复记账；超过待付余额会被拒绝。</p>' +
          '</div>'
        : S.role === 'manager' && d.balanceCents === 0 && d.payableCents > 0
          ? '<div class="pr-clear" id="pay-cleared">本月已结清</div>'
          : '') +
      '</div>';
  }

  function clock(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function bodyHTML() {
    if (S.phase === 'boot' || S.phase === 'loading') {
      return '<div class="loading">' + UI.ic('refresh', 18) + '正在读薪资…</div>' +
        '<div class="skel"></div><div class="skel"></div>';
    }

    if (S.phase === 'no-session') {
      return '<div class="retrybox" id="pay-no-session">' + UI.ic('wallet', 30) +
        '<b>没有可信身份</b>' +
        '<p>薪酬按会话定人：站长只看本站，骑手只看自己。' +
        (S.demoEnabled ? '这是本机测试模式，选一个身份进入。' : '这个环境没有开启本机测试身份入口。') +
        '</p>' +
        (S.demoEnabled
          ? '<div class="pr-picks">' +
              '<div class="t">站长</div>' +
              S.managers.map(function (m) {
                return '<button class="btn btn--ghost" id="pay-pick-mgr-' + esc(m.id) + '"' +
                  ' onclick="pickManager(\'' + esc(m.id) + '\')">' + esc(m.name) + '</button>';
              }).join('') +
              '<div class="t">骑手</div>' +
              S.riders.map(function (r) {
                return '<button class="btn btn--ghost" id="pay-pick-rider-' + esc(r.id) + '"' +
                  ' onclick="pickRider(\'' + esc(r.id) + '\')">' + esc(r.name) + '（' + EMP[r.employment] + '）</button>';
              }).join('') +
            '</div>'
          : '') +
        '</div>';
    }

    if (S.phase === 'error') {
      var e = S.error || {};
      return '<div class="retrybox" id="pay-error">' + UI.ic('alert', 28) +
        '<b>薪资加载失败</b><p>' + esc(e.message || '服务暂时不可用') + '</p>' +
        '<div class="why">' + esc(e.code || '') + (e.status ? ' · HTTP ' + e.status : '') + '</div>' +
        '<button class="btn btn--ink" style="margin-top:6px" onclick="refreshPayroll()">重新加载</button>' +
        '</div>';
    }

    return periodHTML() + (S.role === 'manager' ? stationHTML() : '') + detailHTML() +
      '<p class="small muted" style="margin:16px 2px;line-height:1.7">' +
        '应付由服务端按履约记录与当时生效的单价算；归期按北京时间。' +
        '这里登记的是线下实付，不是线上打款。</p>';
  }

  function render() {
    $('#status').innerHTML = UI.statusHTML();
    $('#bar').innerHTML = appbarHTML();
    var page = $('#page');
    page.className = 'page page--nobar';
    page.innerHTML = bodyHTML();
  }

  function refreshPayroll() { load(); }

  g.stepPeriod = step;
  g.openRider = openRider;
  g.submitPayout = submitPayout;
  g.refreshPayroll = refreshPayroll;
  g.pickManager = pickManager;
  g.pickRider = pickRider;

  boot();
})(window);
