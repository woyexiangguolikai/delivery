/* 演示状态机：四端共用一份「订单集合」与一条「资金流水」。
   所有金额用「分」存储，显示时统一走 money()。

   本轮（#4）立的三条不变式，改任何一处都要先读这三条：

   0) 订单按号存放，一笔一笔都是独立的。
      s.orders 是数组，每笔自带商品与地址快照、支付流水（payNo）、履约状态、退款流水。
      支付只 push，不覆盖上一笔；第二单不会顶掉第一单。
      要用哪一单必须显式指定：current(s, no) 或先 focus(no)。
      **没有「取最新一笔」的兜底** —— 学生、商家、骑手、站长的每个动作都带订单号，
      否则处理 A 单的动作会落到 B 单上。

   1) 已付订单只读。
      支付成功那一刻把门店、楼栋、交付点、商品规格/数量/单价、包装费、配送费、
      优惠、实付金额写进 order 快照。之后加菜、换楼、换店、改菜单价格，只动
      cart / area / DISH，order 一个字段都不改。totals() 只读快照，不读实时菜单。

   2) 购物车是草稿。
      cart 里只有 id + qty，价格实时取；order.items 是冻结的。两者不能互相污染。

   3) 退款守恒。
      paidTotal = merchant + platform + deliveryRevenue + refunded
      每一笔退款同时冲回商家应结、平台佣金、配送收入（全退时三项都归零），
      不允许出现商家负应结，也不允许佣金或配送费在退款后还挂在账上。

   配送条件（能不能送、运费多少、多久到）只有一个出口 feeAt(shop, area)：
   返回 null 表示这栋楼不送，返回 {fee:0} 表示送但免运费——两者不能混。
   营业状态只有一个出口 shopState(shopId, state)：
   'open' 可下单 / 'paused' 商家手动暂停 / 'closed' 本日未到营业时间。
   库存只有一个出口 stockOf(id, state)：DISH 的初值 − 已售 + 商家改过的余量。
*/
(function (global) {
  var KEY = 'dshProtoV3';
  var RIDERS = {
    A: { id: 'A', name: '李佳', type: 'part', tag: '兼职' },
    B: { id: 'B', name: '王明远', type: 'full', tag: '全职' }
  };
  var FEE = { packing: 200, coupon: 500, rate: 0.18, couponName: '首单券' };
  /* 段次单价与月薪：本轮验收数据，仅作测试用，不代表正式经营政策 */
  var PAY = { seg1: 200, seg2: 300, base: 450000 };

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

  /* 演示订单：一份 36 元的已付订单，只能从 ?step= / ?demo= 入口载入 */
  var DEMO_ITEMS = [{ id: 'beef', qty: 1 }, { id: 'rice', qty: 2 }, { id: 'soup', qty: 1 }];
  var DEMO_NOTE = '少放辣，餐具 1 份。到了打我电话，别按门铃。';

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

  /* ---------- 库存 ---------- */
  /* 余量 = 目录初值（或商家改过的值）− 已售。售罄与库存归零是同一件事：
     学生端只会看到「售罄」，不会看到一个 0 却还能加购的商品。 */
  function stockOf(id, s) {
    var d = DISH[id];
    if (!d) return 0;
    var base = (s && s.stock && s.stock[id] != null) ? s.stock[id] : d.stock;
    var used = (s && s.stockUsed && s.stockUsed[id]) || 0;
    return Math.max(0, base - used);
  }
  function dishOf(id, s) {
    var d = DISH[id];
    if (!d) return null;
    var stock = stockOf(id, s);
    return Object.assign({}, d, {
      soldOut: !!(s && s.soldOut && s.soldOut[id]) || stock <= 0,
      stock: stock
    });
  }

  function md() {
    var d = new Date();
    return String(d.getMonth() + 1) + String(d.getDate());
  }
  function money(c) { return '¥' + (c / 100).toFixed(2); }
  function sumBy(list, f) { return list.reduce(function (a, b) { return a + f(b); }, 0); }

  /* 最大余额法：把 total 按 weights 分摊到各项，合计精确等于 total。
     优惠与抽成都用它分摊，避免「各行四舍五入后合计对不上总额」这种对不上账的经典问题。 */
  function alloc(weights, total) {
    var n = weights.length;
    if (!n) return [];
    var wsum = weights.reduce(function (a, b) { return a + b; }, 0);
    if (!wsum || !total) return weights.map(function () { return 0; });
    var base = [], frac = [], used = 0;
    for (var i = 0; i < n; i++) {
      var v = weights[i] * total / wsum;
      var f = Math.floor(v);
      base.push(f); used += f;
      frac.push({ i: i, r: v - f });
    }
    frac.sort(function (a, b) { return b.r - a.r || a.i - b.i; });
    var k = 0;
    while (used < total && k < n * 2) { base[frac[k % n].i] += 1; used += 1; k += 1; }
    return base;
  }

  /* ---------- 状态 ---------- */
  function seed(opt) {
    opt = opt || {};
    var s = {
      v: Date.now(),
      step: null,
      mode: opt.demo ? 'demo' : 'live',
      t0: Date.now(),
      /* 商家手动暂停接单的店：{ shopId: true }。
         和目录里的 open（本日营业时段）分开，暂停不影响购物车，恢复后原单可续。 */
      paused: {},
      area: opt.area || 'a7',
      scenario: opt.scenario || 'none',
      soldOut: {},
      stock: {},
      stockUsed: {},
      seq: 186,
      /* 草稿：只有 id + qty，价格实时取 */
      cart: { shopId: 'xiang', items: [] },
      note: DEMO_NOTE,
      /* 已付订单按订单号存放：每笔都带自己的商品与地址快照、支付流水、履约状态、退款流水。
         支付只追加，不覆盖；查看或操作哪一单由 activeNo 显式决定（见文件头不变式 1）。
         不提供「取最新一笔」的入口——那正是串单的来源。 */
      orders: [],
      activeNo: null,
      /* 线下发放记录：一张凭证一条，重复凭证不重复抵扣 */
      payouts: [],
      /* 最近一次支付，只给「支付结果页」用；每笔订单另有自己的 payNo，账单不以它为准 */
      pay: { state: 'none', no: null },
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

  /* ---------- 订单快照 ---------- */
  function nextNo(s) {
    s.seq = (s.seq || 186) + 1;
    return 'A7-' + md() + '-' + ('0000' + s.seq).slice(-4);
  }
  /* 用当前购物车的报价生成一份不可变订单。
     优惠与抽成在这里按行分摊一次，之后所有退款都按这份分摊算，不再重算。 */
  function makeOrder(s, ct, opt) {
    opt = opt || {};
    var area = areaOf(ct.areaId || s.area);
    var items = ct.items.map(function (i) {
      return { id: i.id, name: i.name, spec: i.spec, qty: i.qty, price: i.price, sum: i.sum };
    });
    var subtotal = sumBy(items, function (i) { return i.sum; });
    var packing = FEE.packing;
    var delivery = ct.delivery;
    var coupon = FEE.coupon;
    var paidTotal = subtotal + packing + delivery - coupon;
    var couponAlloc = alloc(items.map(function (i) { return i.sum; }), coupon);
    var commission = Math.round((subtotal + packing) * FEE.rate);
    var commAlloc = alloc(items.map(function (i) { return i.sum; }), commission);
    items.forEach(function (it, idx) {
      it.couponAlloc = couponAlloc[idx];
      it.commission = commAlloc[idx];
      /* net = 这一行在「实付」里实际占的钱（不含包装费与配送费） */
      it.net = it.sum - it.couponAlloc;
    });
    return {
      no: opt.no || nextNo(s),
      status: 'paid',
      shopId: ct.shop.id,
      shopName: ct.shop.name,
      shopSub: ct.shop.sub,
      areaId: area.id,
      areaName: area.name,
      point: area.point,
      addr: { building: area.name + ' 201', point: area.point, name: '周予安', phone: '138****6621' },
      note: opt.note || s.note,
      items: items,
      subtotal: subtotal,
      packing: packing,
      delivery: delivery,
      coupon: coupon,
      commission: commission,
      rate: FEE.rate,
      paidTotal: paidTotal,
      /* 这一笔自己的支付流水，按订单号可以单独核回来 */
      payNo: opt.payNo || null,
      refunds: [],
      seg1: { rider: null, claimedOff: null, pickedOff: null, stationOff: null },
      seg2: { rider: null, claimedOff: null, pickedOff: null, deliveredOff: null },
      createdOff: opt.createdOff != null ? opt.createdOff : 0,
      receivedOff: null,
      rejectReason: null,
      print: 'ok',
      paidAt: Date.now()
    };
  }

  /* ---------- 单步动作（演示脚本用） ---------- */
  function apply(s, i) {
    var o = current(s);
    if (!o) return s;
    if (i === 1) { o.status = 'accepted'; o.acceptedOff = 1; }
    if (i === 2) { o.status = 'ready'; o.cookedOff = 11; o.print = 'ok'; }
    if (i === 3) { o.status = 'seg1Claimed'; o.seg1.rider = 'A'; o.seg1.claimedOff = 12; }
    if (i === 4) { o.status = 'picked'; o.seg1.pickedOff = 19; }
    if (i === 5) { o.status = 'atStation'; o.seg1.stationOff = 24; o.seg1.stationAt = (s.t0 || 0) + 24 * 60000; }
    if (i === 6) { o.status = 'seg2Claimed'; o.seg2.rider = 'B'; o.seg2.claimedOff = 25; }
    if (i === 7) { o.status = 'seg2Picked'; o.seg2.pickedOff = 28; }
    if (i === 8) { o.status = 'delivered'; o.seg2.deliveredOff = 36; o.seg2.deliveredAt = (s.t0 || 0) + 36 * 60000; }
    if (i === 9) { o.receivedOff = 38; o.status = 'received'; }
    return s;
  }

  function build(step, opt) {
    opt = opt || {};
    var s = seed({ scenario: opt.scenario, demo: true, area: opt.area });
    s.cart = { shopId: 'xiang', items: DEMO_ITEMS.map(function (c) { return { id: c.id, qty: c.qty }; }) };
    var ct = cartTotals(s);
    var demoNo = 'A7-' + md() + '-0186';
    var demoPay = 'HF' + String(Date.now()).slice(-10);
    var o = makeOrder(s, ct, { no: demoNo, createdOff: -1, note: DEMO_NOTE, payNo: demoPay });
    s.orders = [o];
    s.activeNo = o.no;
    s.pay = { state: 'paid', no: demoPay };
    /* 演示入口也不留「已付订单和草稿购物车混在一起」的假象 */
    s.cart = { shopId: 'xiang', items: [] };
    s.step = 0;
    for (var i = 1; i <= step; i++) apply(s, i);
    s.step = step;
    if (opt.scenario === 'refund' && step >= 8) {
      pushRefund(s, o, { itemId: 'rice', qty: 1, reason: '少送' }, 'processing');
    }
    return s;
  }

  /* ---------- 订单金额（只读快照） ---------- */
  var ZERO_TOTALS = {
    items: [], subtotal: 0, packing: 0, delivery: 0, coupon: 0, total: 0, paid: 0,
    commission: 0, merchant: 0, platform: 0, deliveryRevenue: 0,
    refunded: 0, refundInFlight: 0, refundable: 0, balance: 0, refunds: []
  };
  function zeroTotals() {
    return Object.assign({}, ZERO_TOTALS, { items: [], refunds: [] });
  }
  /* 按订单号取单。找不到就返回 null，不回落、不取最近一笔。 */
  function orderBy(s, no) {
    if (!s || !no) return null;
    return (s.orders || []).filter(function (o) { return o.no === no; })[0] || null;
  }
  /* 当前订单 = 显式选中的那一笔（s.activeNo）。
     没有选中就没有订单——绝不按数组顺序兜底，否则商家/骑手/站长的操作会落到另一单上。 */
  function current(s, no) {
    if (no) return orderBy(s, no);
    return orderBy(s, s && s.activeNo);
  }
  function hasOrder(s, no) { return !!current(s, no); }
  /* 订单的账：全部来自快照 + 退款流水，不读实时菜单。
     merchant  → 商家应结
     platform  → 平台净收入（抽成 − 平台出资的优惠 − 已退部分应冲回的）
     deliveryRevenue → 配送收入（站长/骑手侧）
     三者相加必须等于 paidTotal − refunded，见 balance 与 refundAgg 的守恒式。 */
  function totals(s, no) {
    var o = current(s, no);
    if (!o) return zeroTotals();
    var its = o.items.map(function (i) {
      return {
        id: i.id, name: i.name, spec: i.spec, qty: i.qty, price: i.price, sum: i.sum,
        net: i.net, couponAlloc: i.couponAlloc, commission: i.commission
      };
    });
    var agg = refundAgg(o);
    var merchantBase = o.subtotal + o.packing - o.commission;
    var platformBase = o.commission - o.coupon;
    var merchant = merchantBase - agg.merchantClaw;
    var platform = platformBase - agg.platformClaw;
    var deliveryRevenue = o.delivery - agg.deliveryClaw;
    return {
      items: its,
      subtotal: o.subtotal,
      packing: o.packing,
      delivery: o.delivery,
      coupon: o.coupon,
      /* total 就是付款时的实付，后续任何改动都不参与计算 */
      total: o.paidTotal,
      paid: o.paidTotal,
      commission: o.commission,
      rate: o.rate,
      merchant: merchant,
      platform: platform,
      deliveryRevenue: deliveryRevenue,
      refunded: agg.refunded,
      refundInFlight: agg.inFlight,
      refundable: Math.max(0, o.paidTotal - agg.refunded - agg.inFlight),
      balance: merchant + platform + deliveryRevenue,
      refunds: (o.refunds || []).slice()
    };
  }
  function lineItems(s, no) {
    var o = current(s, no);
    return o ? totals(s, no).items : [];
  }
  /* 订单列表：按支付时间正序返回，供「按单号找单」的页面用。
     只给列表，不给「默认打开哪一笔」——那是 activeNo 的事。 */
  function ordersOf(s) { return (s.orders || []).slice(); }

  function refundAgg(o) {
    var out = { refunded: 0, inFlight: 0, merchantClaw: 0, platformClaw: 0, deliveryClaw: 0 };
    (o.refunds || []).forEach(function (r) {
      if (r.state === 'done') {
        out.refunded += r.amount;
        out.merchantClaw += r.merchantClaw;
        out.platformClaw += r.platformClaw;
        out.deliveryClaw += r.deliveryClaw;
      } else if (r.state === 'pending' || r.state === 'processing') {
        out.inFlight += r.amount;
      }
    });
    return out;
  }
  /* 某一行已经占住的件数与金额（pending + processing + done 都算，避免超退） */
  function lineReserved(o, itemId) {
    var qty = 0, amt = 0;
    (o.refunds || []).forEach(function (r) {
      if (r.itemId === itemId && r.state !== 'cancelled') { qty += r.qty; amt += r.amount; }
    });
    return { qty: qty, amt: amt };
  }

  /* ---------- 退款 ---------- */
  function nextRefundId(o) {
    return o.no.slice(-4) + '-R' + ((o.refunds || []).length + 1);
  }
  /* 部分退款的分摊：按「这一行在实付里的净额」按件切。
     用累计切分（cum(k) 相减）而不是 round(net*qty/总件数)，
     否则 3 件退 3 次会各差 1 分，合计对不上。 */
  function itemSplit(o, it, qty, reservedQty) {
    var cum = function (total, k) { return Math.round(total * k / it.qty); };
    var k0 = reservedQty, k1 = reservedQty + qty;
    var amount = cum(it.net, k1) - cum(it.net, k0);
    var comm = cum(it.commission, k1) - cum(it.commission, k0);
    var coupon = cum(it.couponAlloc, k1) - cum(it.couponAlloc, k0);
    var platformClaw = comm - coupon;
    return { amount: amount, merchantClaw: amount - platformClaw, platformClaw: platformClaw, deliveryClaw: 0 };
  }
  /* 在 state 上直接追加一笔退款（不写盘），供 build()/reject() 内部复用。
     order 必须显式传：退款落到哪一笔单上不能靠默认值。 */
  function pushRefund(s, o, req, state) {
    if (!o) return null;
    var it = o.items.filter(function (i) { return i.id === req.itemId; })[0];
    if (!it) return null;
    var reserved = lineReserved(o, req.itemId).qty;
    var split = itemSplit(o, it, req.qty, reserved);
    var r = {
      id: nextRefundId(o),
      kind: 'item',
      itemId: it.id,
      itemName: it.name,
      qty: req.qty,
      amount: split.amount,
      merchantClaw: split.merchantClaw,
      platformClaw: split.platformClaw,
      deliveryClaw: 0,
      state: state || 'pending',
      reason: req.reason || '少送 / 漏送',
      at: Date.now(),
      settledAt: null,
      channelRef: null
    };
    o.refunds.push(r);
    return r;
  }
  function findRefund(o, id) {
    return (o.refunds || []).filter(function (r) { return r.id === id; })[0] || null;
  }

  /* ---------- 购物车报价 ---------- */
  /* 购物车：按当前楼栋与店铺重算，和店铺页、首页共用同一口径。
     block 是「为什么现在不能提交」，null 才代表这笔单可以付：
       empty       购物车空
       unreachable 当前门店不送这个楼栋（feeAt 为 null，不是运费 0）
       paused      商家暂停接单
       closed      本日未到营业时间
       soldout     车里有已售罄的商品（不能加、不能带着付，但可以减/移除）
       stock       数量超过剩余库存
       gap         未达起送额
     不能提交时 total 一律为 null。不配送连 fee 也是 null——
     没有配送条件就没有报价；暂停/休息仍保留 quote，只是按钮不可用。 */
  function cartTotals(s) {
    var shop = shopOf(s.cart.shopId);
    var state = shopState(shop.id, s);
    var f = feeAt(shop.id, s.area);
    var its = s.cart.items.map(function (c) {
      var m = dishOf(c.id, s) || { name: c.id, spec: '', price: 0, stock: 0, soldOut: true };
      return { id: c.id, name: m.name, spec: m.spec, qty: c.qty, price: m.price, sum: m.price * c.qty, soldOut: !!m.soldOut, stock: m.stock };
    });
    var subtotal = sumBy(its, function (i) { return i.sum; });
    var count = sumBy(its, function (i) { return i.qty; });
    var gap = f ? Math.max(0, shop.min - subtotal) : null;
    /* quote：运费与优惠都算得出来时的金额；total：只有真能提交时才有。
       两者分开，是为了让「暂停接单」能显示金额但按钮不可用，
       而「不配送」连金额都不显示（没有运费就没有报价）。 */
    var quote = f ? subtotal + FEE.packing + f.fee - FEE.coupon : null;
    var out = its.filter(function (i) { return i.soldOut; });
    var short = its.filter(function (i) { return !i.soldOut && i.qty > i.stock; })
      .map(function (i) { return { id: i.id, name: i.name, qty: i.qty, stock: i.stock }; });
    var block = !its.length ? 'empty'
      : !f ? 'unreachable'
      : state === 'paused' ? 'paused'
      : state === 'closed' ? 'closed'
      : out.length ? 'soldout'
      : short.length ? 'stock'
      : gap > 0 ? 'gap'
      : null;

    /* 移除售罄行之后会变成多少钱、还差多少起送：结算页据此给出「移除后 ¥x，仍差 ¥y」 */
    var dropSub = subtotal - sumBy(out, function (i) { return i.sum; });
    var dropGap = f ? Math.max(0, shop.min - dropSub) : null;
    var dropQuote = f ? dropSub + FEE.packing + f.fee - FEE.coupon : null;

    return {
      items: its,
      shop: shop,
      state: state,
      areaId: s.area,
      areaName: areaOf(s.area).name,
      fee: f ? f.fee : null,
      eta: f ? f.eta : null,
      subtotal: subtotal,
      packing: FEE.packing,
      delivery: f ? f.fee : null,
      coupon: FEE.coupon,
      quote: quote,
      total: block ? null : quote,
      count: count,
      gap: gap,
      deliverable: !!f,
      block: block,
      canOrder: !block,
      soldOutItems: out,
      stockShort: short,
      dropSub: dropSub,
      dropGap: dropGap,
      dropQuote: dropQuote,
      dropCount: count - sumBy(out, function (i) { return i.qty; })
    };
  }

  /* 「为什么不能提交」的唯一文案出口：结算页、支付页、首页购物车条共用，
     避免同一个 block 在不同页面上写法不一致。 */
  function blockInfo(ct) {
    var sh = ct.shop ? ct.shop.name : '这家店';
    var area = ct.areaName || '当前楼栋';
    if (ct.block === 'unreachable') {
      return { title: '当前门店不配送到此楼栋', why: sh + ' 不送 ' + area + '。已选 ' + ct.count + ' 件餐品还在购物车，切到可送楼栋就能继续结算。', act: 'bldg', actLabel: '切换楼栋' };
    }
    if (ct.block === 'paused') {
      return { title: '商家暂停接单', why: sh + ' 现在不接单。已选 ' + ct.count + ' 件餐品保留，恢复营业后不用重新加购就能继续。', act: 'wait', actLabel: '稍后重试' };
    }
    if (ct.block === 'closed') {
      return { title: '门店休息中', why: sh + (ct.shop && ct.shop.opensAt ? ' ' + ct.shop.opensAt + ' 开门' : ' 今日休息') + '。餐品保留在购物车，营业后可以继续结算。', act: 'wait', actLabel: '稍后重试' };
    }
    if (ct.block === 'soldout') {
      var names = (ct.soldOutItems || []).map(function (i) { return i.name; }).join('、');
      return {
        title: names + ' 已售罄',
        why: '售罄的商品不能再增加，也不能带着它付款。移除后其他餐品保留' +
          (ct.dropGap > 0 ? '，金额会变成 ' + money(ct.dropQuote) + '，还差 ' + money(ct.dropGap) + ' 起送。' : '，金额会变成 ' + money(ct.dropQuote) + '。'),
        act: 'dropsold', actLabel: '移除售罄餐品'
      };
    }
    if (ct.block === 'stock') {
      var s0 = (ct.stockShort || [])[0] || { name: '餐品', qty: 0, stock: 0 };
      return { title: s0.name + ' 库存不足', why: '你选了 ' + s0.qty + ' 份，只剩 ' + s0.stock + ' 份。减少数量后可以继续。', act: 'shop', actLabel: '去调整数量' };
    }
    if (ct.block === 'gap') {
      return { title: '还差 ' + money(ct.gap) + ' 起送', why: '再加一点就能提交，金额按当前楼栋计算。', act: 'shop', actLabel: '去凑单' };
    }
    if (ct.block === 'quote') {
      return { title: '价格已变化', why: '你看单的时候实付是 ' + money(ct.seen) + '，现在是 ' + money(ct.quote) + '。确认新金额后再付。', act: 'cart', actLabel: '返回购物车' };
    }
    return { title: '购物车是空的', why: '回首页挑点吃的，结算页只对购物车里的餐品报价。', act: 'home', actLabel: '回首页' };
  }

  /* 提交前的完整校验：营业、配送范围、起送、库存、售罄、报价。
     返回 ok=false 时一定带 block 与可以直接展示的说明，任何一处不满足都不写订单。 */
  function validate(s, expectedTotal) {
    var ct = cartTotals(s);
    if (!ct.canOrder) return { ok: false, block: ct.block, ct: ct, info: blockInfo(ct) };
    if (expectedTotal != null && expectedTotal !== ct.total) {
      var c2 = Object.assign({}, ct, { block: 'quote', seen: expectedTotal, quote: ct.total, areaName: ct.areaName });
      return { ok: false, block: 'quote', ct: c2, info: blockInfo(c2) };
    }
    return { ok: true, block: null, ct: ct, info: null };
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

  function studentState(s, no) {
    var o = current(s, no);
    if (!o) return { label: '还没有订单', key: 'none' };
    var st = o.status;
    if (st === 'paid') return { label: '等待商家接单', key: 'wait' };
    if (st === 'accepted') return { label: '商家制作中', key: 'cook' };
    if (st === 'ready' || st === 'seg1Claimed') return { label: '已出餐，等待取餐', key: 'ready' };
    if (st === 'picked' || st === 'atStation' || st === 'seg2Claimed' || st === 'seg2Picked') return { label: '配送中', key: 'ship' };
    if (st === 'delivered') return { label: '已送达', key: 'done' };
    if (st === 'received') return { label: '已取餐', key: 'got' };
    if (st === 'rejected') return { label: '商家已拒单', key: 'reject' };
    return { label: '—', key: 'none' };
  }
  function studentTimeline(s, no) {
    var o = current(s, no);
    if (!o) return [];
    var out = [];
    out.push({ t: o.createdOff || -1, label: '订单已提交', done: true });
    out.push({ t: 0, label: '支付成功', done: true });
    if (o.acceptedOff != null) out.push({ t: o.acceptedOff, label: '商家已接单', done: true });
    if (o.cookedOff != null) out.push({ t: o.cookedOff, label: '已出餐', done: true });
    /* 「已取餐」留给学生自己取餐那一步；骑手从商家拿走只写「已出发」，
       否则学生以为饭已经到自己手里了 */
    if (o.seg1.pickedOff != null) out.push({ t: o.seg1.pickedOff, label: '骑手已出发，配送中', done: true });
    if (o.seg2.deliveredOff != null) out.push({ t: o.seg2.deliveredOff, label: '已送达', done: true });
    if (o.receivedOff != null) out.push({ t: o.receivedOff, label: '已取餐', done: true });
    return out;
  }
  /* 单笔订单的骑手任务。段次与「谁来做」无关：
     seg1 open  = 商家已出餐、还没人接
     seg1 todo  = 已被某骑手接走，正在取餐/送站
     seg2 open  = 已入站、还没人接（一段入站后最多只有这一条）
     seg2 todo  = 已被某骑手接走，正在送
     rider 字段永远记「实际做这一段的人」，不是排班表上的 A/B。 */
  function riderTask(s, no) {
    var o = current(s, no);
    if (!o) return null;
    var st = o.status;
    if (!o.seg1.rider) {
      if (st === 'ready') return { kind: 'seg1', state: 'open', rider: null, no: o.no };
      return null;
    }
    if (o.seg1.stationOff == null) {
      if (st === 'seg1Claimed' || st === 'picked') return { kind: 'seg1', state: 'todo', rider: o.seg1.rider, no: o.no };
      return null;
    }
    if (st === 'atStation' && !o.seg2.rider) {
      return { kind: 'seg2', state: s.scenario === 'seg2taken' ? 'taken' : 'open', rider: null, no: o.no };
    }
    if (o.seg2.rider) {
      if (st === 'seg2Claimed' || st === 'seg2Picked') return { kind: 'seg2', state: 'todo', rider: o.seg2.rider, no: o.no };
      if (st === 'delivered') return { kind: 'seg2', state: 'done', rider: o.seg2.rider, no: o.no };
    }
    return null;
  }
  /* 任务大厅：开放中的段谁都能抢；已接的只回到接单的那个骑手名下。
     riderId 只决定「我该看到什么」，不决定「这一段该由谁做」。 */
  function riderTasks(s, riderId) {
    return (s.orders || []).map(function (o) {
      var t = riderTask(s, o.no);
      if (!t) return null;
      if (t.state === 'open' || t.state === 'taken') {
        return { no: o.no, kind: t.kind, state: t.state, rider: null, order: o };
      }
      if (t.state === 'todo' && t.rider === riderId) {
        return { no: o.no, kind: t.kind, state: 'todo', rider: riderId, order: o };
      }
      return null;
    }).filter(Boolean);
  }

  /* ---------- 薪酬与线下发放 ---------- */
  /* 工资期间一律按试点校区（北京时间 UTC+8）算，不用运行机器的时区：
     同一份数据在别的时区打开，归属月份不能变。 */
  var TZ = 8 * 3600 * 1000;
  function periodOf(ms) {
    var d = new Date((ms == null ? Date.now() : ms) + TZ);
    return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2);
  }
  function periodNow() { return periodOf(Date.now()); }
  function clockLabel(ms) {
    if (ms == null) return '—';
    var d = new Date(ms + TZ), p = function (n) { return ('0' + n).slice(-2); };
    return p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
  }
  /* 一段的归属看「确认入站」那一刻，二段看「最终送达」那一刻；
     不看付款月份——跨月的单，两段本来就该落在两个月的工资里。 */
  function segTime(s, o, seg) {
    if (seg === 'seg1') {
      if (o.seg1.stationAt != null) return o.seg1.stationAt;
      return o.seg1.stationOff != null ? (s.t0 || 0) + o.seg1.stationOff * 60000 : null;
    }
    if (o.seg2.deliveredAt != null) return o.seg2.deliveredAt;
    return o.seg2.deliveredOff != null ? (s.t0 || 0) + o.seg2.deliveredOff * 60000 : null;
  }
  /* 某骑手在某个期间实际完成的段。来源是订单上的段次记录，不是排班表：
     一段入站完成算一段，二段送达完成算二段。重复确认不会多出一条。 */
  function segmentRows(s, riderId, period) {
    var out = [];
    (s.orders || []).forEach(function (o) {
      var t1 = segTime(s, o, 'seg1'), t2 = segTime(s, o, 'seg2');
      if (o.seg1.rider === riderId && t1 != null && (!period || periodOf(t1) === period)) {
        out.push({ no: o.no, seg: 'seg1', label: '一段 · 送到中转站', amount: PAY.seg1,
          at: t1, atLabel: clockLabel(t1), period: periodOf(t1), shopName: o.shopName, building: o.addr.building });
      }
      if (o.seg2.rider === riderId && t2 != null && (!period || periodOf(t2) === period)) {
        out.push({ no: o.no, seg: 'seg2', label: '二段 · 从中转站送达', amount: PAY.seg2,
          at: t2, atLabel: clockLabel(t2), period: periodOf(t2), shopName: o.shopName, building: o.addr.building });
      }
    });
    return out;
  }
  /* 工资期间下拉：当前月 + 数据里真实出现过的月份（跨月时会多出下/上个月） */
  function payPeriods(s) {
    var set = {};
    set[periodNow()] = 1;
    (s.orders || []).forEach(function (o) {
      ['seg1', 'seg2'].forEach(function (seg) {
        var t = segTime(s, o, seg);
        if (t != null) set[periodOf(t)] = 1;
      });
    });
    (s.payouts || []).forEach(function (p) { set[p.period] = 1; });
    return Object.keys(set).sort().reverse();
  }
  function payoutsOf(s, riderId, period) {
    return (s.payouts || []).filter(function (p) {
      return (!riderId || p.riderId === riderId) && (!period || p.period === period);
    });
  }
  /* 一个人的应付、已登记实付、待付余额，以及每一段的来源订单。
     兼职按段累加；全职按当月约定月薪，段数只记工作量、不计件。 */
  function payroll(s, riderId, period) {
    period = period || periodNow();
    var rider = RIDERS[riderId];
    if (!rider) return null;
    var rows = segmentRows(s, riderId, period);
    var piece = rows.reduce(function (a, r) { return a + r.amount; }, 0);
    var wl = {
      seg1: rows.filter(function (r) { return r.seg === 'seg1'; }).length,
      seg2: rows.filter(function (r) { return r.seg === 'seg2'; }).length
    };
    wl.total = wl.seg1 + wl.seg2;
    var due = rider.type === 'full' ? PAY.base : piece;
    var paid = payoutsOf(s, riderId, period).reduce(function (a, p) { return a + p.amount; }, 0);
    return {
      riderId: riderId, name: rider.name, tag: rider.tag, type: rider.type, period: period,
      rows: rows, workload: wl, piece: piece,
      due: due,
      dueNote: rider.type === 'full'
        ? '当月约定月薪，不随段数变化；段数只计工作量'
        : '按段计件：一段 ' + money(PAY.seg1) + ' · 二段 ' + money(PAY.seg2),
      paid: paid,
      remain: Math.max(0, due - paid),
      payouts: payoutsOf(s, riderId, period),
      /* 同一骑手同一月份只有一笔应发月薪；实付可以有多笔挂在它下面 */
      salaryDueCount: rider.type === 'full' ? 1 : 0
    };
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
    if (!r || typeof r !== 'object') return null;
    /* 旧版（无快照的订单）不猜、不修补：快照是这一轮的核心，
       拼出来的快照一定是假的，不如从干净状态开始 */
    if (r.order && r.order.status !== 'none' && !r.order.items) return null;
    /* 上一版把已付订单放在 r.order 上（单订单）。这里升成订单集合，不丢单：
       旧数据只有一笔，就变成集合里的一笔，并把它设为当前单。 */
    if (!Array.isArray(r.orders)) {
      r.orders = (r.order && r.order.items) ? [r.order] : [];
      if (r.orders.length && !r.activeNo) r.activeNo = r.orders[r.orders.length - 1].no;
    }
    delete r.order;
    r.orders.forEach(function (o) { if (!o.payNo && r.pay && r.pay.no) o.payNo = r.pay.no; });
    if (!r.orders.some(function (o) { return o.no === r.activeNo; })) r.activeNo = null;
    if (!r.cart) r.cart = { shopId: 'xiang', items: [] };
    if (!r.soldOut) r.soldOut = {};
    if (!r.paused) r.paused = {};
    if (!Array.isArray(r.payouts)) r.payouts = [];
    if (!r.stock) r.stock = {};
    if (!r.stockUsed) r.stockUsed = {};
    if (!r.area) r.area = 'a7';
    if (r.note == null) r.note = DEMO_NOTE;
    rebuildMenu(r);
    return r;
  }
  function get() {
    if (!cur) {
      var q = null;
      try { q = new URLSearchParams(location.search); } catch (e) {}
      if (q && (q.has('step') || q.get('demo') === '1')) {
        var step = parseInt(q.get('step'), 10);
        cur = build(isNaN(step) ? 0 : step, { scenario: q.get('scenario') || 'none', area: q.get('area') });
        if (q.get('area')) cur.area = q.get('area');
        write(cur);
        return cur;
      }
      if (q && q.has('fresh')) {
        cur = seed({ area: q.get('area') });
        write(cur);
        return cur;
      }
      var r = read();
      cur = (r && migrate(r)) || seed({});
      if (!r) write(cur);
    }
    return cur;
  }
  /* reset 回到「第一次点餐」：空购物车、无订单。演示订单走 goto()/demo 入口载入。 */
  function reset(opt) { write(seed(opt || {})); }
  function goto(step) {
    var s = get();
    var n = build(Math.max(0, Math.min(9, step)), { scenario: s.scenario, area: s.area });
    n.area = s.area;
    write(n);
  }
  function next() { goto((get().step == null ? 0 : get().step) + 1); }
  function prev() { goto((get().step == null ? 0 : get().step) - 1); }
  function patch(fn) { var s = get(); fn(s); write(s); return s; }
  /* 按订单号改一笔单。找不到就什么都不做并返回 false——
     绝不退化成「改当前选中的那笔」，那是串单的起点。 */
  function patchOrder(no, fn) {
    var s = get();
    var o = current(s, no);
    if (!o) return false;
    fn(o, s);
    write(s);
    return true;
  }
  /* 显式选单：把 activeNo 指到某一笔上。只认存在的订单号，不做「最近一笔」兜底。
     页面从路由拿到 ?no= 后调用；这里不广播重渲染，避免 render 里再触发 render。 */
  function focus(no) {
    var s = get();
    if (!no || !orderBy(s, no)) return false;
    if (s.activeNo === no) return true;
    s.activeNo = no;
    try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {}
    return true;
  }

  var lastV = 0;
  setInterval(function () {
    var r = read();
    if (!r) return;
    if (r.v !== lastV && r.v !== (cur && cur.v)) {
      lastV = r.v;
      var m = migrate(r);
      if (!m) return;
      cur = m;
      subs.forEach(function (f) { f(cur); });
    } else { lastV = r.v; }
  }, 500);

  global.Store = {
    KEY: KEY, RIDERS: RIDERS, FEE: FEE, PAY: PAY, SHOPS: SHOPS, AREAS: AREAS, CATS: CATS,
    get: get, reset: reset, goto: goto, next: next, prev: prev, patch: patch,
    build: build, totals: totals, lineItems: lineItems, cartTotals: cartTotals,
    shopsAt: shopsAt, feeAt: feeAt, shopOf: shopOf, areaOf: areaOf, dishOf: dishOf,
    shopState: shopState, isOpen: isOpen, stockOf: stockOf, hasOrder: hasOrder,
    orderBy: orderBy, current: current, ordersOf: ordersOf, focus: focus,
    payroll: payroll, payoutsOf: payoutsOf, segmentRows: segmentRows,
    periodOf: periodOf, periodNow: periodNow, payPeriods: payPeriods, clockLabel: clockLabel,
    money: money, blockInfo: blockInfo, validate: validate,
    studentState: studentState, studentTimeline: studentTimeline, riderTask: riderTask,
    riderTasks: riderTasks,
    on: function (f) { subs.push(f); },
    setArea: function (id) { patch(function (s) { s.area = id; }); },
    setNote: function (v) { patch(function (s) { s.note = v; }); },
    setScenario: function (sc) {
      var s = get();
      write(build(s.step == null ? 0 : s.step, { scenario: sc, area: s.area }));
    },
    accept: function (no) { return patchOrder(no, function (o) { o.status = 'accepted'; o.acceptedOff = 1; }); },
    /* 商家拒单且未履约 → 全额退款（商品 + 包装 + 配送，优惠由平台冲销）。
       金额直接取那一单当前的三个余额，冲完必然归零，不会留下商家负应结。
       传两个参数是 reject(订单号, 原因)；传一个参数是 reject(原因)，作用于当前选中的单。 */
    reject: function (a, b) {
      var no = b !== undefined ? a : null;
      var reason = b !== undefined ? b : a;
      var s = get();
      var o = current(s, no);
      if (!o) return { ok: false, block: 'no-order' };
      if (['paid', 'accepted', 'ready'].indexOf(o.status) < 0) return { ok: false, block: 'not-rejectable' };
      if ((o.refunds || []).some(function (r) { return r.state !== 'cancelled'; })) {
        return { ok: false, block: 'refund-exists' };
      }
      var t0 = totals(s, o.no);
      var r = {
        id: nextRefundId(o), kind: 'full', itemId: null, itemName: null, qty: 0,
        amount: t0.total, merchantClaw: t0.merchant, platformClaw: t0.platform, deliveryClaw: t0.deliveryRevenue,
        state: 'processing', reason: reason || '商家拒单', at: Date.now(), settledAt: null, channelRef: null
      };
      o.status = 'rejected';
      o.rejectReason = reason || '商家拒单';
      o.refunds.push(r);
      write(s);
      return { ok: true, no: o.no, id: r.id, amount: r.amount };
    },
    /* 部分退款：按这一行的实付分摊额切，同商品累计不超过购买件数。
       req.no 指定哪一单；不传就是当前选中的那一单。 */
    requestRefund: function (req) {
      req = req || {};
      var s = get();
      var o = current(s, req.no || req.orderNo || null);
      if (!o) return { ok: false, block: 'no-order' };
      var it = o.items.filter(function (i) { return i.id === req.itemId; })[0];
      if (!it) return { ok: false, block: 'no-item' };
      var qty = Math.max(1, parseInt(req.qty, 10) || 1);
      var reserved = lineReserved(o, it.id);
      var remain = it.qty - reserved.qty;
      if (remain <= 0) return { ok: false, block: 'qty-exhausted', remain: 0 };
      if (qty > remain) return { ok: false, block: 'qty', remain: remain };
      /* 幂等：同一商品 + 同一件数，已经有未结清的申请就直接返回那一笔 */
      var dup = (o.refunds || []).filter(function (r) {
        return r.itemId === it.id && r.qty === qty && (r.state === 'pending' || r.state === 'processing');
      })[0];
      if (dup) return { ok: true, dup: true, no: o.no, id: dup.id, amount: dup.amount, state: dup.state };

      var r = pushRefund(s, o, { itemId: it.id, qty: qty, reason: req.reason }, 'pending');
      write(s);
      return { ok: true, dup: false, no: o.no, id: r.id, amount: r.amount, state: r.state };
    },
    approveRefund: function (a, b) {
      var s = get();
      var o = current(s, b !== undefined ? a : null);
      var r = o ? findRefund(o, b !== undefined ? b : a) : null;
      if (!r) return { ok: false, block: 'not-found' };
      if (r.state === 'done') return { ok: true, dup: true, state: 'done' };
      if (r.state === 'processing') return { ok: true, dup: true, state: 'processing' };
      if (r.state !== 'pending') return { ok: false, block: 'state', state: r.state };
      r.state = 'processing';
      write(s);
      return { ok: true, no: o.no, state: 'processing' };
    },
    /* 渠道到账。重复通知只生效一次：已经 done 的直接返回 dup，不重复加钱。
       订单号以 A7- 开头、退款号以订单尾号开头，两者不会撞，所以两种签名可以共存：
       settleRefund(退款号, 渠道号) / settleRefund(订单号, 退款号)。 */
    settleRefund: function (a, b) {
      var s = get();
      var byNo = typeof a === 'string' && /^A7-/.test(a);
      var o = current(s, byNo ? a : null);
      var id = byNo ? b : a;
      var r = o ? findRefund(o, id) : null;
      if (!r) return { ok: false, block: 'not-found' };
      if (r.state === 'done') return { ok: true, dup: true, state: 'done', amount: r.amount };
      if (r.state === 'cancelled') return { ok: false, block: 'cancelled' };
      r.state = 'done';
      r.settledAt = Date.now();
      r.channelRef = (!byNo && b) || ('HF' + String(Date.now()).slice(-10));
      write(s);
      return { ok: true, no: o.no, dup: false, state: 'done', amount: r.amount };
    },
    cancelRefund: function (a, b) {
      var s = get();
      var o = current(s, b !== undefined ? a : null);
      var r = o ? findRefund(o, b !== undefined ? b : a) : null;
      if (!r) return { ok: false, block: 'not-found' };
      if (r.state === 'done') return { ok: false, block: 'settled' };
      if (r.state === 'cancelled') return { ok: true, dup: true };
      r.state = 'cancelled';
      write(s);
      return { ok: true, no: o.no };
    },
    /* 兼容旧调用：不传 id 时操作当前这一单最近一笔未结清的申请 */
    refund: function (itemId, qty, reason) { return Store.requestRefund({ itemId: itemId, qty: qty, reason: reason }); },
    refundApprove: function (id) {
      var s = get();
      var o = current(s);
      if (!o) return { ok: false, block: 'not-found' };
      var r = id ? findRefund(o, id) : (o.refunds || []).filter(function (x) { return x.state === 'pending'; }).pop();
      return r ? Store.approveRefund(o.no, r.id) : { ok: false, block: 'not-found' };
    },
    refundDone: function (id) {
      var s = get();
      var o = current(s);
      if (!o) return { ok: false, block: 'not-found' };
      var r = id ? findRefund(o, id) : (o.refunds || []).filter(function (x) { return x.state === 'processing'; }).pop();
      return r ? Store.settleRefund(o.no, r.id) : { ok: false, block: 'not-found' };
    },
    refundCancel: function (id) {
      var s = get();
      var o = current(s);
      if (!o) return { ok: false, block: 'not-found' };
      var r = id ? findRefund(o, id) : (o.refunds || []).filter(function (x) { return x.state === 'pending'; }).pop();
      return r ? Store.cancelRefund(o.no, r.id) : { ok: false, block: 'not-found' };
    },
    cook: function (no) { return patchOrder(no, function (o) { o.status = 'ready'; o.cookedOff = 11; }); },
    print: function (ok, no) { return patchOrder(no, function (o) { o.print = ok ? 'ok' : 'fail'; }); },
    /* ---------- 骑手动作：段次不绑人，谁接就记谁 ---------- */
    /* 抢一段：商家已出餐（ready）且还没人接。并发抢单只有第一个写入成功。 */
    claimSeg1: function (no, rider) {
      var s = get(), o = current(s, no);
      if (!o) return { ok: false, block: 'no-order' };
      if (o.seg1.rider) return { ok: false, block: 'taken', by: o.seg1.rider };
      if (o.status !== 'ready') return { ok: false, block: 'not-open', status: o.status };
      o.seg1.rider = rider || 'A';
      o.seg1.claimedOff = 12;
      o.status = 'seg1Claimed';
      write(s);
      return { ok: true, no: o.no, seg: 'seg1', rider: o.seg1.rider };
    },
    /* 抢二段：一段已入站（atStation）且还没人接。一段入站后最多只有这一条。 */
    claimSeg2: function (no, rider) {
      var s = get(), o = current(s, no);
      if (!o) return { ok: false, block: 'no-order' };
      if (o.seg2.rider) return { ok: false, block: 'taken', by: o.seg2.rider };
      if (o.status !== 'atStation') return { ok: false, block: 'not-open', status: o.status };
      o.seg2.rider = rider || 'B';
      o.seg2.claimedOff = 25;
      o.status = 'seg2Claimed';
      write(s);
      return { ok: true, no: o.no, seg: 'seg2', rider: o.seg2.rider };
    },
    /* 以下确认类动作都要求「你是这一段记录在案的骑手」：
       切换查看另一单、或换一个身份点确认，都不会改到别人的段。 */
    pickup: function (no, rider) {
      var s = get(), o = current(s, no);
      if (!o) return { ok: false, block: 'no-order' };
      if (rider && o.seg1.rider !== rider) return { ok: false, block: 'not-yours', by: o.seg1.rider };
      if (o.seg1.pickedOff != null) return { ok: true, dup: true };
      if (o.status !== 'seg1Claimed') return { ok: false, block: 'not-ready', status: o.status };
      o.status = 'picked'; o.seg1.pickedOff = 19;
      write(s);
      return { ok: true, dup: false };
    },
    /* 入站：重复确认只认一次，二段任务始终只有一条（由状态派生，不靠计数） */
    station: function (no, rider) {
      var s = get(), o = current(s, no);
      if (!o) return { ok: false, block: 'no-order' };
      if (rider && o.seg1.rider !== rider) return { ok: false, block: 'not-yours', by: o.seg1.rider };
      if (o.seg1.stationOff != null) return { ok: true, dup: true };
      if (o.status !== 'picked') return { ok: false, block: 'not-ready', status: o.status };
      o.status = 'atStation'; o.seg1.stationOff = 24;
      o.seg1.stationAt = (s.t0 || Date.now()) + 24 * 60000;
      write(s);
      return { ok: true, dup: false };
    },
    leave: function (no, rider) {
      var s = get(), o = current(s, no);
      if (!o) return { ok: false, block: 'no-order' };
      if (rider && o.seg2.rider !== rider) return { ok: false, block: 'not-yours', by: o.seg2.rider };
      if (o.seg2.pickedOff != null) return { ok: true, dup: true };
      if (o.status !== 'seg2Claimed') return { ok: false, block: 'not-ready', status: o.status };
      o.status = 'seg2Picked'; o.seg2.pickedOff = 28;
      write(s);
      return { ok: true, dup: false };
    },
    /* 送达：重复确认不重复计工作量（工作量由 deliveredOff 派生，不是计数器） */
    deliver: function (no, rider) {
      var s = get(), o = current(s, no);
      if (!o) return { ok: false, block: 'no-order' };
      if (rider && o.seg2.rider !== rider) return { ok: false, block: 'not-yours', by: o.seg2.rider };
      if (o.seg2.deliveredOff != null) return { ok: true, dup: true };
      if (o.status !== 'seg2Picked') return { ok: false, block: 'not-ready', status: o.status };
      o.status = 'delivered'; o.seg2.deliveredOff = 36;
      o.seg2.deliveredAt = (s.t0 || Date.now()) + 36 * 60000;
      write(s);
      return { ok: true, dup: false };
    },
    receive: function (no) {
      var s = get(), o = current(s, no);
      if (!o) return { ok: false, block: 'no-order' };
      if (o.receivedOff != null) return { ok: true, dup: true };
      o.status = 'received'; o.receivedOff = 38;
      write(s);
      return { ok: true, dup: false };
    },
    /* ---------- 线下发放：按人 + 工资期间登记 ---------- */
    registerPayout: function (req) {
      req = req || {};
      var s = get();
      var rider = RIDERS[req.riderId];
      if (!rider) return { ok: false, block: 'no-rider' };
      var period = req.period || periodNow();
      var amount = Math.round(Number(req.amount) * 100);
      if (!(amount > 0)) return { ok: false, block: 'amount' };
      var voucher = String(req.voucher || '').trim();
      if (!voucher) return { ok: false, block: 'voucher' };
      /* 同一张凭证只能抵扣一次：重复提交直接返回原记录，余额不动 */
      var dup = (s.payouts || []).filter(function (p) { return p.voucher === voucher; })[0];
      if (dup) return { ok: true, dup: true, id: dup.id, amount: dup.amount, riderId: dup.riderId, period: dup.period };
      var pl = payroll(s, req.riderId, period);
      if (pl.remain <= 0) return { ok: false, block: 'settled', remain: 0 };
      /* 超过待付不写账：返回原因与剩余额度，原有记录一条不动 */
      if (amount > pl.remain) return { ok: false, block: 'over', remain: pl.remain };
      var rec = {
        id: 'PY' + period.replace('-', '') + '-' + ((s.payouts || []).length + 1),
        riderId: req.riderId, period: period,
        /* 全职：应发月薪只有一笔，实付可以多笔挂在它下面，所以类型是 salary 而不是 base */
        kind: rider.type === 'full' ? 'salary' : 'piece',
        amount: amount,
        paidAt: String(req.paidAt || new Date().toISOString().slice(0, 10)),
        handler: String(req.handler || '').trim() || '陈立',
        voucher: voucher,
        at: Date.now()
      };
      s.payouts = s.payouts || [];
      s.payouts.push(rec);
      write(s);
      return { ok: true, dup: false, id: rec.id, amount: amount, remain: pl.remain - amount };
    },
    cancelPayout: function (id) {
      var s = get();
      var p = (s.payouts || []).filter(function (x) { return x.id === id; })[0];
      if (!p) return { ok: false, block: 'not-found' };
      s.payouts = s.payouts.filter(function (x) { return x.id !== id; });
      write(s);
      return { ok: true };
    },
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
    /* 改价：只影响之后的新单，已付订单读的是快照 */
    setPrice: function (id, cents) {
      if (!DISH[id] || !(cents >= 0)) return false;
      DISH[id].price = Math.round(cents);
      SHOPS.forEach(function (sh) {
        sh.dishes.forEach(function (d) { if (d.id === id) d.price = Math.round(cents); });
      });
      patch(function (s) { rebuildMenu(s); });
      return true;
    },
    /* 改库存：写的是「余量初值」，已售部分不重复扣 */
    setStock: function (id, n) {
      if (!DISH[id]) return false;
      patch(function (s) {
        s.stock[id] = Math.max(0, parseInt(n, 10) || 0);
        s.stockUsed[id] = 0;
        rebuildMenu(s);
      });
      return true;
    },
    /* 购物车：只装一家店，换店先清空。
       暂停接单 / 休息中的店不接受加购——页面上没有按钮，这里再拦一次。
       售罄与超库存只拦「增加」；减少与移除永远放行，否则学生会被卡在车里出不去。 */
    cart: function (shopId, id, delta) {
      var s0 = get();
      if (delta > 0 && shopState(shopId, s0) !== 'open') return false;
      var switched = false;
      var ok = true;
      patch(function (s) {
        if (s.cart.shopId !== shopId) {
          if (s.cart.items.length) switched = true;
          s.cart = { shopId: shopId, items: [] };
        }
        var it = s.cart.items.filter(function (c) { return c.id === id; })[0];
        var d = dishOf(id, s);
        if (!d) { ok = false; return; }
        if (delta > 0) {
          var have = it ? it.qty : 0;
          if (d.soldOut || have + delta > d.stock) { ok = false; return; }
        }
        if (!it) {
          if (delta > 0) s.cart.items.push({ id: id, qty: delta });
          return;
        }
        it.qty += delta;
        if (it.qty <= 0) s.cart.items = s.cart.items.filter(function (c) { return c.id !== id; });
      });
      return ok ? (switched ? true : false) : false;
    },
    /* 一键移除所有售罄行：结算页「移除售罄餐品」用它，其他餐品一件不动 */
    dropSoldOut: function () {
      var removed = [];
      patch(function (s) {
        s.cart.items = s.cart.items.filter(function (c) {
          var d = dishOf(c.id, s);
          if (d && d.soldOut) { removed.push(c.id); return false; }
          return true;
        });
      });
      return removed;
    },
    clearCart: function (shopId) {
      patch(function (s) { s.cart = { shopId: shopId, items: [] }; });
    },
    /* 模拟支付：唯一的提交口。不可结算时直接拒绝，不写任何订单。
       页面上的按钮只是入口，真正的判据在 validate()，从任何路由进来都拦得住。
       expectedTotal 是学生在支付页上看到的金额，与当前报价不一致就拒绝——
       改价后不能悄悄按新金额扣款。 */
    pay: function (expectedTotal) {
      var s = get();
      var v = validate(s, expectedTotal);
      if (!v.ok) {
        return { ok: false, block: v.block, reason: v.info ? v.info.why : '', quote: v.ct ? v.ct.quote : null };
      }
      var ct = v.ct;
      /* 每一笔付款都追加成独立订单，绝不覆盖上一笔：
         两笔同时未完成时，各自有自己的商品快照、支付流水、履约状态和退款流水。 */
      var payNo = 'HF' + String(Date.now()).slice(-10) + String(s.orders.length + 1);
      var o = makeOrder(s, ct, { payNo: payNo });
      s.orders.push(o);
      s.activeNo = o.no;
      s.pay = { state: 'paid', no: payNo };
      /* 草稿在这里清空：已付的进了订单，购物车从零开始 */
      s.cart = { shopId: ct.shop.id, items: [] };
      s.step = 0;
      s.stockUsed = s.stockUsed || {};
      o.items.forEach(function (it) {
        s.stockUsed[it.id] = (s.stockUsed[it.id] || 0) + it.qty;
      });
      write(s);
      return { ok: true, no: o.no, paid: o.paidTotal, payNo: payNo, count: s.orders.length };
    }
  };
})(window);
