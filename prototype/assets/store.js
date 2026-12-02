/* 演示状态机：四端共用一份订单、一份账。
   所有金额用「分」存储，显示时统一走 money()。
   店铺与菜单是静态目录（SHOPS），只有营业状态、售罄、购物车、订单状态进 state。
   配送条件（能不能送、运费多少、多久到）只有一个出口 feeAt(shop, area)：
   返回 null 表示这栋楼不送，返回 {fee:0} 表示送但免运费——两者不能混。
   营业状态只有一个出口 shopState(shopId, state)：
   'open' 可下单 / 'paused' 商家手动暂停 / 'closed' 本日未到营业时间。 */
(function (global) {
  var KEY = 'dshProtoV2';
  var RIDERS = {
    A: { id: 'A', name: '李佳', type: 'part', tag: '兼职' },
    B: { id: 'B', name: '王明远', type: 'full', tag: '全职' }
  };
  var FEE = { packing: 200, coupon: 500, rate: 0.18 };

  /* ---------- 楼栋：配送条件各不相同 ---------- */
  var AREAS = [
    { id: 'a7', name: '7 号楼 2 单元', short: '7 号楼', point: '门口交接', dist: '240 m' },
    { id: 'a3', name: '3 号楼 1 单元', short: '3 号楼', point: '自提柜 A-03', dist: '410 m' },
    { id: 'a5', name: '5 号楼 2 单元', short: '5 号楼', point: '门口交接', dist: '520 m' },
    { id: 'a9', name: '9 号楼 2 单元', short: '9 号楼', point: '自提柜 B-11', dist: '760 m' },
    { id: 'a11', name: '11 号楼 3 单元', short: '11 号楼', point: '送货上门', dist: '1.1 km' },
    { id: 'a1', name: '1 号楼 1 单元', short: '1 号楼', point: '门口交接', dist: '1.4 km' }
  ];

  /* ---------- 店铺与各自菜单 ----------
     门店卡只展示能核验的信息：店名、档口、品类、菜品与价格、起送、运费、时效。
     销量、明厨亮灶、可堂食这类没有数据来源的经营背书不进目录，也不在页面上出现。
     麦香在 3 号楼走自提柜，运费为 0：这是「可送但免运费」，与「不送」是两回事。 */
  var SHOPS = [
    {
      id: 'xiang', name: '湘味小炒', sub: '云栖店', kind: '米饭 · 现炒',
      photo: 'xiang.jpg',
      tags: ['米饭', '汤粥'], open: true, min: 1500, prep: 8,
      note: '一份现炒，米饭另点',
      /* 时效与起送刻意交叉：湘味更快但起送高，麦香更便宜但慢一点，
         这样「送达最快 / 起送最低」两个排序才有可见差别，不是装饰按钮 */
      delivery: { a7: { fee: 300, eta: 13 }, a3: { fee: 400, eta: 17 }, a5: { fee: 300, eta: 15 }, a9: { fee: 500, eta: 22 }, a11: null },
      dishes: [
        { id: 'beef', name: '小炒黄牛肉', cat: '招牌', kind: '米饭', price: 2600, spec: '中辣', img: 'beef.jpg', stock: 12, rep: true },
        { id: 'pork', name: '农家小炒肉', cat: '招牌', kind: '米饭', price: 2400, spec: '微辣', img: 'pork.jpg', stock: 6 },
        { id: 'cabbage', name: '手撕包菜', cat: '素菜', kind: '米饭', price: 1200, spec: '', img: 'cabbage.jpg', stock: 9 },
        { id: 'soup', name: '紫菜蛋花汤', cat: '汤', kind: '汤粥', price: 600, spec: '', img: 'soup.jpg', stock: 20 },
        { id: 'rice', name: '米饭', cat: '主食', kind: '米饭', price: 200, spec: '', img: '', stock: 88 }
      ]
    },
    {
      id: 'mai', name: '麦香早餐', sub: '南门档口', kind: '早餐 · 粥品',
      photo: 'mai.jpg',
      tags: ['早餐', '面食', '汤粥'], open: true, min: 800, prep: 4,
      note: '早上现蒸，可单点',
      delivery: { a7: { fee: 200, eta: 15 }, a3: { fee: 0, eta: 16 }, a5: { fee: 200, eta: 17 }, a9: { fee: 400, eta: 24 }, a11: { fee: 400, eta: 28 } },
      dishes: [
        { id: 'bao', name: '鲜肉包', cat: '招牌', kind: '早餐', price: 300, spec: '2 个装', img: 'bao.jpg', stock: 40, rep: true },
        { id: 'congee', name: '皮蛋瘦肉粥', cat: '粥品', kind: '汤粥', price: 600, spec: '', img: 'congee.jpg', stock: 25 },
        { id: 'soy', name: '现磨豆浆', cat: '饮品', kind: '早餐', price: 300, spec: '无糖', img: 'soy.jpg', stock: 50 },
        { id: 'egg', name: '茶叶蛋', cat: '小食', kind: '早餐', price: 200, spec: '', img: 'egg.jpg', stock: 30 }
      ]
    },
    {
      id: 'chuan', name: '川味小面', sub: '三食堂', kind: '面食 · 汤面',
      photo: null,
      tags: ['面食'], open: false, min: 1200, prep: 6, opensAt: '10:30',
      note: '现煮，辣度可选',
      delivery: { a7: { fee: 300, eta: 19 }, a3: null, a5: { fee: 300, eta: 21 }, a9: null, a11: null },
      dishes: [
        { id: 'noodles', name: '红烧牛肉面', cat: '招牌', kind: '面食', price: 1800, spec: '微辣', img: 'noodles.jpg', stock: 15, rep: true },
        { id: 'suantai', name: '酸辣粉', cat: '面食', kind: '面食', price: 1400, spec: '中辣', img: '', stock: 20 },
        { id: 'cucumber', name: '凉拌黄瓜', cat: '小食', kind: '小食', price: 800, spec: '', img: '', stock: 10 }
      ]
    }
  ];
  var CATS = ['米饭', '面食', '早餐', '汤粥'];

  /* 全局菜品索引：订单与购物车都靠它解析 */
  var DISH = {};
  SHOPS.forEach(function (sh) {
    sh.dishes.forEach(function (d) {
      DISH[d.id] = Object.assign({}, d, { shopId: sh.id, shopName: sh.name });
    });
  });

  function areaOf(id) { return AREAS.filter(function (a) { return a.id === id; })[0] || AREAS[0]; }
  function shopOf(id) { return SHOPS.filter(function (s) { return s.id === id; })[0] || SHOPS[0]; }
  /* 配送条件的唯一出口：没配就是送不到；配了 fee:0 是「送但免运费」 */
  function feeAt(shopId, areaId) {
    var sh = shopOf(shopId);
    return sh.delivery[areaId] || null;
  }
  /* 营业状态的唯一出口：目录里的营业时段 + 商家手动暂停，两件事分开存。
     学生端的可送店数、搜索、门店页、加购、结算全部问这一个函数。 */
  function shopState(shopId, s) {
    var sh = shopOf(shopId);
    if (s && s.paused && s.paused[shopId]) return 'paused';
    if (!sh.open) return 'closed';
    return 'open';
  }
  function isOpen(shopId, s) { return shopState(shopId, s) === 'open'; }
  function dishOf(id, s) {
    var d = DISH[id];
    if (!d) return null;
    return Object.assign({}, d, { soldOut: !!(s && s.soldOut && s.soldOut[id]) });
  }

  function md() {
    var d = new Date();
    return String(d.getMonth() + 1) + String(d.getDate());
  }

  function seed(opt) {
    opt = opt || {};
    var s = {
      v: Date.now(),
      step: 0,
      t0: Date.now(),
      /* 商家手动暂停接单的店：{ shopId: true }。
         和目录里的 open（本日营业时段）分开，暂停不影响购物车，恢复后原单可续。 */
      paused: {},
      area: 'a7',
      scenario: opt.scenario || 'none',
      soldOut: {},
      cart: { shopId: 'xiang', items: [{ id: 'beef', qty: 1 }, { id: 'rice', qty: 2 }, { id: 'soup', qty: 1 }] },
      order: {
        no: 'A7-' + md() + '-0186',
        shopId: 'xiang',
        status: 'paid',
        cart: [{ id: 'beef', qty: 1 }, { id: 'rice', qty: 2 }, { id: 'soup', qty: 1 }],
        deliveryFee: 300,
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
      menu: [],
      notices: []
    };
    if (opt.scenario === 'soldout') s.soldOut = { beef: true };
    rebuildMenu(s);
    return s;
  }
  function rebuildMenu(s) {
    s.menu = SHOPS[0].dishes.map(function (d) { return dishOf(d.id, s); });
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
    if (opt && opt.scenario === 'refund' && step >= 8) {
      s.refund = { state: 'processing', itemId: 'rice', qty: 1, amount: 200, reason: '少送', off: 39 };
    }
    return s;
  }

  /* ---------- 计算 ---------- */
  function lineItems(s) {
    return (s.order.cart || []).map(function (c) {
      var m = dishOf(c.id, s) || { name: c.id, spec: '', price: 0 };
      return { id: c.id, name: m.name, spec: m.spec, qty: c.qty, price: m.price, sum: m.price * c.qty };
    });
  }
  function totals(s) {
    var its = lineItems(s);
    var subtotal = its.reduce(function (a, b) { return a + b.sum; }, 0);
    var commission = Math.round((subtotal + FEE.packing) * FEE.rate);
    var delivery = s.order.deliveryFee != null ? s.order.deliveryFee : 300;
    var refunded = s.refund.state === 'done' ? s.refund.amount : 0;
    return {
      items: its,
      subtotal: subtotal,
      packing: FEE.packing,
      delivery: delivery,
      coupon: FEE.coupon,
      total: subtotal + FEE.packing + delivery - FEE.coupon,
      commission: commission,
      merchant: subtotal + FEE.packing - commission - refunded,
      platform: commission - FEE.coupon,
      refunded: refunded,
      refundable: subtotal + FEE.packing - refunded
    };
  }
  /* 购物车：按当前楼栋与店铺重算，和店铺页、首页共用同一口径。
     block 是「为什么现在不能提交」，null 才代表这笔单可以付：
       empty       购物车空
       unreachable 当前门店不送这个楼栋（feeAt 为 null，不是运费 0）
       paused      商家暂停接单
       closed      本日未到营业时间
       gap         未达起送额
     不能提交时 total 一律为 null。不配送连 fee 也是 null——
     没有配送条件就没有报价；暂停/休息仍保留 quote，只是按钮不可用。 */
  function cartTotals(s) {
    var shop = shopOf(s.cart.shopId);
    var state = shopState(shop.id, s);
    var f = feeAt(shop.id, s.area);
    var its = s.cart.items.map(function (c) {
      var m = dishOf(c.id, s) || { name: c.id, spec: '', price: 0 };
      return { id: c.id, name: m.name, spec: m.spec, qty: c.qty, price: m.price, sum: m.price * c.qty };
    });
    var subtotal = its.reduce(function (a, b) { return a + b.sum; }, 0);
    var gap = f ? Math.max(0, shop.min - subtotal) : null;
    /* quote：运费与优惠都算得出来时的金额；total：只有真能提交时才有。
       两者分开，是为了让「暂停接单」能显示金额但按钮不可用，
       而「不配送」连金额都不显示（没有运费就没有报价）。 */
    var quote = f ? subtotal + FEE.packing + f.fee - FEE.coupon : null;
    var block = !its.length ? 'empty'
      : !f ? 'unreachable'
      : state === 'paused' ? 'paused'
      : state === 'closed' ? 'closed'
      : gap > 0 ? 'gap'
      : null;
    return {
      items: its,
      shop: shop,
      state: state,
      fee: f ? f.fee : null,
      eta: f ? f.eta : null,
      subtotal: subtotal,
      packing: FEE.packing,
      delivery: f ? f.fee : null,
      coupon: FEE.coupon,
      quote: quote,
      total: block ? null : quote,
      count: its.reduce(function (a, b) { return a + b.qty; }, 0),
      gap: gap,
      deliverable: !!f,
      block: block,
      canOrder: !block
    };
  }
  /* 当前楼栋能送的店：open 与休息分开，排序在这里发生。
     state 决定一切：暂停接单的店不进可送列表，但仍在「休息」分区里可见，
     不是被删掉——删店会让人以为数据丢了。 */
  function shopsAt(s, opt) {
    opt = opt || {};
    var list = SHOPS.map(function (sh) {
      var f = feeAt(sh.id, s.area);
      if (!f) return null;
      var state = shopState(sh.id, s);
      var rep = sh.dishes.filter(function (d) { return d.rep; })[0] || sh.dishes[0];
      return {
        id: sh.id, name: sh.name, sub: sh.sub, kind: sh.kind, tags: sh.tags,
        photo: sh.photo, min: sh.min, prep: sh.prep, note: sh.note, opensAt: sh.opensAt,
        fee: f.fee, eta: f.eta, rep: rep,
        state: state, open: state === 'open',
        stateLabel: state === 'paused' ? '暂停接单' : state === 'closed' ? '休息中' : '',
        /* 推荐橱窗：只取有图的菜，最多 5 个，顺序沿用菜单顺序 */
        rec: sh.dishes.filter(function (d) { return d.img; }).slice(0, 5)
          .map(function (d) { return dishOf(d.id, s); }),
        dishes: sh.dishes.map(function (d) { return dishOf(d.id, s); })
      };
    }).filter(Boolean);

    var q = (opt.q || '').trim();
    if (q) {
      list = list.map(function (sh) {
        var nameHit = sh.name.indexOf(q) >= 0 || sh.sub.indexOf(q) >= 0;
        var hit = sh.dishes.filter(function (d) { return d.name.indexOf(q) >= 0; })[0];
        if (!nameHit && !hit) return null;
        /* 搜到菜名时，把命中的那道菜挪到橱窗第一位，别让人翻着找 */
        var rec = hit
          ? [dishOf(hit.id, s)].concat(sh.rec.filter(function (d) { return d.id !== hit.id; })).slice(0, 5)
          : sh.rec;
        return Object.assign({}, sh, { hitDish: hit || null, rep: hit || sh.rep, rec: rec });
      }).filter(Boolean);
    }
    if (opt.cat && opt.cat !== '全部') {
      list = list.filter(function (sh) { return sh.tags.indexOf(opt.cat) >= 0; });
    }
    var open = list.filter(function (sh) { return sh.open; });
    var rest = list.filter(function (sh) { return !sh.open; });
    var sort = opt.sort || 'eta';
    var cmp = sort === 'min'
      ? function (a, b) { return a.min - b.min || a.eta - b.eta; }
      : function (a, b) { return a.eta - b.eta || a.min - b.min; };
    open.sort(cmp);
    rest.sort(cmp);
    return { open: open, rest: rest, all: open.concat(rest) };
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
  function migrate(r) {
    if (!r.cart) r.cart = { shopId: 'xiang', items: (r.order.cart || []).slice() };
    if (!r.soldOut) r.soldOut = {};
    if (!r.paused) r.paused = {};
    if (!r.area) r.area = 'a7';
    if (r.order.deliveryFee == null) r.order.deliveryFee = 300;
    rebuildMenu(r);
    return r;
  }
  function get() {
    if (!cur) {
      var q = null;
      try { q = new URLSearchParams(location.search); } catch (e) {}
      if (q && q.has('step')) {
        cur = build(parseInt(q.get('step'), 10) || 0, { scenario: q.get('scenario') || 'none' });
        if (q.get('area')) cur.area = q.get('area');
        write(cur);
        return cur;
      }
      var r = read();
      cur = r ? migrate(r) : build(0, {});
      if (!r) write(cur);
    }
    return cur;
  }
  function reset(opt) { write(build(0, opt || {})); }
  function goto(step) {
    var s = get();
    var n = build(Math.max(0, Math.min(9, step)), { scenario: s.scenario });
    n.area = s.area;
    write(n);
  }
  function next() { goto(get().step + 1); }
  function prev() { goto(get().step - 1); }
  function patch(fn) { var s = get(); fn(s); write(s); }

  var lastV = 0;
  setInterval(function () {
    var r = read();
    if (r && r.v !== lastV && r.v !== (cur && cur.v)) {
      lastV = r.v; cur = migrate(r); subs.forEach(function (f) { f(cur); });
    } else if (r) { lastV = r.v; }
  }, 500);

  global.Store = {
    KEY: KEY, RIDERS: RIDERS, FEE: FEE, SHOPS: SHOPS, AREAS: AREAS, CATS: CATS,
    get: get, reset: reset, goto: goto, next: next, prev: prev, patch: patch,
    build: build, totals: totals, lineItems: lineItems, cartTotals: cartTotals,
    shopsAt: shopsAt, feeAt: feeAt, shopOf: shopOf, areaOf: areaOf, dishOf: dishOf,
    shopState: shopState, isOpen: isOpen,
    studentState: studentState, studentTimeline: studentTimeline, riderTask: riderTask,
    on: function (f) { subs.push(f); },
    setArea: function (id) { patch(function (s) { s.area = id; }); },
    setScenario: function (sc) {
      var s = get();
      write(build(s.step, { scenario: sc }));
    },
    accept: function () { patch(function (s) { s.order.status = 'accepted'; s.order.acceptedOff = 1; }); },
    reject: function (reason) {
      patch(function (s) {
        s.order.status = 'rejected'; s.order.rejectReason = reason;
        s.refund = { state: 'done', itemId: null, qty: 0, amount: totals(s).total, reason: '拒单', off: 1 };
      });
    },
    cook: function () { patch(function (s) { s.order.status = 'ready'; s.order.cookedOff = 11; }); },
    print: function (ok) { patch(function (s) { s.order.print = ok ? 'ok' : 'fail'; }); },
    claimSeg1: function () { patch(function (s) { s.order.status = 'seg1Claimed'; s.order.seg1.rider = 'A'; s.order.seg1.claimedOff = 12; }); },
    pickup: function () { patch(function (s) { s.order.status = 'picked'; s.order.seg1.pickedOff = 19; }); },
    station: function () { patch(function (s) { s.order.status = 'atStation'; s.order.seg1.stationOff = 24; }); },
    claimSeg2: function () { patch(function (s) { s.order.status = 'seg2Claimed'; s.order.seg2.rider = 'B'; s.order.seg2.claimedOff = 25; }); },
    leave: function () { patch(function (s) { s.order.status = 'seg2Picked'; s.order.seg2.pickedOff = 28; }); },
    deliver: function () { patch(function (s) { s.order.status = 'delivered'; s.order.seg2.deliveredOff = 36; }); },
    receive: function () { patch(function (s) { s.order.status = 'received'; s.order.receivedOff = 38; }); },
    setOpen: function (v) { Store.setShopOpen('xiang', v); },
    /* 商家营业开关：只改这家店的接单状态，不动购物车、不删店、不动演示数据 */
    setShopOpen: function (shopId, v) {
      patch(function (s) {
        if (!s.paused) s.paused = {};
        if (v) delete s.paused[shopId]; else s.paused[shopId] = true;
      });
    },
    soldOut: function (id, v) {
      patch(function (s) { s.soldOut[id] = !!v; rebuildMenu(s); });
    },
    /* 购物车：只装一家店，换店先清空。
       暂停接单 / 休息中的店不接受加购——页面上没有按钮，这里再拦一次，
       保证无论从哪儿调用都改不了不可售状态。 */
    cart: function (shopId, id, delta) {
      if (shopState(shopId, get()) !== 'open') return false;
      var switched = false;
      patch(function (s) {
        if (s.cart.shopId !== shopId) {
          if (s.cart.items.length) switched = true;
          s.cart = { shopId: shopId, items: [] };
        }
        var it = s.cart.items.filter(function (c) { return c.id === id; })[0];
        var d = dishOf(id, s);
        if (d && d.soldOut) return;
        if (!it) { if (delta > 0) s.cart.items.push({ id: id, qty: delta }); return; }
        it.qty += delta;
        if (it.qty <= 0) s.cart.items = s.cart.items.filter(function (c) { return c.id !== id; });
      });
      return switched;
    },
    clearCart: function (shopId) {
      patch(function (s) { s.cart = { shopId: shopId, items: [] }; });
    },
    /* 模拟支付：唯一的提交口。不可结算时直接拒绝，不写任何订单。
       页面上的按钮只是入口，真正的判据在这里，从任何路由进来都拦得住。 */
    pay: function () {
      var s = get();
      var ct = cartTotals(s);
      if (!ct.canOrder) return { ok: false, block: ct.block };
      var n = build(0, { scenario: s.scenario });
      n.area = s.area;
      n.paused = Object.assign({}, s.paused);
      n.cart = { shopId: s.cart.shopId, items: s.cart.items.slice() };
      n.order.cart = s.cart.items.slice();
      n.order.shopId = s.cart.shopId;
      n.order.deliveryFee = ct.delivery;
      n.pay = { state: 'paid', no: 'HF' + Date.now().toString().slice(-10) };
      write(n);
      return { ok: true };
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
