// v3.19 智能订货建议 · 纯算法模块
// 设计原则：输入快照数据 → 输出可解释建议；不依赖数据库/云环境，便于单测。
// 口径见《智能订货建议-方案设计-v0.2.md》，所有金额单位=分。

const DAY = 86400000;

// ---------- 通用工具 ----------
const round1 = n => Math.round(n * 10) / 10;
const safeNum = n => (Number.isFinite(n) ? n : 0);
const ceilTo = (v, unit) => (unit && unit > 0 ? Math.ceil(v / unit) * unit : Math.ceil(v));
const floorTo = (v, unit) => (unit && unit > 0 ? Math.floor(v / unit) * unit : Math.floor(v));
// 最小公倍数：起订量与箱规需同时满足（先 moq 后 box 会破坏 moq 约束）
function gcd(a, b) { while (b) { const t = a % b; a = b; b = t; } return a; }
const lcm = (a, b) => (a && b ? Math.abs(a * b) / gcd(a, b) : (a || b || 1));

// 自然日 key（东八区）
function dayKey(t) {
  const d = new Date(new Date(t).getTime() + 8 * 3600 * 1000);
  const p = n => (n < 10 ? '0' + n : '' + n);
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

// ---------- ① 销量预测：7/14/28 加权移动平均，剔除缺货日与退款 ----------
// salesByDay: [{ day:'YYYY-MM-DD', qty, stockout:bool, promo:bool }]
function forecastDailySales(salesByDay, promoCoef, windows = [7, 14, 28], weights = [0.5, 0.3, 0.2]) {
  const byDay = {};
  salesByDay.forEach(r => {
    if (!byDay[r.day]) byDay[r.day] = { qty: 0, stockout: false };
    byDay[r.day].qty += safeNum(r.qty);
    byDay[r.day].stockout = byDay[r.day].stockout || !!r.stockout;
  });

  const parts = [];
  let totalW = 0;
  windows.forEach((w, i) => {
    let sum = 0, valid = 0, skipped = 0;
    for (let d = 0; d < w; d++) {
      const key = dayKey(Date.now() - d * DAY);
      const rec = byDay[key];
      if (!rec || rec.stockout) { if (rec && rec.stockout) skipped++; continue; }
      sum += rec.qty;
      valid++;
    }
    // 有效天数 < 窗口一半则该窗口跳过（数据不足）
    if (valid < w / 2) return;
    const avg = sum / valid;
    parts.push({ avg, weight: weights[i], w, skipped });
    totalW += weights[i];
  });

  if (!parts.length) {
    // v3.19.21 回退：销量稀疏（任何窗口有效天数都不过半，常见于缺货后动销中断）时，
    // 用 28 天内全部有效日（剔除缺货日）的日均回估，置信 low。
    // 此前直接返回 daily=0 → 缺货品永远被判「不需要订」，与业务常识相反。
    let fSum = 0, fValidSales = 0, fSkip = 0;
    for (let d = 0; d < 28; d++) {
      const key = dayKey(Date.now() - d * DAY);
      const rec = byDay[key];
      if (!rec) continue;
      if (rec.stockout) { fSkip++; continue; }
      fSum += rec.qty; fValidSales++;
    }
    const effDays = Math.max(1, 28 - fSkip);   // 有效天数 = 28 − 缺货日
    const fDaily = (fSum / effDays) * (Number.isFinite(promoCoef) && promoCoef > 0 ? promoCoef : 1);
    if (fSum > 0) {
      return {
        daily: Math.max(0, fDaily),
        confidence: 'low', windowsUsed: [], skippedStockout: fSkip,
        base: Math.round(fSum / effDays * 1000) / 1000,
        coef: Number.isFinite(promoCoef) ? promoCoef : 1,
        fallback: true
      };
    }
    return { daily: 0, confidence: 'none', windowsUsed: [], skippedStockout: fSkip };
  }

  let base = 0;
  parts.forEach(p => { base += p.avg * (p.weight / totalW); });
  const daily = base * (Number.isFinite(promoCoef) && promoCoef > 0 ? promoCoef : 1);
  return {
    daily: Math.max(0, daily),
    confidence: parts.length >= 3 ? 'high' : parts.length === 2 ? 'medium' : 'low',
    windowsUsed: parts.map(p => p.w),
    skippedStockout: parts.reduce((s, p) => s + p.skipped, 0),
    base: Math.round(base * 1000) / 1000,
    coef: Number.isFinite(promoCoef) ? promoCoef : 1
  };
}

// ---------- ② 交期优先级链：SKU → 门店品类 → 门店默认 → 供应商兜底 ----------
function leadTimeOf(goods, shopCfg, supplier) {
  if (goods.leadTimeDays > 0) return { days: goods.leadTimeDays, from: 'SKU 覆盖' };
  const cat = goods.category || '';
  if (shopCfg && shopCfg.leadTimeByCategory && shopCfg.leadTimeByCategory[cat] > 0)
    return { days: shopCfg.leadTimeByCategory[cat], from: '门店品类(' + cat + ')' };
  if (shopCfg && shopCfg.leadTimeDefault > 0)
    return { days: shopCfg.leadTimeDefault, from: '门店默认' };
  if (supplier && supplier.leadTimeDays > 0)
    return { days: supplier.leadTimeDays, from: '供应商兜底' };
  return { days: null, from: '未配置' };
}

// ---------- ③ 四象限分层：品类内相对分位 ----------
function classifyQuartile(rankInCat) {
  // rankInCat: { list:[{goodsId, margin, turn}], thresholdMarginP40, thresholdTurnP40 }
  const map = {};
  rankInCat.list.forEach(it => {
    const hiM = it.margin >= rankInCat.thresholdMarginP40;
    const hiT = it.turn >= rankInCat.thresholdTurnP40;
    map[it.goodsId] = hiM && hiT ? 'highM_highT'
      : hiM ? 'highM_lowT'
      : hiT ? 'lowM_highT' : 'lowM_lowT';
  });
  return map;
}

// 分位阈值：样本<5 退化为固定阈值并标注
function buildQuartile(items) {
  // items: [{goodsId, margin, turn}]
  const sample = items.slice().sort((a, b) => b.margin - a.margin);
  const tSample = items.slice().sort((a, b) => b.turn - a.turn);
  const at = (arr, ratio) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * ratio))] : 0;
  const small = items.length < 5;
  return {
    thresholdMarginP40: small ? 20 : at(sample, 0.4).margin,  // 固定阈值：毛利率20%
    thresholdTurnP40: small ? 1 : at(tSample, 0.4).turn,      // 固定阈值：月周转1次
    smallSample: small,
    list: items
  };
}

// ---------- ④ 单 SKU 建议计算 ----------
// 参数均为该 SKU 自己的数据，禁止传入品类/全店平均值
function computeOne(ctx) {
  const reasons = [];
  const flags = [];

  // v3.19.21 移除「14 天无销量 → 数据不足」硬闸：
  // 缺货/低频商品正是最需要补货的对象，直接用回退预测（低置信）参与计算，
  // 由「可售天数 ≤ 交期+安全天数」的正常触发条件裁决，不再一刀切排除。

  // 停产品 / 不可订货 → 清仓
  if (ctx.lifecycle === 'eol' || ctx.status === 'off' || ctx.isOrderable === false) {
    return {
      goodsId: ctx.goodsId, name: ctx.name, category: ctx.category,
      qty: 0, amountFen: 0, priority: '不补货', action: 'clearance',
      reasons: [ctx.lifecycle === 'eol' ? '已停产(eol)，不补货，转清仓' : '停售/不参与订货，转清仓'],
      flags: ['停产品'], confidence: 'high'
    };
  }

  const fc = ctx.forecast || { daily: 0, confidence: 'low', skippedStockout: 0, windowsUsed: [], base: 0, coef: 1 };
  if (fc.daily <= 0) {
    // v3.19.21 缺货区分：库存 0 但预测不出 → 不再误判「不补货」，归入数据不足并给人工指引
    const stockoutNoData = safeNum(ctx.available) <= 0;
    return {
      goodsId: ctx.goodsId, name: ctx.name, category: ctx.category,
      qty: 0, amountFen: 0,
      priority: stockoutNoData ? '算不准' : '不补货',
      action: stockoutNoData ? 'lowConfidence' : 'none',
      reasons: stockoutNoData
        ? ['现在缺货，且近一个月没有卖出的记录，算不出该订多少；确实要订可在采购页手动建采购单']
        : ['近一个月没卖过，暂不给订货建议', '有库存的话留意别压太多'],
      flags: stockoutNoData ? ['缺货且无销量记录'] : ['近一个月没卖过'],
      confidence: fc.confidence
    };
  }

  if (fc.fallback) {
    reasons.push('这货最近卖得断断续续，按近一个月平均每天卖的件数粗略估算，仅供参考' + (fc.skippedStockout ? '（已去掉 ' + fc.skippedStockout + ' 天缺货没卖的日子）' : ''));
    flags.push('估算值');
  }

  const lt = ctx.leadTime;
  if (!lt || lt.days === null) {
    return {
      goodsId: ctx.goodsId, name: ctx.name, category: ctx.category,
      qty: 0, amountFen: 0, priority: '待配置', action: 'missingLeadTime',
      reasons: ['交期未配置（SKU/门店/供应商均无），无法计算订货时点'],
      flags: ['交期未配置'], confidence: fc.confidence
    };
  }

  // 促销系数说明
  if (fc.coef && fc.coef !== 1) reasons.push('这段时间有促销活动，预计卖得更快，已按 ' + fc.coef + ' 倍上调');
  else reasons.push('近期没有搞活动，销量按正常水平估算');
  if (fc.skippedStockout > 0) reasons.push('已去掉 ' + fc.skippedStockout + ' 天缺货没卖的日子，免得把销量估低了');
  reasons.push('近一个月平均每天约卖 ' + round1(fc.daily) + ' 件' + ((fc.windowsUsed && fc.windowsUsed.length) ? '' : '（卖得断断续续，是粗略估算）'));
  reasons.push('下单后约 ' + lt.days + ' 天到货');

  // 在途延迟：ETA 已过仍为在途 → 在途按 0，安全天数上浮
  let inTransit = safeNum(ctx.inTransit);
  if (ctx.delayedTransit > 0) {
    reasons.push('有 ' + ctx.delayedTransit + ' 件货说好到货日到了还没到，先当它没在路上算，多备点防断货');
    flags.push('有货拖延未到');
    inTransit = Math.max(0, inTransit - safeNum(ctx.delayedTransit));
  }

  const available = Math.max(0, safeNum(ctx.available));
  const safetyDays = ctx.safetyDays;
  const coverDays = ctx.coverDays;
  const daysCover = (available + inTransit) / fc.daily;

  // 四象限
  const quad = ctx.quadrant || '';
  if (quad === 'lowM_lowT') {
    return {
      goodsId: ctx.goodsId, name: ctx.name, category: ctx.category,
      qty: 0, amountFen: 0, priority: '不补货', action: 'clearance',
      daysCover: round1(daysCover), quadrant: quad,
      reasons: reasons.concat(['又不赚钱又卖得慢，不建议再进货，建议降价清仓处理']),
      flags: flags.concat(['不赚钱且卖得慢']), confidence: fc.confidence
    };
  }

  // 触发判断
  const trigger = lt.days + safetyDays;
  if (daysCover > trigger) {
    return {
      goodsId: ctx.goodsId, name: ctx.name, category: ctx.category,
      qty: 0, amountFen: 0, priority: '暂不订', action: 'none',
      daysCover: round1(daysCover), quadrant: quad,
      // v3.19.31 在途场景写明白：之前订的货还没入库，够卖到下次补货时点，防重复下单
      reasons: reasons.concat([
        (safeNum(ctx.inTransit) > 0
          ? '之前订的 ' + safeNum(ctx.inTransit) + ' 件还没入库，加上现有库存够卖 ' + round1(daysCover) + ' 天'
          : '库存够卖 ' + round1(daysCover) + ' 天')
        + '，撑得到下次补货时点（约 ' + trigger + ' 天后才需要订），先不用订'
      ]),
      flags, confidence: fc.confidence
    };
  }
  reasons.unshift('库存只够卖 ' + round1(daysCover) + ' 天，撑不到货（下单后约 ' + trigger + ' 天才能到），该订了');

  // 目标库存与安全库存
  const safetyStock = Math.max(safeNum(ctx.safeStock), fc.daily * safetyDays);
  const targetStock = fc.daily * (lt.days + coverDays) + safetyStock;
  let qty = Math.ceil(targetStock - available - inTransit);
  if (qty <= 0) qty = 1;

  // 新品首单：小批量
  if (ctx.lifecycle === 'new') {
    qty = Math.max(1, Math.round(qty * (ctx.firstOrderCoef || 0.6)));
    reasons.push('刚上的新品没历史销量，先少订一点试卖，卖得动再加');
    flags.push('新品先少订试卖');
  }

  // 起订量 / 箱规 向上取整（按两者最小公倍数，保证同时满足）
  const moq = safeNum(ctx.moq) || 1;
  const boxSpec = safeNum(ctx.boxSpec) || 1;
  qty = ceilTo(qty, lcm(moq, boxSpec));

  const price = safeNum(ctx.purchasePrice) || safeNum(ctx.costPrice);
  let amountFen = qty * price;

  // A6 预算截断（仅开关开启且预算>0）
  if (ctx.budget && ctx.budget.enabled === true && ctx.budget.budgetFen > 0) {
    const remain = ctx.budget.budgetFen - safeNum(ctx.budget.spentFen);
    if (amountFen > remain && remain > 0) {
      qty = floorTo(Math.floor(remain / Math.max(1, price)), lcm(moq, boxSpec));
      amountFen = qty * price;
      reasons.push('这个月的进货预算快用完了（还剩 ' + (remain / 100).toFixed(2) + ' 元），已帮你减到预算内');
      flags.push('按预算减了量');
      if (qty < moq) {
        return {
          goodsId: ctx.goodsId, name: ctx.name, category: ctx.category,
          qty: 0, amountFen: 0, priority: '预算不足', action: 'budgetBlocked',
          daysCover: round1(daysCover), quadrant: quad,
          reasons: reasons.concat(['这个月剩下的进货预算不够一次起订（至少 ' + moq + ' 件），先不列建议']),
          flags: flags.concat(['预算不够起订']), confidence: fc.confidence
        };
      }
    }
  }

  // 最晚下单日
  const slack = Math.floor(daysCover - lt.days - safetyDays);
  const lastOrderDate = dayKey(Date.now() + slack * DAY);

  // 优先级：四象限 + 交叉比率 + 缺货损失 + 在途延迟
  let priority = '中';
  if (quad === 'highM_highT') priority = '紧急';
  else if (quad === 'highM_lowT') priority = '高';
  else if (quad === 'lowM_highT') priority = '中';
  else priority = '低';
  if (ctx.bigLoss || ctx.delayedTransit > 0) priority = '紧急';
  if (ctx.lifecycle === 'new') priority = '中'; // 新品试订不置顶

  if (quad === 'highM_highT') reasons.push('又赚钱又好卖，优先补货，别让它断货');
  else if (quad === 'highM_lowT') reasons.push('单件赚钱但卖得慢，少订点防止压钱');
  else if (quad === 'lowM_highT') reasons.push('利润薄但走量大，勤订少订保不断货');
  if (ctx.bigLoss) reasons.push('以前缺过货、少赚了不少，这条置顶赶紧补');

  return {
    goodsId: ctx.goodsId, name: ctx.name, category: ctx.category,
    model: ctx.model, spec: ctx.spec, barcode: ctx.barcode,
    qty, amountFen,
    priority, quadrant: quad, crossRatio: ctx.crossRatio,
    margin: round1(safeNum(ctx.margin)),
    turnover: round1(safeNum(ctx.turnover)),
    available, lockedStock: safeNum(ctx.lockedStock), inTransit,
    forecastDaily: round1(fc.daily), daysCover: round1(daysCover),
    safetyStock: Math.ceil(safetyStock),
    leadTimeDays: lt.days, leadTimeFrom: lt.from,
    safetyDays, coverDays,
    lastOrderDate, action: 'order',
    reasons, flags, confidence: fc.confidence,
    costPrice: safeNum(ctx.costPrice), purchasePrice: price,
    supplierId: ctx.supplierId || '', supplierName: ctx.supplierName || ''
  };
}

module.exports = {
  DAY, round1, dayKey,
  forecastDailySales, leadTimeOf, buildQuartile, classifyQuartile, computeOne
};
