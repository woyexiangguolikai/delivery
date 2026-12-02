/* 让演示时间跟随当前时刻，避免出现「状态栏 21:52、订单 12:12」这种穿帮。
   每个带 data-t 的元素写的是相对现在的分钟偏移，静态值只作 JS 失效时的兜底。
   中间产物，任务 2 会由真实数据替换。 */
(function () {
  var pad = function (n) { return String(n).padStart(2, '0'); };
  var now = new Date();
  var hhmm = function (d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
  var at = function (m) { return new Date(now.getTime() + m * 60000); };

  document.querySelectorAll('[data-clock]').forEach(function (el) {
    el.textContent = hhmm(now);
  });

  document.querySelectorAll('[data-t]').forEach(function (el) {
    el.textContent = hhmm(at(parseFloat(el.dataset.t)));
  });

  document.querySelectorAll('[data-date]').forEach(function (el) {
    el.textContent = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  });

  document.querySelectorAll('[data-weekday]').forEach(function (el) {
    el.textContent = '周' + '日一二三四五六'.charAt(now.getDay());
  });

  document.querySelectorAll('[data-order]').forEach(function (el) {
    el.textContent = el.dataset.order + '-' + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + el.dataset.tail;
  });

  document.querySelectorAll('[data-mmss]').forEach(function (el) {
    var s = parseInt(el.dataset.mmss, 10);
    el.textContent = pad(Math.floor(s / 60)) + ':' + pad(s % 60);
  });
})();
