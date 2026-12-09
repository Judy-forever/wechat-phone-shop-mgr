// 云函数 dashboard：经营看板汇总
// v1.6 三角色视图：
//   owner(店长)   → 全局销售 + 毛利 + 库存预警 + 货损 + 进货参谋
//   manager(值班管理) → 全局销售 + 库存预警（毛利/货损/进货参谋为店长专属）
//   staff(店员)   → 仅自己的开单量与销售额（今日/本月）
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
// v3.19.30 首页「建议进货」与进货参谋详情页统一口径：直接复用 advisorSmart 的建议列表
const smartMod = require('./advisor-smart.js');

// 时间格式化（按东八区显示 MM-DD HH:mm）
function fmtTime(d) {
  if (!d) return '';
  const t = new Date(new Date(d).getTime() + 8 * 3600 * 1000);
  const p = n => (n < 10 ? '0' + n : '' + n);
  return (t.getMonth() + 1) + '-' + p(t.getDate()) + ' ' + p(t.getHours()) + ':' + p(t.getMinutes());
}

// v2.8 显示名：名称(版本) 规格
function dn(g) {
  const head = g.version ? `${g.name}(${g.version})` : g.name;
  return [head, g.spec].filter(Boolean).join(' ') || '未命名商品';
}

// v3.10 首页库存状态卡数据（店长/值班管理默认可见；店员被授权 stockstat 后可见）
async function computeStockStat() {
  const days30 = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const saleRes = await db.collection('sales').where({ createTime: _.gte(days30) }).limit(1000).get();
  const sold30 = {};
  saleRes.data.forEach(o => (o.items || []).forEach(it => {
    if (it.goodsId) sold30[it.goodsId] = (sold30[it.goodsId] || 0) + (it.qty || 0);
  }));
  const goodsRes = await db.collection('goods').limit(1000).get();
  const serialRes = await db.collection('serials').where({ status: _.in(['在库', '回收']) }).limit(1000).get();
  const serialCount = {};
  serialRes.data.forEach(sc => { serialCount[sc.goodsId] = (serialCount[sc.goodsId] || 0) + 1; });
  let totalQty = 0, valueFen = 0, outCount = 0, staleCount = 0;
  const watch = [];
  goodsRes.data.forEach(g => {
    const qty = g.isSerial ? (serialCount[g._id] || 0) : (g.stock || 0);
    totalQty += qty;
    valueFen += qty * (g.salePrice || 0);   // 货值按售价口径
    if (qty === 0) {
      outCount++;
      watch.push({ type: 'out', goodsId: g._id, name: dn(g), qty: 0 });
    } else if (!g.isSerial && g.safeStock > 0 && qty < g.safeStock) {
      watch.push({ type: 'low', goodsId: g._id, name: dn(g), qty, safe: g.safeStock });
    } else if (!(sold30[g._id] > 0)) {
      // v3.19.22 新品保护期：建档 ≤30 天零销量不计滞销（与进货参谋口径一致）
      const ct = g.createTime ? new Date(g.createTime).getTime() : null;
      const isNew = ct ? (Date.now() - ct) < 30 * 86400000 : false;
      if (!isNew) {
        staleCount++;
        watch.push({ type: 'stale', goodsId: g._id, name: dn(g), qty });
      }
    }
  });
  const wOrder = { out: 0, low: 1, stale: 2 };
  watch.sort((a, b) => (wOrder[a.type] - wOrder[b.type]) || (a.qty - b.qty));
  return { totalQty, valueFen, outCount, staleCount, watch: watch.slice(0, 3) };
}

async function getViewer() {
  const { OPENID } = cloud.getWXContext();
  const u = await db.collection('users').where({ openid: OPENID }).get();
  const user = u.data[0] || {};
  return { OPENID, role: user.role || 'staff', perms: user.permissions || [] };
}

// v2.8 进货参谋专页数据：建议进货 / 毛利排行 / 周转·滞销（店长+值班管理）
// 毛利基于销售流水逐条 (price-costPrice)*qty（串码按台真实成本，非串码按商品建档成本）
async function advisorPage(viewer) {
  if (viewer.role === 'staff') return { code: 403, msg: '仅店长/值班管理可查看进货参谋' };
  const days30 = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const saleRes = await db.collection('sales').where({ createTime: _.gte(days30) }).limit(1000).get();
  const goodsRes = await db.collection('goods').limit(1000).get();
  const sold30 = {}, profitMap = {}, revMap = {};
  saleRes.data.forEach(o => (o.items || []).forEach(it => {
    if (!it.goodsId) return;
    sold30[it.goodsId] = (sold30[it.goodsId] || 0) + (it.qty || 0);
    profitMap[it.goodsId] = (profitMap[it.goodsId] || 0) + ((it.price || 0) - (it.costPrice || 0)) * (it.qty || 0);
    revMap[it.goodsId] = (revMap[it.goodsId] || 0) + (it.price || 0) * (it.qty || 0);
  }));
  const restock = [], fast = [];
  goodsRes.data.forEach(g => {
    if (g.isSerial) return;                 // 串码台数按串码档案实时算，这里只做非串码（口径与原参谋一致）
    const qty30 = sold30[g._id] || 0;
    const stock = g.stock || 0;
    if (qty30 <= 0) return;
    const days = stock / (qty30 / 30);
    const item = { goodsId: g._id, name: dn(g), category: g.category || '未分类', stock, sold30: qty30, daysLeft: Math.round(days * 10) / 10 };
    if (days < 7) {
      item.suggest = Math.max(Math.ceil((qty30 / 30) * 14) - stock, 1);
      restock.push(item);
    }
    fast.push(item);
  });
  // 毛利排行 TOP10（含串码商品，按真实流水）
  const profitRank = goodsRes.data
    .filter(g => profitMap[g._id] > 0)
    .map(g => ({ goodsId: g._id, name: dn(g), category: g.category || '未分类', sold30: sold30[g._id] || 0, profit: Math.round(profitMap[g._id]) }))
    .sort((a, b) => b.profit - a.profit).slice(0, 10);
  // 滞销 TOP10：有库存且近 30 天零销量。
  // v3.19.22 新品保护期：建档 ≤30 天的商品零销量属正常观察期，标「新品观察」而非「滞销」，
  // 避免刚建档就红色滞销误导使用者（数码新品本身就有动销周期，且压货损失以降价滞后体现）。
  const DAY_MS = 86400000;
  const stale = goodsRes.data
    .filter(g => !g.isSerial && (g.stock || 0) > 0 && !(sold30[g._id] > 0))
    .map(g => {
      const ct = g.createTime ? new Date(g.createTime).getTime() : null;
      const ageDays = ct ? Math.max(0, Math.floor((Date.now() - ct) / DAY_MS)) : null;
      const isNew = ageDays !== null && ageDays < 30;
      return { goodsId: g._id, name: dn(g), category: g.category || '未分类', stock: g.stock || 0, ageDays: ageDays === null ? -1 : ageDays, isNew };
    })
    .sort((a, b) => (a.isNew - b.isNew) || (b.stock - a.stock))  // 真滞销排前，新品观察殿后，同组按占库存降序
    .slice(0, 10);
  restock.sort((a, b) => a.daysLeft - b.daysLeft);
  fast.sort((a, b) => a.daysLeft - b.daysLeft);
  return { code: 0, data: { restock: restock.slice(0, 20), profitRank, fast: fast.slice(0, 10), stale } };
}

// v3.3 补填/追加盈亏原因：忙时先操作、闲时补原因；每次修改追加 reasonLog 不覆盖历史
async function updateReason(viewer, event) {
  const canCheck = viewer.role === 'owner' || viewer.role === 'manager' ||
    (viewer.perms || []).includes('stockcheck');
  if (!canCheck) return { code: 403, msg: '无盘点权限，不能补填原因' };
  const reason = String(event.reason || '').trim().slice(0, 200);
  if (!reason) return { code: 1, msg: '原因不能为空' };
  const res = await db.collection('stockchecks').where({ orderNo: event.orderNo }).get();
  if (!res.data.length) return { code: 1, msg: '记录不存在' };
  const doc = res.data[0];
  const log = doc.reasonLog || [];
  log.push({ reason, opOpenid: viewer.OPENID, time: new Date() });
  await db.collection('stockchecks').doc(doc._id).update({ data: {
    reason, reasonLog: log, reasonEdited: true   // reasonEdited 标记：详情页显示带圈问号
  }});
  return { code: 0, data: { ok: true } };
}

// v2.9 货损盘点月度详情：任意月份的盘点/手动调整记录 + 盘亏环比（上月）与同比（去年同月）
// manual_adjust 记录不计入盘亏金额，单独以「手动调整」标注展示明细（delta/after）
async function lossDetail(viewer, monthStr) {
  if (viewer.role !== 'owner') return { code: 403, msg: '仅店长可查看货损详情' };
  // monthStr 形如 2026-11；不传取当月
  const now = new Date();
  let y = now.getFullYear(), m = now.getMonth();
  if (monthStr && /^\d{4}-\d{2}$/.test(monthStr)) {
    y = parseInt(monthStr.slice(0, 4), 10);
    m = parseInt(monthStr.slice(5, 7), 10) - 1;
  }
  const start = new Date(y, m, 1);
  const end = new Date(y, m + 1, 1);

  const fetchChecks = async (st, en) => {
    const r = await db.collection('stockchecks')
      .where({ createTime: _.and([_.gte(st), _.lt(en)]) })
      .orderBy('createTime', 'desc').limit(100).get();
    return r.data;
  };

  const [cur, prev, lastYear] = await Promise.all([
    fetchChecks(start, end),
    fetchChecks(new Date(y, m - 1, 1), start),
    fetchChecks(new Date(y - 1, m, 1), new Date(y - 1, m + 1, 1))
  ]);

  // v3.0：兼容旧记录补 goods（manual 调整金额按成本价折算，需要先建 gmap）
  const needIds = [];
  cur.forEach(c => (c.diffs || c.items || []).forEach(d => {
    if (d.goodsId && (d.unitCost == null || d.category == null)) needIds.push(d.goodsId);
  }));
  const gmap = {};
  if (needIds.length) {
    const gRes = await db.collection('goods').where({ _id: _.in(needIds) }).get();
    gRes.data.forEach(g => { gmap[g._id] = g; });
  }
  const costOf = id => (gmap[id] || {}).costPrice || 0;
  // 手动调整金额：Σ delta × 成本价（v3.0 起计入总盘盈亏）
  const manualAmt = c => (c.items || []).reduce((s, d) => s + (d.delta || 0) * costOf(d.goodsId), 0);

  // 金额合计（v3.0：manual_adjust 也计入总盘盈亏）
  const sumLossGain = list => {
    let loss = 0, gain = 0;
    list.forEach(c => {
      const amt = c.type === 'manual_adjust' ? manualAmt(c) : (c.diffAmount || 0);
      if (amt < 0) loss += amt; else gain += amt;
    });
    return { loss, gain };
  };
  const curSum = sumLossGain(cur);
  const prevSum = sumLossGain(prev);
  const lySum = sumLossGain(lastYear);

  // 比率：正数=盘亏扩大，负数=盘亏收窄；对比期无数据返回 null
  const rate = (curV, baseV) => {
    if (!baseV) return null;
    const delta = curV - baseV;
    const r = Math.round(Math.abs(delta / baseV) * 1000) / 10;
    return { dir: delta > 0 ? 'up' : (delta < 0 ? 'down' : 'flat'), rate: r };
  };

  // v3.0：操作人 OPENID → 姓名
  const oids = [...new Set(cur.flatMap(c => [c.createBy, ...(c.reasonLog || []).map(l => l.opOpenid)]).filter(Boolean))];
  const umap = {};
  if (oids.length) {
    const uRes = await db.collection('users').where({ openid: _.in(oids) }).get();
    uRes.data.forEach(u => { umap[u.openid] = u.name || '未知'; });
  }
  const dn = g => {
    const head = g.version ? `${g.name}(${g.version})` : g.name;
    return [head, g.spec].filter(Boolean).join(' ') || g.name || '未命名';
  };

  const checks = cur.map(c => {
    const manual = c.type === 'manual_adjust';
    return {
      orderNo: c.orderNo || '',
      manual,
      timeStr: fmtTime(c.createTime),
      operator: umap[c.createBy] || '未知',   // v3.0 操作人姓名
      reason: c.reason || '',                 // v3.0 盈亏原因（最新）
      reasonEdited: !!c.reasonEdited,         // v3.3 后台改过原因 → 前端显示带圈问号
      // v3.3 原因修改历史（兼容 v3.0 旧记录：有 reason 无 log 的用 createBy/createTime 补一条）
      reasonLog: (c.reasonLog || (c.reason ? [{ reason: c.reason, opOpenid: c.createBy, time: c.createTime }] : []))
        .map(l => ({ reason: l.reason, op: umap[l.opOpenid] || '未知', timeStr: fmtTime(l.time) })),
      diffAmount: manual ? manualAmt(c) : (c.diffAmount || 0),
      items: (c.diffs || c.items || []).map(d => {
        const g = gmap[d.goodsId] || {};
        const name = d.name ? (g.spec ? `${d.name} ${g.spec}` : d.name) : dn(g);
        // 手动调整：delta/after；盘点：book/actual/diff
        if (manual) {
          return {
            name, category: g.category || '未分类',
            delta: d.delta || 0, after: d.after != null ? d.after : '',
            unitCost: g.costPrice || 0,
            amount: (d.delta || 0) * (g.costPrice || 0)
          };
        }
        return {
          name, category: d.category != null ? d.category : (g.category || ''),
          unitCost: d.unitCost != null ? d.unitCost : (g.costPrice || 0),
          book: d.book || 0, actual: d.actual || 0, diff: d.diff || 0,
          amount: d.amount != null ? d.amount : (d.diff || 0) * (d.unitCost != null ? d.unitCost : (g.costPrice || 0))
        };
      })
    };
  });

  return {
    code: 0,
    data: {
      month: `${y}-${String(m + 1).padStart(2, '0')}`,
      monthLoss: curSum.loss, monthGain: curSum.gain,
      mom: rate(curSum.loss, prevSum.loss),        // 环比（上月）
      yoy: rate(curSum.loss, lySum.loss),          // 同比（去年同月）
      hasMomData: prev.length > 0,
      hasYoyData: lastYear.length > 0,
      checks
    }
  };
}

// v3.19 生成采购单（在途）：写入 purchases，status=在途，不增加库存；到货在库存页入库核销
// A5：etaDate 强制填写；预算开关开启时累加 spentFen（无论开关状态，保证口径连续）
async function createPurchaseOrder(event) {
  const mod = require('./advisor-smart.js');
  const v = await mod.getViewer(db, cloud);
  if (v.role !== 'owner' && v.role !== 'manager') return { code: 403, msg: '仅店长/值班管理可生成采购单' };
  const { goodsId, qty, purchasePrice, supplierId, supplierName, etaDate, reason } = event;
  if (!goodsId || !(qty > 0)) return { code: 1, msg: '参数不全' };
  if (!etaDate) return { code: 1, msg: '预计到货日必填（A5）' }; // TC-16
  const g = await db.collection('goods').doc(goodsId).get().catch(() => null);
  if (!g || !g.data) return { code: 1, msg: '商品不存在' };
  const price = Math.max(0, Math.round(Number(purchasePrice || 0)));
  const amount = price * Math.round(qty);
  await db.collection('purchases').add({ data: {
    orderNo: 'PO' + Date.now(), goodsId,
    // v3.19.37 顶层带 isSerial：智能开单无 items 数组，采购列表归一化时据此还原串码属性
    isSerial: !!g.data.isSerial,
    name: g.data.name || '', spec: g.data.spec || '',
    qty: Math.round(qty), receivedQty: 0,
    unitCost: price, totalCost: amount,
    supplierId: supplierId || '', supplierName: supplierName || '',
    etaDate: new Date(etaDate), status: '在途',
    source: 'advisorSmart', reason: String(reason || '').slice(0, 200),
    createBy: v.OPENID, createTime: db.serverDate()
  }});
  // 预算占用累加（无论开关状态，TC-18）
  const budget = await mod.readBudget(db, v.shopId || '');
  if (budget._id) {
    await db.collection('order_budgets').doc(budget._id)
      .update({ data: { spentFen: (budget.spentFen || 0) + amount } });
  }
  return { code: 0, data: { ok: true, orderAmount: amount } };
}

exports.main = async (event = {}) => {
  // v3.19 智能订货建议（独立编排层，需 db/cloud，放在 viewer 之前）
  if (event.action === 'advisorSmart' || event.action === 'advisorConfig') {
    const mod = require('./advisor-smart.js');
    if (event.action === 'advisorSmart') return mod.advisorSmart(db, cloud, event);
    return mod.advisorConfig(db, cloud, event);
  }
  // v3.19 生成采购单（在途）：A5 强制 etaDate；不直接改库存，到货走入库核销
  if (event.action === 'createPurchaseOrder') return createPurchaseOrder(event);
  // v3.19.3 采购单管理：列表 / 手动新建 / 确认到货
  if (event.action === 'purchaseOrders') {
    const mod = require('./purchase-orders.js');
    return mod.purchaseOrderApi(db, cloud, event);
  }
  const viewer = await getViewer();
  // v2.8 专页数据接口
  if (event.action === 'advisor') return advisorPage(viewer);
  // v3.18.19 经营分析专页（店长/值班管理）；v3.18.28 支持 year/month 按月查看
  if (event.action === 'analysis') return analysisPage(viewer, event);
  // v3.18.34 历史经营数据：从首单月到当前月，按月汇总销售总数据
  if (event.action === 'monthly') return monthlyPage(viewer);
  // v2.9 货损盘点月度详情（店长专属，支持任意月份 + 环比/同比）
  if (event.action === 'lossDetail') return lossDetail(viewer, event.month);
  // v3.3 补填/追加盈亏原因（可盘点权限者），全历史留痕
  if (event.action === 'updateReason') return updateReason(viewer, event);

  const isOwner = viewer.role === 'owner';
  const isManager = viewer.role === 'manager';

  const sales = db.collection('sales');
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);

  const sum = (list, key) => list.reduce((s, x) => s + (x[key] || 0), 0);

  // ---------- 店员视图：只看自己的开单量与销售额 ----------
  if (viewer.role === 'staff') {
    const myToday = await sales.where({ createBy: viewer.OPENID, createTime: _.gte(today) }).get();
    const myMonth = await sales.where({ createBy: viewer.OPENID, createTime: _.gte(monthStart) }).get();
    // 店员的维修业绩（谁点完工算谁的）
    const myRepT = await db.collection('repairs')
      .where({ repairer: viewer.OPENID, status: '已完成', doneTime: _.gte(today) }).get();
    const myRepM = await db.collection('repairs')
      .where({ repairer: viewer.OPENID, status: '已完成', doneTime: _.gte(monthStart) }).get();

    const staffData = {
      scope: 'staff',
      myTodayOrders: myToday.data.length,
      myTodayAmount: sum(myToday.data, 'totalAmount'),
      myMonthOrders: myMonth.data.length,
      myMonthAmount: sum(myMonth.data, 'totalAmount'),
      myRepairTodayIncome: sum(myRepT.data, 'totalFee'),
      myRepairTodayCount: myRepT.data.length,
      myRepairMonthIncome: sum(myRepM.data, 'totalFee'),
      myRepairMonthCount: myRepM.data.length
    };
    // v3.10 店员被授权「库存状态」后，首页也展示库存状态卡
    if ((viewer.perms || []).includes('stockstat')) {
      staffData.stockStat = await computeStockStat();
    }
    return { code: 0, data: staffData };
  }

  // ---------- 店长 / 值班管理视图：全局数据 ----------
  const todayRes = await sales.where({ createTime: _.gte(today) }).get();
  const monthRes = await sales.where({ createTime: _.gte(monthStart) }).get();

  const todayAmount = sum(todayRes.data, 'totalAmount');
  const todayOrders = todayRes.data.length;
  const monthAmount = sum(monthRes.data, 'totalAmount');

  // 库存预警（非串码 stock < safeStock）
  const warnRes = await db.collection('goods')
    .where(_.and([{ isSerial: false }, { safeStock: _.gt(0) }])).get();
  const warnList = warnRes.data.filter(g => (g.stock || 0) < g.safeStock);

  const data = {
    scope: isOwner ? 'owner' : 'manager',
    todayAmount,
    todayOrders,
    monthAmount,
    avgOrder: todayOrders ? Math.round(todayAmount / todayOrders) : 0,
    warnCount: warnList.length,
    warnList: warnList.map(g => g.name)
  };

  // 维修概况：今日/本月维修收费 + 未完结工单数
  const repToday = await db.collection('repairs')
    .where({ status: '已完成', doneTime: _.gte(today) }).get();
  const repMonth = await db.collection('repairs')
    .where({ status: '已完成', doneTime: _.gte(monthStart) }).get();
  const pendingRep = await db.collection('repairs')
    .where(_.or([{ status: '待维修' }, { status: '维修中' }, { status: '待取件' }])).count();
  // 超期预警：有预约取件时间、未完结、已过预约时刻
  const overdueRep = await db.collection('repairs')
    .where({ promiseAt: _.lt(Date.now()).and(_.gt(0)),
      status: _.in(['待维修', '维修中', '待取件']) }).count();
  data.repair = {
    todayAmount: sum(repToday.data, 'totalFee'),
    monthAmount: sum(repMonth.data, 'totalFee'),
    pending: pendingRep.total,
    overdue: overdueRep.total
  };

  // 店长专属：毛利 + 货损看板 + 进货参谋
  if (isOwner) {
    data.todayProfit = sum(todayRes.data, 'profit');
    data.monthProfit = sum(monthRes.data, 'profit');

    // 货损看板：本月盘点差异汇总 + 最近盘点记录（含逐项明细：分类/单价/金额）
    const scRes = await db.collection('stockchecks')
      .where({ createTime: _.gte(monthStart) })
      .orderBy('createTime', 'desc')
      .limit(20)
      .get();

    // 兼容旧盘点记录：缺分类/单价的，从 goods 表补当前值
    const needGoodsIds = [];
    scRes.data.forEach(c => (c.diffs || c.items || []).forEach(d => {
      if (d.goodsId && (d.unitCost == null || d.category == null)) needGoodsIds.push(d.goodsId);
    }));
    const gmap = {};
    if (needGoodsIds.length) {
      const gRes = await db.collection('goods').where({ _id: _.in(needGoodsIds) }).get();
      gRes.data.forEach(g => { gmap[g._id] = g; });
    }

    let monthLoss = 0, monthGain = 0;
    // v3.0：手动调整金额 = Σ delta × 成本价，计入总盘盈亏
    const costOf = id => (gmap[id] || {}).costPrice || 0;
    const manualAmt = c => (c.items || []).reduce((x, d) => x + (d.delta || 0) * costOf(d.goodsId), 0);
    const checks = scRes.data.map(c => {
      const manual = c.type === 'manual_adjust';
      const amt = manual ? manualAmt(c) : (c.diffAmount || 0);
      if (amt < 0) monthLoss += amt; else monthGain += amt;
      return {
        orderNo: c.orderNo || '',
        timeStr: fmtTime(c.createTime),
        diffAmount: amt,
        items: (c.diffs || c.items || []).map(d => {
          const g = gmap[d.goodsId] || {};
          const unitCost = d.unitCost != null ? d.unitCost : (g.costPrice || 0);
          return {
            goodsId: d.goodsId,
            name: d.name || '',
            category: d.category != null ? d.category : (g.category || ''),
            unitCost,
            book: d.book || 0,
            actual: d.actual || 0,
            diff: d.diff || 0,
            amount: d.amount != null ? d.amount : (d.diff || 0) * unitCost
          };
        })
      };
    });
    data.loss = { monthLoss, monthGain, checks };

    // 进货参谋
    // v3.19.30 核心修复：首页「建议进货」与详情页智能建议统一口径。
    // 此前首页用简化算法（30 天销量 ÷30、低于 7 天就按「日均×14」建议），
    // 详情页 advisorSmart 用智能算法（28 天窗口、剔除在途/退款、交期、四象限），
    // 两套口径各自计算，出现「首页建议订货、详情页 0 条建议」的自相矛盾。
    // 现在首页直接取 advisorSmart 的建议列表（前 20 条），两处永远一致。
    const days30 = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const saleRes = await sales.where({ createTime: _.gte(days30) }).limit(1000).get();

    const sold30 = {};
    saleRes.data.forEach(o => (o.items || []).forEach(it => {
      if (it.goodsId) sold30[it.goodsId] = (sold30[it.goodsId] || 0) + (it.qty || 0);  // v3.1 含串码，供滞销/畅销统计
    }));

    const goodsRes = await db.collection('goods').limit(1000).get();  // v3.1 全量：库存总览含串码商品

    // 畅销榜 TOP5（近 30 天动销排行，仅展示销量，不产生订货建议，口径独立保留）
    const hotItems = [];
    goodsRes.data.forEach(g => {
      if (g.isSerial) return;
      const qty30 = sold30[g._id] || 0;
      if (qty30 > 0) hotItems.push({ goodsId: g._id, name: dn(g), category: g.category || '未分类', sold30: qty30 });
    });
    hotItems.sort((a, b) => b.sold30 - a.sold30);

    const restockItems = [];
    let lowDataCount = 0;
    try {
      const smart = await smartMod.advisorSmart(db, cloud, {});
      if (smart && smart.code === 0 && smart.data) {
        lowDataCount = (smart.data.summary.excludedCounts || {})['算不准'] || 0;
        smart.data.suggestions.slice(0, 20).forEach(s => {
          const avail = s.available || 0;
          restockItems.push({
            goodsId: s.goodsId, name: s.name, category: s.category || '未分类',
            stock: avail,
            sold30: sold30[s.goodsId] || 0,
            daysLeft: (avail > 0 && s.forecastDaily > 0) ? Math.round(avail / s.forecastDaily * 10) / 10 : 0,
            suggest: s.qty
          });
        });
        restockItems.sort((a, b) => a.daysLeft - b.daysLeft);
      }
    } catch (e) { /* 智能建议异常时首页降级为空列表，不阻塞首页加载 */ }

    data.restock = { items: restockItems, hot: hotItems.slice(0, 5), lowDataCount };

  }

  // v3.10 库存状态卡：店长/值班管理默认可见；店员被授权「库存状态」后也可见
  if (isOwner || isManager || (viewer.perms || []).includes('stockstat')) {
    data.stockStat = await computeStockStat();
  }

  return { code: 0, data: { ...data, isOwner } };
};

// ===== v3.18.19 经营分析（店长/值班管理）：近30天销售汇总 + 高毛利/高毛利率/高消耗排行 =====
// v3.18.26 销售额兜底：优先 totalAmount；缺失则用明细 price×qty 求和（与单品排行同口径，明细一定存在）
const orderRevenue = o => {
  if (o.totalAmount != null && o.totalAmount > 0) return o.totalAmount;
  return (o.items || []).reduce((s, it) => s + (it.price || 0) * (it.qty || 0), 0);
};
const ANALYSIS_BUILD = 'v3.18.46';   // 云端版本标记，前端据此提示是否需要重新部署

async function analysisPage(viewer, event = {}) {
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '经营分析仅店长/值班管理可见' };
  }
  const now = Date.now();
  const zone8 = 8 * 3600 * 1000;
  // v3.18.28 查询区间：传 year/month 则查该自然月，否则近30天（东八区口径）
  const y = Number(event.year), m = Number(event.month);
  const byMonth = y >= 2000 && y <= 2100 && m >= 1 && m <= 12;
  let rangeStart, rangeEnd, periodText, trendDays;
  if (byMonth) {
    rangeStart = Date.UTC(y, m - 1, 1) - zone8;
    rangeEnd = Date.UTC(y, m, 1) - zone8;                 // 下月1号（不含）
    periodText = `${y}年${m}月`;
    const zd = new Date(now + zone8);
    // 当月只到今天，历史月到月末
    const isCurMonth = zd.getUTCFullYear() === y && zd.getUTCMonth() + 1 === m;
    const lastDate = isCurMonth ? zd.getUTCDate() : new Date(Date.UTC(y, m, 0)).getUTCDate();
    trendDays = lastDate;
  } else {
    rangeStart = now - 30 * 24 * 3600 * 1000;
    rangeEnd = now + 1;
    periodText = '近30天';
    trendDays = 30;
  }
  const saleRes = await db.collection('sales')
    .where({ createTime: _.gte(new Date(rangeStart)).and(_.lt(new Date(rangeEnd))) })
    .limit(1000).get();
  const orders = saleRes.data;

  let revenue = 0, profit = 0, totalQty = 0;
  const pm = {};   // goodsId → { qty, rev, pf }
  orders.forEach(o => {
    revenue += orderRevenue(o);   // v3.18.25 兼容老订单字段缺失
    profit += o.profit || 0;
    (o.items || []).forEach(it => {
      totalQty += it.qty || 0;
      if (!it.goodsId) return;
      const m = pm[it.goodsId] || (pm[it.goodsId] = { qty: 0, rev: 0, pf: 0 });
      m.qty += it.qty || 0;
      m.rev += (it.price || 0) * (it.qty || 0);
      m.pf += ((it.price || 0) - (it.costPrice || 0)) * (it.qty || 0);
    });
  });

  const goodsRes = await db.collection('goods').limit(1000).get();
  const gmap = {};
  goodsRes.data.forEach(g => { gmap[g._id] = g; });

  // 库存成本与滞销/动销
  const serialRes = await db.collection('serials').where({ status: _.in(['在库', '回收']) }).limit(1000).get();
  const sc = {};
  serialRes.data.forEach(s => { sc[s.goodsId] = (sc[s.goodsId] || 0) + 1; });
  let stockCostFen = 0, stockQty = 0, stale = 0, active = 0;
  goodsRes.data.forEach(g => {
    const q = g.isSerial ? (sc[g._id] || 0) : (g.stock || 0);
    stockQty += q;
    stockCostFen += (g.costPrice || 0) * q;
    const sold = (pm[g._id] || {}).qty || 0;
    if (q > 0 && sold === 0) stale++;
    else if (sold > 0) active++;
  });

  const daySpan = Math.max(1, Math.round((rangeEnd - rangeStart) / 86400000));
  // 库存周转天数 = 库存成本 ÷ 日均销售成本（越高=资金压得越久）
  const avgDailyCost = Math.max(1, (revenue - profit) / daySpan);
  const turnover = stockCostFen > 0 ? Math.round(stockCostFen / avgDailyCost) : 0;

  // 单品排行（v3.18.46 每项补库存/周转天数，供灰色详情展示）
  const rank = Object.keys(pm).map(id => {
    const g = gmap[id] || {};
    const m = pm[id];
    const stock = g.isSerial ? (sc[id] || 0) : (g.stock || 0);
    // 单位成本优先用建档进价；缺失时用本期已售均成本兜底，避免周转算成 0
    const unitCost = (g.costPrice || 0) > 0 ? g.costPrice : (m.qty > 0 ? (m.rev - m.pf) / m.qty : 0);
    const itemDailyCost = Math.max(0.01, (m.rev - m.pf) / daySpan);   // 分/天
    const turnoverDays = unitCost > 0 && stock > 0
      ? Math.round(stock * unitCost / itemDailyCost * 10) / 10
      : 0;   // 0 = 无成本基准 / 无库存，前端显示「—」
    return {
      goodsId: id, name: dn(g), category: g.category || '未分类',
      qty: m.qty, revenue: m.rev, profit: Math.round(m.pf),
      margin: m.rev > 0 ? Math.round(m.pf / m.rev * 1000) / 10 : 0,
      stock,
      dailyQty: Math.round(m.qty / daySpan * 10) / 10,
      turnoverDays
    };
  });
  const profitRank = rank.slice().sort((a, b) => b.profit - a.profit).slice(0, 5);                       // 高毛利额
  const marginRank = rank.filter(r => r.qty >= 2).slice().sort((a, b) => b.margin - a.margin).slice(0, 5); // 高毛利率（至少卖2件防个例）
  const consumeRank = rank.slice().sort((a, b) => b.qty - a.qty).slice(0, 5);                            // 高消耗（销量）
  // v3.18.46 高毛利「并且」高消耗：毛利额与销量分别归一化后取几何平均，
  // 只有两项都靠前才拿高分（算术平均会让单项爆表掩盖另一项偏低）
  const maxProfit = Math.max(1, ...rank.map(r => r.profit));
  const maxQty = Math.max(1, ...rank.map(r => r.qty));
  const comboRank = rank
    .filter(r => r.qty >= 2 && r.profit > 0)
    .map(r => {
      const ps = Math.max(0, r.profit) / maxProfit;
      const qs = Math.max(0, r.qty) / maxQty;
      return { ...r, score: Math.round(Math.sqrt(ps * qs) * 1000) / 10 };
    })
    .sort((a, b) => b.score - a.score).slice(0, 5);

  const total = goodsRes.data.length;

  // v3.18.28 每日趋势：按月查看时覆盖整月，否则近30天
  const trend = analysisTrend(now, orders, byMonth ? { y, m, days: trendDays } : null);

  // 环比：所选月 vs 上月（近30天模式仍按当前自然月 vs 上月）
  const zd = new Date(now + zone8);
  const cmpY = byMonth ? y : zd.getUTCFullYear();
  const cmpM = byMonth ? m : zd.getUTCMonth() + 1;
  const monthStart = Date.UTC(cmpY, cmpM - 1, 1) - zone8;
  const prevStart = Date.UTC(cmpY, cmpM - 2, 1) - zone8;
  let thisRev = 0, thisPf = 0;
  orders.forEach(o => {
    const t = new Date(o.createTime).getTime();
    if (t >= monthStart && t < Date.UTC(cmpY, cmpM, 1) - zone8) { thisRev += orderRevenue(o); thisPf += o.profit || 0; }
  });
  let prevRev = 0, prevPf = 0;
  try {
    const prevRes = await db.collection('sales')
      .where({ createTime: _.gte(new Date(prevStart)).and(_.lt(new Date(monthStart))) })
      .limit(1000).get();
    prevRes.data.forEach(o => { prevRev += orderRevenue(o); prevPf += o.profit || 0; });
  } catch (e) { /* 上月数据缺失时按 0 处理 */ }
  const marginOf = (rev, pf) => rev > 0 ? Math.round(pf / rev * 1000) / 10 : 0;
  const thisMargin = marginOf(thisRev, thisPf);
  const prevMargin = marginOf(prevRev, prevPf);
  // v3.18.24 修复：rev/pf 均为「分」，转元只需 /100 一次（原错误写法多除一次导致缩小100倍）
  const toYuan = fen => Math.round(fen) / 100;
  const mom = {
    thisRev: toYuan(thisRev),       // 返回元，前端直接展示
    prevRev: toYuan(prevRev),
    thisPf: toYuan(thisPf),
    prevPf: toYuan(prevPf),
    thisMargin, prevMargin,
    revDelta: prevRev > 0 ? Math.round((thisRev - prevRev) / prevRev * 1000) / 10 : null,
    pfDelta: prevPf > 0 ? Math.round((thisPf - prevPf) / prevPf * 1000) / 10 : null,
    marginDelta: prevRev > 0 ? Math.round((thisMargin - prevMargin) * 10) / 10 : null
  };

  return {
    code: 0,
    data: {
      build: ANALYSIS_BUILD,
      periodText, byMonth, days: trendDays, revenue, profit,
      margin: revenue > 0 ? Math.round(profit / revenue * 1000) / 10 : 0,
      orders: orders.length,
      avgOrder: orders.length ? Math.round(revenue / orders.length) : 0,
      qty: totalQty, stockQty,
      sellRate: total ? Math.round(active / total * 1000) / 10 : 0,
      stale, turnover, total,
      profitRank, marginRank, consumeRank, comboRank,
      trend, mom
    }
  };
}

// ===== v3.18.34 历史经营数据（店长/值班管理）：从首单月到当前月，按月汇总 =====
// 与 analysis 的区别：不分「近30天 / 单月」，而是一次给出全历史的月度总数据，
// 用于「按月看趋势」——首尾月份之间的空档月补 0，保证 X 轴月份连续。
async function monthlyPage(viewer) {
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '经营分析仅店长/值班管理可见' };
  }
  const zone8 = 8 * 3600 * 1000;
  const p2 = n => (n < 10 ? '0' + n : '' + n);
  // 东八区月份 key：2026-11
  const keyOf = ts => {
    const d = new Date(ts + zone8);
    return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}`;
  };

  // 分页拉全量订单（云数据库单次上限 100 条，最多 50 页 = 5000 单）
  const all = [];
  for (let i = 0; i < 50; i++) {
    const res = await db.collection('sales')
      .orderBy('createTime', 'asc').skip(i * 100).limit(100).get();
    const rows = res.data || [];
    rows.forEach(r => all.push(r));
    if (rows.length < 100) break;
  }

  // 按月聚合
  const mmap = {};
  all.forEach(o => {
    const t = new Date(o.createTime).getTime();
    if (!t || isNaN(t)) return;                      // 丢弃无时间的脏数据
    const k = keyOf(t);
    const m = mmap[k] || (mmap[k] = { ym: k, rev: 0, pf: 0, cnt: 0, qty: 0 });
    m.rev += orderRevenue(o);                        // v3.18.25 兜底：兼容老订单缺字段
    m.pf += o.profit || 0;
    m.cnt += 1;
    (o.items || []).forEach(it => { m.qty += it.qty || 0; });
  });

  const keys = Object.keys(mmap).sort();
  const zd = new Date(Date.now() + zone8);
  const curKey = `${zd.getUTCFullYear()}-${p2(zd.getUTCMonth() + 1)}`;
  const months = [];
  if (keys.length) {
    let [yy, mo] = keys[0].split('-').map(Number);
    // 从首单月连续生成到当前月，缺口月补 0（上限 300 个月防死循环）
    for (let guard = 0; guard < 300; guard++) {
      const k = `${yy}-${p2(mo)}`;
      const src = mmap[k];
      const rev = src ? src.rev : 0;
      const pf = src ? src.pf : 0;
      months.push({
        ym: k,
        year: yy,
        label: `${yy}年${mo}月`,
        short: `${String(yy).slice(2)}-${p2(mo)}`,       // 26-11，图表 X 轴用
        rev, pf,
        cnt: src ? src.cnt : 0,
        qty: src ? src.qty : 0,
        margin: rev > 0 ? Math.round(pf / rev * 1000) / 10 : 0,
        empty: !src || src.cnt === 0                     // 该月无销售
      });
      if (k >= curKey) break;
      mo++; if (mo > 12) { mo = 1; yy++; }
    }
  }

  // 汇总 + 环比（升序数组内，与上一月对比）
  let totalRev = 0, totalPf = 0, totalCnt = 0, totalQty = 0;
  months.forEach((m, i) => {
    totalRev += m.rev; totalPf += m.pf; totalCnt += m.cnt; totalQty += m.qty;
    if (i === 0) { m.revDelta = null; return; }        // 首月无环比
    const prev = months[i - 1].rev;
    m.revDelta = prev > 0 ? Math.round((m.rev - prev) / prev * 1000) / 10 : null;
  });
  const sold = months.filter(m => m.cnt > 0);
  const bestBy = key => sold.slice().sort((a, b) => b[key] - a[key])[0] || null;
  const best = bestBy('rev');
  const bestPf = bestBy('pf');
  const monthCount = sold.length;

  return {
    code: 0,
    data: {
      build: ANALYSIS_BUILD,
      months,                                          // 升序（含补 0 月）
      totalRev, totalPf, totalCnt, totalQty,           // 分 / 件
      monthCount,                                      // 有销售的月份数（分母口径）
      avgRev: monthCount ? Math.round(totalRev / monthCount) : 0,
      margin: totalRev > 0 ? Math.round(totalPf / totalRev * 1000) / 10 : 0,
      best: best ? { label: best.label, rev: best.rev } : null,
      bestPf: bestPf ? { label: bestPf.label, pf: bestPf.pf } : null,
      years: [...new Set(months.map(m => m.year))].sort((a, b) => b - a)  // 降序，筛选 chips 用
    }
  };
}


// 注意：analysisPage 内部复用 —— 以下为 analysis 专用的派生计算
function analysisTrend(now, orders, monthOpt) {
  const zone8 = 8 * 3600 * 1000;
  const p = n => (n < 10 ? '0' + n : '' + n);
  const dayKey = ts => {
    const d = new Date(ts + zone8);
    return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  const tmap = {};
  const days = [];
  if (monthOpt) {
    // v3.18.28 按月：生成该月 1 号到 lastDate 的 key（日，如 11-01）
    for (let d = 1; d <= monthOpt.days; d++) {
      const k = `${p(monthOpt.m)}-${p(d)}`;
      tmap[k] = { rev: 0, pf: 0 };
      days.push(k);
    }
  } else {
    for (let i = 29; i >= 0; i--) {
      const k = dayKey(now - i * 86400000);
      tmap[k] = { rev: 0, pf: 0 };
      days.push(k);
    }
  }
  orders.forEach(o => {
    const k = dayKey(new Date(o.createTime).getTime());
    if (!tmap[k]) return;
    tmap[k].rev += orderRevenue(o);   // v3.18.25 兼容老订单字段缺失
    tmap[k].pf += o.profit || 0;
  });
  return days.map(k => ({ day: k, rev: tmap[k].rev, pf: tmap[k].pf }));
}
