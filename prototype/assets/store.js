/* 演示状态机：四端共用一份订单、一份账。
   所有金额用「分」存储，显示时统一走 money()。
   状态由 build(step) 纯函数生成，保证任何一端看到的是同一笔单。 */
(function (global) {
  var KEY = 'dshProtoV2';
  var RIDERS = {
    A: { id: 'A', name: '李佳', type: 'part', tag: '兼职' },
    B: { id: 'B', name: '王明远', type: 'full', tag: '全职' }
  };
  var MENU = [
    { id: 'beef', cat: '招牌', name: '小炒黄牛肉', spec: '中辣', price: 2600, soldOut: false, stock: 12 },
    { id: 'pork', cat: '招牌', name: '农家小炒肉', spec: '微辣', price: 2400, soldOut: false, stock: 6 },
    { id: 'rice', cat: '主食', name: '米饭', spec: '', price: 200, soldOut: false, stock: 88 },
    { id: 'soup', cat: '汤', name: '紫菜蛋花汤', spec: '', price: 600, soldOut: false, stock: 20 },
    { id: 'veg', cat: '素菜', name: '手撕包菜', spec: '', price: 1200, soldOut: true, stock: 0 }
  ];
  var FEE = { packing: 200, delivery: 300, coupon: 500, rate: 0.18 };

  function seed(opt) {
    opt = opt || {};
    return {
      v: Date.now(),
      step: 0,
      t0: Date.now(),
      open: true,
      scenario: opt.scenario || 'none',
      order: {
        no: 'A7-' + md() + '-0186',
        status: 'paid',
        cart: [{ id: 'beef', qty: 1 }, { id: 'rice', qty: 2 }, { id: 'soup', qty: 1 }],
        note: '少放辣，餐具 1 份。到了打我电话，别按门铃。',
        addr: { building: '7 号楼 2 单元 201', point: '门口交接', name: '周予安', phone: '138****6621' },
        seg1: { rider: null, claimedOff: null, pickedOff: null, stationOff: null },
        seg2: { rider: null, claimedOff: null, pickedOff: null, deliveredOff: null },
        createdOff: -1,
        receivedOff: null,
        rejectReason: null,
        print: 'ok'
      },
      refund: { state: 'none', itemId: null, qty: 0, amount: 0, reason: null, off: null },
      pay: { state: 'paid', no: 'HF' + Date.now().toString().slice(-10) },
      menu: MENU.map(function (m) { return Object.assign({}, m); }),
      notices: []
    };
  }

  function md() {
    var d = new Date();
    return String(d.getMonth() + 1) + String(d.getDate());
  }

  /* ---------- 单步动作 ---------- */
  function apply(s, i) {
    var o = s.order;
    if (i === 1) { o.status = 'accepted'; o.acceptedOff = 1; }
    if (i === 2) { o.status = 'ready'; o.cookedOff = 11; o.print = 'ok'; }
    if (i === 3) { o.status = 'seg1Claimed'; o.seg1.rider = 'A'; o.seg1.claimedOff = 12; }
    if (i === 4) { o.status = 'picked'; o.seg1.pickedOff = 19; }
    if (i === 5) { o.status = 'atStation'; o.seg1.stationOff = 24; }
    if (i === 6) { o.status = 'seg2Claimed'; o.seg2.rider = 'B'; o.seg2.claimedOff = 25; }
    if (i === 7) { o.status = 'seg2Picked'; o.seg2.pickedOff = 28; }
    if (i === 8) { o.status = 'delivered'; o.seg2.deliveredOff = 36; }
    if (i === 9) { o.receivedOff = 38; o.status = 'received'; }
    return s;
  }

  function build(step, opt) {
    var s = seed(opt);
    for (var i = 1; i <= step; i++) apply(s, i);
    s.step = step;
    if (opt && opt.scenario === 'soldout') {
      s.menu.forEach(function (m) { if (m.id === 'beef') { m.soldOut = true; m.stock = 0; } });
    }
    if (opt && opt.scenario === 'refund' && step >= 8) {
      s.refund = { state: 'processing', itemId: 'rice', qty: 1, amount: 200, reason: '少送', off: 39 };
    }
    if (opt && opt.scenario === 'emptybill') { s.emptyBill = true; }
    return s;
  }

  /* ---------- 计算 ---------- */
  function lineItems(s) {
    return s.order.cart.map(function (c) {
      var m = s.menu.filter(function (x) { return x.id === c.id; })[0];
      return { id: c.id, name: m.name, spec: m.spec, qty: c.qty, price: m.price, sum: m.price * c.qty };
    });
  }
  function totals(s) {
    var its = lineItems(s);
    var subtotal = its.reduce(function (a, b) { return a + b.sum; }, 0);
    var commission = Math.round((subtotal + FEE.packing) * FEE.rate);
    var refunded = s.refund.state === 'done' ? s.refund.amount : 0;
    return {
      items: its,
      subtotal: subtotal,
      packing: FEE.packing,
      delivery: FEE.delivery,
      coupon: FEE.coupon,
      total: subtotal + FEE.packing + FEE.delivery - FEE.coupon,
      commission: commission,
      merchant: subtotal + FEE.packing - commission - (s.refund.state === 'done' ? s.refund.amount : 0),
      platform: commission - FEE.coupon,
      refunded: refunded,
      refundable: subtotal + FEE.packing - (s.refund.state === 'done' ? s.refund.amount : 0)
    };
  }
  function studentState(s) {
    var st = s.order.status;
    if (st === 'paid') return { label: '等待商家接单', key: 'wait' };
    if (st === 'accepted') return { label: '商家制作中', key: 'cook' };
    if (st === 'ready' || st === 'seg1Claimed') return { label: '已出餐，等待取餐', key: 'ready' };
    if (st === 'picked' || st === 'atStation' || st === 'seg2Claimed' || st === 'seg2Picked') return { label: '配送中', key: 'ship' };
    if (st === 'delivered') return { label: '已送达', key: 'done' };
    if (st === 'received') return { label: '已取餐', key: 'got' };
    if (st === 'rejected') return { label: '商家已拒单', key: 'reject' };
    return { label: '—', key: 'none' };
  }
  /* 学生可见的时间线：只有接单、出餐、开始配送，运输期间不再新增节点 */
  function studentTimeline(s) {
    var o = s.order, out = [];
    out.push({ t: o.createdOff || -1, label: '订单已提交', done: true });
    out.push({ t: 0, label: '支付成功', done: true });
    if (o.acceptedOff != null) out.push({ t: o.acceptedOff, label: '商家已接单', done: true });
    if (o.cookedOff != null) out.push({ t: o.cookedOff, label: '已出餐', done: true });
    if (o.seg1.pickedOff != null) out.push({ t: o.seg1.pickedOff, label: '骑手已取餐，配送中', done: true });
    if (o.seg2.deliveredOff != null) out.push({ t: o.seg2.deliveredOff, label: '已送达', done: true });
    if (o.receivedOff != null) out.push({ t: o.receivedOff, label: '已取餐', done: true });
    return out;
  }
  function riderTask(s) {
    var o = s.order, st = o.status;
    if (st === 'ready' && !o.seg1.rider) return { kind: 'seg1', state: 'open' };
    if (st === 'seg1Claimed' && o.seg1.rider === 'A') return { kind: 'seg1', state: 'todo' };
    if (st === 'picked' && o.seg1.rider === 'A') return { kind: 'seg1', state: 'todo' };
    if (st === 'atStation') return { kind: 'seg2', state: s.scenario === 'seg2taken' ? 'taken' : 'open' };
    if (st === 'seg2Claimed' && o.seg2.rider === 'B') return { kind: 'seg2', state: 'todo' };
    if (st === 'seg2Picked' && o.seg2.rider === 'B') return { kind: 'seg2', state: 'todo' };
    if (st === 'delivered' && o.seg2.rider === 'B') return { kind: 'seg2', state: 'done' };
    return null;
  }

  /* ---------- 存取 ---------- */
  var cur = null;
  var subs = [];
  function read() {
    try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; }
  }
  function write(s) {
    s.v = Date.now();
    cur = s;
    try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {}
    subs.forEach(function (f) { f(s); });
  }
  function get() {
    if (!cur) {
      var q = null;
      try { q = new URLSearchParams(location.search); } catch (e) {}
      if (q && q.has('step')) {
        cur = build(parseInt(q.get('step'), 10) || 0, { scenario: q.get('scenario') || 'none' });
        write(cur);
        return cur;
      }
      var r = read();
      cur = r || build(0, {});
      if (!r) write(cur);
    }
    return cur;
  }
  function reset(opt) { write(build(0, opt || {})); }
  function goto(step, opt) {
    var s = get();
    write(build(Math.max(0, Math.min(9, step)), { scenario: s.scenario, soldout: s.scenario === 'soldout' }));
  }
  function next() { goto(get().step + 1); }
  function prev() { goto(get().step - 1); }

  function patch(fn) {
    var s = get();
    fn(s);
    write(s);
  }

  /* 轮询：多标签/iframe 下保持同步 */
  var lastV = 0;
  setInterval(function () {
    var r = read();
    if (r && r.v !== lastV && r.v !== (cur && cur.v)) {
      lastV = r.v; cur = r; subs.forEach(function (f) { f(r); });
    } else if (r) { lastV = r.v; }
  }, 500);

  global.Store = {
    KEY: KEY, RIDERS: RIDERS, FEE: FEE,
    get: get, reset: reset, goto: goto, next: next, prev: prev, patch: patch,
    build: build, totals: totals, lineItems: lineItems,
    studentState: studentState, studentTimeline: studentTimeline, riderTask: riderTask,
    on: function (f) { subs.push(f); },
    setScenario: function (sc) {
      var s = get();
      var n = build(s.step, { scenario: sc });
      write(n);
    },
    /* 具体业务动作 */
    accept: function () { patch(function (s) { s.order.status = 'accepted'; s.order.acceptedOff = 1; }); },
    reject: function (reason) { patch(function (s) { s.order.status = 'rejected'; s.order.rejectReason = reason; s.refund = { state: 'done', itemId: null, qty: 0, amount: totals(s).total, reason: '拒单', off: 1 }; }); },
    cook: function () { patch(function (s) { s.order.status = 'ready'; s.order.cookedOff = 11; }); },
    print: function (ok) { patch(function (s) { s.order.print = ok ? 'ok' : 'fail'; }); },
    claimSeg1: function () { patch(function (s) { s.order.status = 'seg1Claimed'; s.order.seg1.rider = 'A'; s.order.seg1.claimedOff = 12; }); },
    pickup: function () { patch(function (s) { s.order.status = 'picked'; s.order.seg1.pickedOff = 19; }); },
    station: function () { patch(function (s) { s.order.status = 'atStation'; s.order.seg1.stationOff = 24; }); },
    claimSeg2: function () { patch(function (s) { s.order.status = 'seg2Claimed'; s.order.seg2.rider = 'B'; s.order.seg2.claimedOff = 25; }); },
    leave: function () { patch(function (s) { s.order.status = 'seg2Picked'; s.order.seg2.pickedOff = 28; }); },
    deliver: function () { patch(function (s) { s.order.status = 'delivered'; s.order.seg2.deliveredOff = 36; }); },
    receive: function () { patch(function (s) { s.order.status = 'received'; s.order.receivedOff = 38; }); },
    setOpen: function (v) { patch(function (s) { s.open = v; }); },
    soldOut: function (id, v) { patch(function (s) { s.menu.forEach(function (m) { if (m.id === id) { m.soldOut = v; m.stock = v ? 0 : 10; } }); }); },
    cart: function (id, delta) {
      patch(function (s) {
        var it = s.order.cart.filter(function (c) { return c.id === id; })[0];
        var m = s.menu.filter(function (x) { return x.id === id; })[0];
        if (m.soldOut) return;
        if (!it) { if (delta > 0) s.order.cart.push({ id: id, qty: delta }); return; }
        it.qty += delta;
        if (it.qty <= 0) s.order.cart = s.order.cart.filter(function (c) { return c.id !== id; });
      });
    },
    pay: function () {
      var s = get();
      var n = build(0, { scenario: s.scenario });
      n.order.cart = s.order.cart;
      n.pay = { state: 'paid', no: 'HF' + Date.now().toString().slice(-10) };
      write(n);
    },
    refund: function (itemId, qty, reason) {
      patch(function (s) {
        var t = totals(s);
        var it = t.items.filter(function (x) { return x.id === itemId; })[0];
        s.refund = { state: 'pending', itemId: itemId, qty: qty, amount: it.price * qty, reason: reason, off: 39 };
      });
    },
    refundApprove: function () { patch(function (s) { s.refund.state = 'processing'; }); },
    refundDone: function () { patch(function (s) { s.refund.state = 'done'; }); },
    refundCancel: function () { patch(function (s) { s.refund = { state: 'none', itemId: null, qty: 0, amount: 0, reason: null, off: null }; }); }
  };
})(window);
