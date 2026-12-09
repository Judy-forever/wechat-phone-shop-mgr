// v3.19 智能订货建议 · 取数与编排层（被 dashboard/index.js 调用）
// 依赖 order-advice.js 纯算法；从云数据库拉取快照，按 SKU 逐个计算，禁止用整体均值。

const alg = require('./order-advice.js');
const { DAY, round1, dayKey, forecastDailySales, leadTimeOf, buildQuartile, classifyQuartile, computeOne } = alg;

const MAX = 1000; // 单次拉取上限，超出分页在后面循环

async function getViewer(db, cloud) {
  const { OPENID } = cloud.getWXContext();
  const u = await db.collection('users').where({ openid: OPENID }).get();
  const user = u.data[0] || {};
  return { OPENID, role: user.role || 'staff', perms: user.permissions || [], shopId: user.shopId || '' };
}

function canView(v) {
  return v.role === 'owner' || v.role === 'manager' || (v.perms || []).includes('advisor');
}

// 拉取全部（分页）
async function fetchAll(coll, where = {}) {
  const out = [];
  let skip = 0;
  while (true) {
    const r = await coll.where(where).skip(skip).limit(MAX).get();
    out.push(...r.data);
    if (r.data.length < MAX) break;
    skip += MAX;
    if (skip > 10000) break;
  }
  return out;
}

// 读取门店配置（shops 文档）
// v3.19.19 关键修复：单店模式 users.shopId 为 null，此前 shopId 为空时直接返回空配置，
// 且配置页保存也在 shopId 为空时静默跳过 → 交期永远「未配置」→ 建议全被过滤成 0。
// 现在无 shopId 时统一落到 'default' 文档（单店兜底）。
const CFG_KEY_DEFAULT = 'default';

function cfgDocId(shopId) { return shopId || CFG_KEY_DEFAULT; }

async function readShopCfg(db, shopId, viewer) {
  let shop = {};
  const r = await db.collection('shops').doc(cfgDocId(shopId)).get().catch(() => null);
  if (r && r.data) shop = r.data;
  return {
    leadTimeByCategory: shop.leadTimeByCategory || {},
    leadTimeDefault: shop.leadTimeDefault || 0,
    safetyDaysByCategory: shop.safetyDaysByCategory || {},
    coverDaysByCategory: shop.coverDaysByCategory || {}
  };
}

// 读取当月预算
async function readBudget(db, shopId) {
  const month = dayKey(Date.now()).slice(0, 7);
  const where = { month };
  if (shopId) where.shopId = shopId;
  const r = await db.collection('order_budgets').where(where).limit(1).get().catch(() => ({ data: [] }));
  const doc = r.data[0];
  return {
    enabled: doc ? !!doc.enabled : false,
    budgetFen: doc ? (doc.budgetFen || 0) : 0,
    spentFen: doc ? (doc.spentFen || 0) : 0,
    month, _id: doc ? doc._id : null
  };
}

// 主入口：智能建议
async function advisorSmart(db, cloud, event = {}) {
  const viewer = await getViewer(db, cloud);
  if (!canView(viewer)) return { code: 403, msg: '仅店长/值班管理可查看智能订货建议' };

  const now = Date.now();
  const since28 = new Date(now - 28 * DAY);

  // 1) 并行拉取基础数据
  const [salesRaw, goodsRaw, purchasesRaw, suppliersRaw, promosRaw, stockoutsRaw] = await Promise.all([
    fetchAll(db.collection('sales'), { createTime: db.command.gte(since28) }),
    fetchAll(db.collection('goods'), { isOrderable: db.command.neq(false) }),
    fetchAll(db.collection('purchases')),
    fetchAll(db.collection('suppliers')),
    fetchAll(db.collection('promo_calendar'), { startDate: db.command.lte(new Date(now + 28 * DAY)) }),
    fetchAll(db.collection('stockout_log'), { date: db.command.gte(since28) })
  ]);

  const shopId = viewer.shopId || (event.shopId || '');
  const shopCfg = await readShopCfg(db, shopId, viewer);
  const budget = await readBudget(db, shopId);

  // 2) 供应商 map
  const supplierMap = {};
  suppliersRaw.forEach(s => { supplierMap[s._id] = s; });

  // 3) 促销 map：按天命中系数（未来区间 + 已发生的促销用于解释）
  function promoCoefFor(goods, dayMs) {
    let coef = 1, hit = null;
    const cat = goods.category || '';
    const gid = goods._id;
    promosRaw.forEach(p => {
      const s = new Date(p.startDate).getTime(), e = new Date(p.endDate).getTime();
      if (dayMs < s || dayMs > e) return;
      const scopeOk = (!p.affectedSkus || !p.affectedSkus.length || p.affectedSkus.includes(gid)) ||
        (!p.affectedCategories || !p.affectedCategories.length || p.affectedCategories.includes(cat));
      if (scopeOk && Number(p.salesCoef) > 0) { coef = Math.max(coef, Number(p.salesCoef)); hit = p; }
    });
    return { coef, hit };
  }

  // 4) 销售明细按 SKU × 日 聚合（剔除退款、标记缺货/促销）
  // v3.19.30 修复：sales.refunded 存的是「已退款金额（分）」不是布尔，
  // 旧写法 o.refunded 为真值会把任何有部分退款的整单从销量里剔除，
  // 导致预测偏低甚至「查不到销量记录 → 算不准」。现在只剔除整单退完的订单。
  const isFullRefund = o => o.refunded === true || o.refundStatus === 'full' ||
    (o.totalAmount != null && Number(o.refunded || 0) >= Number(o.totalAmount));
  const salesByGoods = {};
  salesRaw.forEach(o => {
    if (isFullRefund(o)) return;
    const day = dayKey(new Date(o.createTime).getTime());
    (o.items || []).forEach(it => {
      if (!it.goodsId) return;
      if (!salesByGoods[it.goodsId]) salesByGoods[it.goodsId] = [];
      const qty = safeNumLocal(it.qty);
      if (qty <= 0) return;
      salesByGoods[it.goodsId].push({ day, qty, stockout: !!it.stockoutFlag, promo: !!it.promoFlag });
    });
  });

  // 缺货登记：加到对应 SKU 的缺货日集合
  const stockoutDays = {};
  stockoutsRaw.forEach(s => {
    const d = dayKey(new Date(s.date).getTime());
    if (!stockoutDays[s.goodsId]) stockoutDays[s.goodsId] = {};
    stockoutDays[s.goodsId][d] = true;
  });

  // 5) 在途 / 库存 / 毛利周转 统计
  // v3.19.28 关键修复：采购明细在 items 数组里（每项带 goodsId），此前读顶层 goodsId（不存在）
  // 导致在途统计恒为 0 —— 已开采购单的商品再次被建议，造成重复采购。
  // 口径：未入库数量 = qty - inboundQty（在途 + 部分到货 + 已到货未入库 都算，防止重复订）
  const inTransitMap = {}, delayedMap = {}, sold30Map = {}, profitMap = {}, revMap = {}, costMap = {};
  purchasesRaw.forEach(p => {
    const status = p.status || '已到货'; // 老数据无 status 视为已到货
    const eta = p.etaDate ? new Date(p.etaDate).getTime() : 0;
    const items = Array.isArray(p.items) && p.items.length
      ? p.items
      : (p.goodsId ? [{ goodsId: p.goodsId, qty: p.qty, receivedQty: p.receivedQty, inboundQty: p.inboundQty }] : []);
    items.forEach(it => {
      if (!it.goodsId) return;
      const remain = safeNumLocal(it.qty) - safeNumLocal(it.inboundQty);
      if (remain > 0) {
        inTransitMap[it.goodsId] = (inTransitMap[it.goodsId] || 0) + remain;
        if (eta && eta < now) delayedMap[it.goodsId] = (delayedMap[it.goodsId] || 0) + remain; // ETA 已过仍未入库
      }
    });
  });
  salesRaw.forEach(o => {
    if (isFullRefund(o)) return;   // v3.19.30 同上：只剔整单退完
    (o.items || []).forEach(it => {
      if (!it.goodsId) return;
      const q = safeNumLocal(it.qty);
      sold30Map[it.goodsId] = (sold30Map[it.goodsId] || 0) + q;
      const pf = (safeNumLocal(it.price) - safeNumLocal(it.costPrice)) * q;
      profitMap[it.goodsId] = (profitMap[it.goodsId] || 0) + pf;
      revMap[it.goodsId] = (revMap[it.goodsId] || 0) + safeNumLocal(it.price) * q;
      costMap[it.goodsId] = (costMap[it.goodsId] || 0) + safeNumLocal(it.costPrice) * q;
    });
  });

  // 串码可用库存
  const serialCount = {};
  const serialsRaw = await fetchAll(db.collection('serials'), { status: db.command.in(['在库', '回收']) });
  serialsRaw.forEach(s => {
    if (!s.goodsId) return;
    serialCount[s.goodsId] = (serialCount[s.goodsId] || 0) + 1;
  });

  // 6) 每个 SKU 的 margin / turnover / cross（逐 SKU，不均值）
  const metricList = [];
  goodsRaw.forEach(g => {
    const rev = revMap[g._id] || 0;
    const pf = profitMap[g._id] || 0;
    const margin = rev > 0 ? (pf / rev * 100) : 0;
    const sold = sold30Map[g._id] || 0;
    const stock = g.isSerial ? (serialCount[g._id] || 0) : safeNumLocal(g.stock);
    const avgStock = Math.max(1, stock || 1);
    const turn = sold / avgStock; // 近28天周转次数
    const cross = round1(margin * turn);
    metricList.push({ goodsId: g._id, margin, turn, cross });
  });
  const quartile = buildQuartile(metricList);
  const quadMap = classifyQuartile(quartile);
  const metricMap = {};
  metricList.forEach(m => { metricMap[m.goodsId] = m; });

  // 7) 逐 SKU 计算建议
  // v3.19.19 排除诊断：所有未进入建议的 SKU 记录原因分布，前端不再显示误导性的「无缺货风险」
  // v3.19.31 透明化升级：除了数量分布，还返回排除明细名单（名称+原因），
  // 用户不再只能看到「暂不订 15 · 算不准 31」的干巴巴数字，能逐个看到为什么。
  // v3.19.42 goodsId → 分组元数据，供排除明细折叠
  // v3.19.43 补 isSerial / baseName：串码按品牌折叠，非串码按商品名称折叠（用户要求）
  const goodsMeta = {};
  goodsRaw.forEach(g => {
    goodsMeta[g._id] = {
      category: g.category || '未分类', brand: g.brand || '',
      isSerial: !!g.isSerial, baseName: g.name || ''
    };
  });
  // 品牌兜底：名称里提取常见品牌词，避免没填 brand 的商品全落「未标品牌」
  const BRAND_WORDS = ['华为', '苹果', '小米', '红米', 'OPPO', 'vivo', '荣耀', '三星', '一加', '魅族', '中兴', '联想', '诺基亚', 'iPhone', 'iPad', '华为', 'realme', 'iQOO'];
  const guessBrand = (name, brand) => {
    if (brand) return brand;
    const n = String(name || '');
    const hit = BRAND_WORDS.find(b => n.toLowerCase().indexOf(b.toLowerCase()) >= 0);
    return hit || '未标品牌';
  };
  const excludedCounts = {}, excludedSamples = {}, excludedList = [];
  const noteExcluded = (res) => {
    const k = res.priority || res.action || '其他';
    excludedCounts[k] = (excludedCounts[k] || 0) + 1;
    if (!excludedSamples[k]) excludedSamples[k] = { name: res.name || '', reason: (res.reasons && res.reasons[0]) || '' };
    if (excludedList.length < 200) {
      const meta = goodsMeta[res.goodsId] || {};
      excludedList.push({
        goodsId: res.goodsId || '', name: res.name || '', priority: k,
        reason: (res.reasons && res.reasons[0]) || '',
        category: meta.category || '未分类',
        brand: guessBrand(res.name, meta.brand),
        isSerial: !!meta.isSerial,                 // v3.19.43 折叠维度判定
        baseName: meta.baseName || res.name || '' // 非串码按商品主名归组
      });
    }
  };
  const shortName = g => (g.name || '') + (g.version ? '(' + g.version + ')' : '') + (g.spec ? ' ' + g.spec : '');
  const suggestions = [];
  goodsRaw.forEach(g => {
    const gid = g._id;
    const stockRaw = g.isSerial ? (serialCount[gid] || 0) : safeNumLocal(g.stock);
    const available0 = Math.max(0, stockRaw - safeNumLocal(g.lockedStock));
    const rows = salesByGoods[gid] || [];
    const has28 = rows.length > 0;
    if (!has28) {
      // v3.19.19 零销量 + 缺货：不再静默跳过，计入「数据不足」诊断（缺货导致无销量，需人工确认）
      if (available0 <= 0) {
        noteExcluded({
          goodsId: gid,
          priority: '算不准', name: shortName(g),
          reasons: ['现在缺货，且近一个月没有卖出的记录，算不出该订多少；确实要订可在采购页手动建采购单']
        });
      }
      return;   // 零销量 + 有库存 → 滞销，周转·滞销榜可见
    }
    // v3.19.21 移除 14 天门槛：低频/缺货商品改由回退预测 + 正常触发条件裁决，不再前置排除

    // 促销系数：取未来 28 天命中的最大系数 + 已发生促销用于解释
    const promoNow = promoCoefFor(g, now);
    const promoFuture = promoCoefFor(g, now + 7 * DAY);
    const coef = Math.max(promoNow.coef, promoFuture.coef);

    // 缺货日并入销售明细
    const dayRows = (salesByGoods[gid] || []).slice();
    const soDays = stockoutDays[gid] || {};
    // 缺货日即便无销售也标记（用于剔除）
    Object.keys(soDays).forEach(d => {
      if (!dayRows.find(r => r.day === d)) dayRows.push({ day: d, qty: 0, stockout: true });
      else dayRows.find(r => r.day === d).stockout = true;
    });

    const fc = forecastDailySales(dayRows, coef);
    const m = metricMap[gid] || { margin: 0, turn: 0, cross: 0 };
    const available = g.isSerial ? (serialCount[gid] || 0) : safeNumLocal(g.stock);
    const ctx = {
      goodsId: gid, name: (g.name || '') + (g.version ? '(' + g.version + ')' : '') + (g.spec ? ' ' + g.spec : ''),
      category: g.category || '未分类', model: g.model || '', spec: g.spec || '', barcode: g.barcode || '',
      status: g.status || 'on', lifecycle: g.lifecycle || 'active', isOrderable: g.isOrderable !== false,
      hasEnoughHistory: true,   // v3.19.21 不再前置排除，统一由算法内回退预测裁决
      forecast: fc,
      leadTime: leadTimeOf(g, shopCfg, supplierMap[g.supplierId] || null),
      available: available - safeNumLocal(g.lockedStock),
      lockedStock: safeNumLocal(g.lockedStock),
      inTransit: inTransitMap[gid] || 0,
      delayedTransit: delayedMap[gid] || 0,
      safeStock: safeNumLocal(g.safeStock),
      safetyDays: (shopCfg.safetyDaysByCategory[g.category] !== undefined ? shopCfg.safetyDaysByCategory[g.category] : 2),
      coverDays: (shopCfg.coverDaysByCategory[g.category] !== undefined ? shopCfg.coverDaysByCategory[g.category] : 14),
      moq: safeNumLocal(g.moq) || safeNumLocal((supplierMap[g.supplierId] || {}).moqDefault) || 1,
      boxSpec: safeNumLocal(g.boxSpec) || 1,
      purchasePrice: safeNumLocal(g.purchasePrice) || safeNumLocal(g.costPrice),
      costPrice: safeNumLocal(g.costPrice),
      supplierId: g.supplierId || '', supplierName: (supplierMap[g.supplierId] || {}).name || '',
      margin: m.margin, turnover: m.turn, crossRatio: m.cross,
      quadrant: quadMap[gid] || 'lowM_lowT',
      bigLoss: (stockoutsRaw.some(s => s.goodsId === gid && safeNumLocal(s.lostQtyEst) >= 5)),
      budget,
      firstOrderCoef: 0.6
    };
    const res = computeOne(ctx);
    if (res.action === 'order') suggestions.push(res);
    else noteExcluded(res);   // v3.19.19 排除原因透明化（待配置/数据不足/暂不订/清仓/预算不足…）
  });

  // 8) 排序：紧急>高>中>低，同级按交叉比率降序
  const pw = { '紧急': 0, '高': 1, '中': 2, '低': 3, '待配置': 4, '算不准': 5, '预算不足': 6, '不补货': 7, '暂不订': 8 };
  suggestions.sort((a, b) => (pw[a.priority] - pw[b.priority]) || ((b.crossRatio || 0) - (a.crossRatio || 0)));

  // 9) 汇总
  // v3.19.20 交期配置状态透明化：页面直接显示当前生效的交期配置，用户可确认保存是否生效
  const ltCats = shopCfg.leadTimeByCategory || {};
  const leadParts = [];
  Object.keys(ltCats).forEach(k => { if (ltCats[k] > 0) leadParts.push(k + ' ' + ltCats[k] + ' 天'); });
  if (shopCfg.leadTimeDefault > 0) leadParts.push('其他默认 ' + shopCfg.leadTimeDefault + ' 天');

  const summary = {
    count: suggestions.filter(s => s.action === 'order').length,
    amountFen: suggestions.reduce((s, r) => s + safeNumLocal(r.amountFen), 0),
    urgent: suggestions.filter(s => s.priority === '紧急').length,
    budgetEnabled: budget.enabled,
    budgetFen: budget.budgetFen, spentFen: budget.spentFen,
    remainFen: budget.budgetFen - budget.spentFen,
    build: 'v3.19.31',
    quartileSmallSample: quartile.smallSample,
    excludedCounts, excludedSamples, excludedList,
    excludedTotal: excludedList.length < 80 ? excludedList.length : Object.values(excludedCounts).reduce((a, b) => a + b, 0),
    cfgLoaded: leadParts.length > 0,
    leadCfgText: leadParts.join(' · ')
  };

  return {
    code: 0,
    data: {
      summary,
      suggestions: suggestions.slice(0, 100),
      crossed: suggestions.filter(s => s.quadrant === 'highM_highT' && s.action === 'order').slice(0, 10),
      generatedAt: new Date().toISOString()
    }
  };
}

// 配置读写：店长/管理可写
async function advisorConfig(db, cloud, event = {}) {
  const viewer = await getViewer(db, cloud);
  if (!canView(viewer)) return { code: 403, msg: '无权限访问订货配置' };
  const shopId = viewer.shopId || event.shopId || '';

  if (event.op === 'save') {
    if (viewer.role !== 'owner' && viewer.role !== 'manager')
      return { code: 403, msg: '仅店长/值班管理可修改订货配置' };
    const cfg = event.cfg || {};
    // 门店交期/安全/覆盖天数（v3.19.19：shopId 为空时落到 default 文档，不再静默跳过）
    {
      const patch = {};
      ['leadTimeByCategory', 'leadTimeDefault', 'safetyDaysByCategory', 'coverDaysByCategory'].forEach(k => {
        if (cfg[k] !== undefined) patch[k] = cfg[k];
      });
      if (Object.keys(patch).length) {
        const docId = cfgDocId(shopId);
        const upd = await db.collection('shops').doc(docId).update({ data: patch }).catch(() => null);
        if (upd === null || (upd.stats && upd.stats.updated === 0)) {
          // 文档不存在 → 创建（带指定 _id）
          await db.collection('shops').add({ data: Object.assign({ _id: docId }, patch) }).catch(() => {});
        }
      }
    }
    // 预算（按月）
    const month = dayKey(Date.now()).slice(0, 7);
    const where = { month };
    if (shopId) where.shopId = shopId;
    const exist = await db.collection('order_budgets').where(where).limit(1).get().catch(() => ({ data: [] }));
    const budgetPatch = {
      enabled: !!cfg.enabled,
      budgetFen: Math.max(0, Math.round(Number(cfg.budgetFen || 0))),
      updatedBy: viewer.OPENID,
      updateTime: new Date()
    };
    if (exist.data.length) await db.collection('order_budgets').doc(exist.data[0]._id).update({ data: budgetPatch });
    else await db.collection('order_budgets').add({ data: Object.assign({ shopId, month, spentFen: 0 }, budgetPatch) });
    return { code: 0, data: { ok: true } };
  }

  // 读取
  const shopCfg = await readShopCfg(db, shopId, viewer);
  const budget = await readBudget(db, shopId);
  return { code: 0, data: { shopCfg, budget, canEdit: viewer.role === 'owner' || viewer.role === 'manager' } };
}

function safeNumLocal(n) { return Number.isFinite(n) ? n : 0; }

module.exports = { advisorSmart, advisorConfig, readBudget, readShopCfg, fetchAll, getViewer };
