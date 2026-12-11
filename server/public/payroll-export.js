/* 工资单打印版（Issue #42）。
 *
 * 这页只做展示与打印：
 *   · 数字全部来自服务端 /api/payroll/station/export —— 与 CSV 导出、
 *     薪酬页同一次计算的结果，页面不参与任何计算；
 *   · 下载 CSV 直接指向导出接口（带会话 cookie），文件内容与这页逐分一致；
 *   · 403 / 401 照实显示：跨站、没登录的访问拿不到任何明细。
 */
(function (g) {
  var $ = UI.$, esc = UI.esc;
  var EMP = { part_time: '兼职', full_time: '全职' };
  var MONTH = { covered: '整月在职', partial: '月中入职或离职', outside: '不在职' };

  function money(cents) {
    var n = Number(cents || 0) / 100;
    var s = n.toFixed(2).split('.');
    s[0] = s[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return '¥' + s.join('.');
  }
  function clockBJ(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /* ---------------- 渲染 ---------------- */

  function headHTML(doc) {
    return '<div class="pex-head" id="pex-head" data-period="' + esc(doc.period) + '"' +
      ' data-station="' + esc(doc.station.id) + '">' +
      '<div>站点：' + esc(doc.station.name) + '（' + esc(doc.station.id) + '）· 校区：' + esc(doc.station.siteName) +
      ' · 站长：' + esc(doc.manager.name) + '</div>' +
      '<div>期间：' + esc(doc.period) + '（北京时间）· 生成时间：' + clockBJ(doc.generatedAt) +
      ' · 金额单位：人民币元（对账以分为准）</div></div>';
  }

  function actionsHTML(doc) {
    var q = '?period=' + encodeURIComponent(doc.period);
    return '<div class="pex-actions" id="pex-actions">' +
      '<button class="btn btn--ink" id="pex-print" onclick="window.print()">打印</button>' +
      '<a class="btn btn--ghost" id="pex-csv" href="/api/payroll/station/export.csv' + q +
        '" download="payroll-' + esc(doc.station.id) + '-' + esc(doc.period) + '.csv">下载 CSV</a>' +
      '</div>';
  }

  function lineTableHTML(d) {
    if (!d.lines.length) {
      return '<p class="muted">本月没有应付行（' + (
        d.rider.employment === 'full_time'
          ? (d.employment.monthStatus === 'outside' ? '不在职' : '折算待定或无月薪')
          : '兼职零单') + '）</p>';
    }
    return '<table id="pex-lines-' + esc(d.rider.id) + '"><thead><tr>' +
      '<th>类别</th><th>订单号</th><th>段次</th><th>完成时间（北京时间）</th>' +
      '<th>单价生效日</th><th class="num">单价</th><th class="num">金额</th></tr></thead><tbody>' +
      d.lines.map(function (l) {
        return '<tr>' +
          '<td>' + esc(l.label) + '</td>' +
          '<td>' + esc(l.orderNo || '（固定月薪）') + '</td>' +
          '<td>' + (l.segment || '—') + '</td>' +
          '<td>' + (l.completedAt ? clockBJ(l.completedAt) : '按月计发') + '</td>' +
          '<td>' + esc(l.rateEffectiveFrom) + '</td>' +
          '<td class="num">' + money(l.unitCents) + '</td>' +
          '<td class="num">' + money(l.amountCents) + '</td></tr>';
      }).join('') +
      '<tr class="pex-total"><td colspan="6">应付小计</td>' +
      '<td class="num">' + money(d.payableCents) + '</td></tr>' +
      '</tbody></table>';
  }

  function payoutTableHTML(d) {
    if (!d.payouts.length) return '<p class="muted">本月没有实付记录</p>';
    return '<table id="pex-payouts-' + esc(d.rider.id) + '"><thead><tr>' +
      '<th>凭证号</th><th>经办人</th><th>付款时间（北京时间）</th>' +
      '<th class="num">金额</th><th>备注</th></tr></thead><tbody>' +
      d.payouts.map(function (p) {
        return '<tr data-voucher="' + esc(p.voucherNo) + '">' +
          '<td>' + esc(p.voucherNo) + '</td>' +
          '<td>' + esc(p.handlerName) + '</td>' +
          '<td>' + clockBJ(p.paidAt) + '</td>' +
          '<td class="num">' + money(p.amountCents) + '</td>' +
          '<td>' + esc(p.note || '') + '</td></tr>';
      }).join('') +
      '<tr class="pex-total"><td colspan="3">已实付小计</td>' +
      '<td class="num">' + money(d.paidCents) + '</td><td></td></tr>' +
      '</tbody></table>';
  }

  function riderHTML(d, i) {
    var e = d.employment;
    var emp = EMP[d.rider.employment] || d.rider.employment;
    return '<div class="pex-rider" id="pex-rider-' + esc(d.rider.id) + '" data-rider="' + esc(d.rider.id) + '">' +
      '<h2>' + (i + 1) + '. ' + esc(d.rider.name) + '（' + emp + ' · ' + esc(d.rider.id) + '）</h2>' +
      '<div>任职：' + MONTH[e.monthStatus] + '（入职 ' + esc(e.hiredOn) +
        (e.leftOn ? ' · 离职 ' + esc(e.leftOn) : '') + '）' +
        (e.monthStatus === 'partial'
          ? '<span class="pex-warn"> · 本月覆盖 ' + e.coveredDays + '/' + e.monthDays +
            ' 天，折算规则未定，本月暂不出基本工资（折算待定）</span>' : '') + '</div>' +
      (d.rider.employment === 'full_time'
        ? '<div>工作量：一段 ' + d.workload.seg1 + ' · 二段 ' + d.workload.seg2 +
          ' · 直送 ' + d.workload.direct + '（月薪按任职计发，工作量不参与金额）</div>'
        : '<div>工作量：一段 ' + d.workload.seg1 + ' · 二段 ' + d.workload.seg2 +
          ' · 直送 ' + d.workload.direct + '</div>') +
      '<h3>应付明细</h3>' + lineTableHTML(d) +
      '<h3>线下实付</h3>' + payoutTableHTML(d) +
      '<div>余额（应付 − 已付）：<b>' + money(d.balanceCents) + '</b></div>' +
      '</div>';
  }

  function totalsHTML(doc) {
    return '<div class="pex-totals" id="pex-totals"' +
      ' data-payable="' + doc.totals.payableCents + '"' +
      ' data-paid="' + doc.totals.paidCents + '"' +
      ' data-balance="' + doc.totals.balanceCents + '">' +
      '<table><tbody><tr><th>合计应付</th><td class="num">' + money(doc.totals.payableCents) + '</td></tr>' +
      '<tr><th>合计已实付</th><td class="num">' + money(doc.totals.paidCents) + '</td></tr>' +
      '<tr><th>合计余额</th><td class="num">' + money(doc.totals.balanceCents) + '</td></tr></tbody></table></div>';
  }

  function errorHTML(e) {
    var cls = e.status === 403 ? 'pex-warn' : 'muted';
    return '<div class="retrybox" id="pex-error" data-status="' + (e.status || 0) + '">' +
      UI.ic('alert', 28) + '<b>' + (e.status === 403 ? '没有权限' : '工资单加载失败') + '</b>' +
      '<p class="' + cls + '">' + esc(e.message || '服务暂时不可用') + '</p>' +
      '<div class="why">' + esc(e.code || '') + (e.status ? ' · HTTP ' + e.status : '') + '</div>' +
      '</div>';
  }

  function render(doc) {
    var html = '<div class="pex-doc" id="pex-doc">' +
      '<h1>站点工资单</h1>' +
      headHTML(doc) +
      actionsHTML(doc) +
      doc.riders.map(riderHTML).join('') +
      totalsHTML(doc) +
      '<p class="pex-foot">应付由服务端按履约记录与完成当天生效的单价核算；' +
      '月中入职或离职的折算规则未定，本月不出基本工资，只标注待定。' +
      '本页与 CSV 导出来自同一份核算结果；导出是只读操作，不改变任何付款或核算结果。</p>' +
      '</div>';
    $('#page').innerHTML = html;
  }

  /* ---------------- 启动 ---------------- */

  (async function boot() {
    var period = '';
    try {
      period = new URLSearchParams(location.search).get('period') || '';
      if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(period)) period = '';
    } catch (e) { period = ''; }

    try {
      var r = await Api.call('/api/payroll/station/export',
        period ? { period: period } : undefined);
      render(r.export);
    } catch (e) {
      $('#page').innerHTML = '<div class="pex-doc">' + errorHTML(e) + '</div>';
    }
  })();
})(window);
