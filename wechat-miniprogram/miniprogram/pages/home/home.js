const { call, fen2yuan } = require('../../utils/cloud.js');

Page({
  data: {
    scope: 'staff',  // owner / manager / staff（三角色视图）
    owner: false,
    todayAmount: '0.00',
    todayProfit: '0.00',
    monthAmount: '0.00',
    todayOrders: 0,
    avgOrder: '0.00',
    warnCount: 0,
    warnList: [],
    stockStat: null,
    // 店员视图：只看自己的业绩
    myTodayAmount: '0.00',
    myTodayOrders: 0,
    myMonthAmount: '0.00',
    myMonthOrders: 0,
    loss: null,      // 货损看板（仅店长）
    // v3.18.19 经营速览（店长/值班管理）
    topProfit: [],
    topConsume: [],
    expanded: -1,
    restock: null    // 进货参谋（仅店长）
  },

  onShow() { this.load(); },

  // v3.18.19 首页经营速览数据（高毛利/高消耗 TOP3 + 完整页入口）
  async loadAnalysis() {
    try {
      const d = await call('dashboard', { action: 'analysis' });
      d.profitRank.forEach(r => { r.profitYuan = fen2yuan(r.profit); });
      d.consumeRank.forEach(r => { r.profitYuan = fen2yuan(r.profit); });
      this.setData({ topProfit: d.profitRank.slice(0, 3), topConsume: d.consumeRank.slice(0, 3) });
    } catch (e) { /* 无权限静默 */ }
  },

  goAnalysis() { wx.navigateTo({ url: '/pages/analysis/analysis' }); },

  async load() {
    try {
      const s = await call('dashboard');

      // 店员视图：只返回自己的开单量与销售额 + 维修业绩
      if (s.scope === 'staff') {
        const staffPatch = {
          scope: 'staff',
          owner: false,
          myTodayAmount: fen2yuan(s.myTodayAmount),
          myTodayOrders: s.myTodayOrders || 0,
          myMonthAmount: fen2yuan(s.myMonthAmount),
          myMonthOrders: s.myMonthOrders || 0,
          myRepairTodayIncome: fen2yuan(s.myRepairTodayIncome),
          myRepairTodayCount: s.myRepairTodayCount || 0,
          myRepairMonthIncome: fen2yuan(s.myRepairMonthIncome),
          myRepairMonthCount: s.myRepairMonthCount || 0
        };
        // v3.10 店员被授权「库存状态」后，首页也展示库存状态卡
        if (s.stockStat) staffPatch.stockStat = this.mapStockStat(s.stockStat);
        this.setData(staffPatch);
        return;
      }

      const patch = {
        scope: s.scope,
        owner: !!s.isOwner,
        repair: s.repair ? {
          todayYuan: fen2yuan(s.repair.todayAmount || 0),
          monthYuan: fen2yuan(s.repair.monthAmount || 0),
          pending: s.repair.pending || 0
        } : null,
        todayAmount: fen2yuan(s.todayAmount),
        todayProfit: fen2yuan(s.todayProfit),
        monthAmount: fen2yuan(s.monthAmount),
        todayOrders: s.todayOrders,
        avgOrder: fen2yuan(s.avgOrder),
        warnCount: s.warnCount,
        warnList: s.warnList || []
      };

      // v3.18.19 经营速览：高毛利 / 高消耗 TOP3（店长/值班管理可见，店员静默跳过）
      if (s.scope !== 'staff') this.loadAnalysis();

      // 货损看板（仅店主）
      if (s.loss) {
        patch.loss = {
          monthLossStr: fen2yuan(Math.abs(s.loss.monthLoss || 0)),
          monthGainStr: fen2yuan(Math.abs(s.loss.monthGain || 0)),
          checks: s.loss.checks || []   // v3.0 首页只留汇总与条数，明细移到详情页
        };
      }

      // 库存状态卡（v3.10：店长/值班管理默认可见；店员被授权「库存状态」后也可见）
      if (s.stockStat) patch.stockStat = this.mapStockStat(s.stockStat);

      // 进货参谋（仅店主）
      // v3.19.30 items 已与进货参谋详情页统一口径（云端直接取 advisorSmart 建议），
      // lowDataCount = 缺货但查不到销量记录的商品数，用于空态提示
      if (s.restock) {
        patch.restock = {
          items: (s.restock.items || []).map(it => ({
            ...it,
            daysLeftStr: it.daysLeft === 0 ? '不足1天' : (it.daysLeft + '天')
          })),
          hot: s.restock.hot || [],
          lowDataCount: s.restock.lowDataCount || 0
        };
      }

      this.setData(patch);
    } catch (e) { /* 已 toast */ }
  },

  // v3.10 库存状态卡数据映射（店长/值班管理/被授权店员共用）
  mapStockStat(raw) {
    return {
      totalQty: raw.totalQty || 0,
      valueStr: fen2yuan(raw.valueFen || 0),
      outCount: raw.outCount || 0,
      staleCount: raw.staleCount || 0,
      watch: (raw.watch || []).map(w => ({
        ...w,
        info: w.type === 'out' ? '剩 0 件 · 点击去补货'
          : (w.type === 'low' ? '剩 ' + w.qty + ' 件 · 低于安全库存 ' + w.safe
            : '30 天没动 · 压 ' + w.qty + ' 件')
      }))
    };
  },

  // 跳到库存页去入库
  goRestock() { wx.switchTab({ url: '/pages/inventory/inventory' }); },

  goSales() { wx.switchTab({ url: '/pages/sales/sales' }); },

  // v3.19.30 空态「算不准」提示跳参谋详情看说明
  goAdvisor() { wx.navigateTo({ url: '/pages/advisor/advisor' }); },

  // v3.1 关注项点击：缺货/偏低→入库页预填补货；滞销→库存页
  goWatch(e) {
    const id = e.currentTarget.dataset.id;
    const w = (this.data.stockStat.watch || []).find(x => x.goodsId === id);
    if (!w) return;
    if (w.type === 'low') {
      wx.setStorageSync('advisorGoods', { goodsId: w.goodsId, name: w.name, suggest: Math.max(w.safe - w.qty, 1) });
    } else if (w.type === 'out') {
      wx.setStorageSync('advisorGoods', { goodsId: w.goodsId, name: w.name });
    } else {
      // v3.19.28 滞销/其他类：落到库存 Tab，不要停在上次看的页面
      wx.setStorageSync('inventoryTab', 'list');
    }
    wx.switchTab({ url: '/pages/inventory/inventory' });
  },
  goInventory() {
    // v3.19.28 「全部库存」必须落到库存 Tab，而不是上次停留的采购/入库页
    wx.setStorageSync('inventoryTab', 'list');
    wx.switchTab({ url: '/pages/inventory/inventory' });
  }
});
