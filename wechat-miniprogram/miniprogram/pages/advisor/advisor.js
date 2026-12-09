// 进货参谋专页（v2.8）：建议进货 / 毛利排行 / 周转·滞销，仅店长与值班管理可见
// v3.19：「建议进货」升级为智能订货建议（算法由 dashboard.advisorSmart 计算），支持筛选排序、跳详情、配置
const { call, fen2yuan } = require('../../utils/cloud.js');

Page({
  data: {
    tab: 'restock',      // restock=智能建议进货 / profit=毛利排行 / turnover=周转·滞销
    restock: [],         // 智能建议列表
    summary: null,       // 汇总条
    profitRank: [],
    fast: [],
    stale: [],
    legacyMode: false,   // 云函数未更新时降级到旧朴素建议
    excludedItems: [],   // v3.19.31 未列入建议的商品明细（暂不订/算不准/待配置…）
    excludedGroups: [],  // v3.19.42 未列入建议按「品类→品牌」两级折叠 [{cat,count,open,brands:[{brand,count,open,items}]}]
    filter: 'all',       // all / urgent / highM_highT / immediate
    sortBy: 'priority',  // priority / days / cross
    filters: [
      { k: 'all', t: '全部' },
      { k: 'urgent', t: '紧急' },
      { k: 'highM_highT', t: '高毛利高周转' },
      { k: 'immediate', t: '立即订' }
    ],
    loading: true,
    // v3.19.25 批量开单：勾选多条建议一次性生成采购单
    batchMode: false,
    selMap: {},
    selCount: 0,
    selAmountYuan: '0.00',
    submittingBatch: false
  },

  onShow() { this.load(); },

  switchTab(e) { this.setData({ tab: e.currentTarget.dataset.t }); },
  setFilter(e) { this.setData({ filter: e.currentTarget.dataset.k }); },
  setSort(e) { this.setData({ sortBy: e.currentTarget.dataset.k }); },

  async load() {
    this.setData({ loading: true });
    try {
      const res = await call('dashboard', { action: 'advisorSmart' });
      if (!res || !res.suggestions) throw new Error('无建议数据');
      const suggestions = (res.suggestions || []).map(s => {
        s.amountYuan = fen2yuan(s.amountFen);
        const slack = Math.floor(s.daysCover - s.leadTimeDays - s.safetyDays);
        s.immediate = slack <= 0;
        s.priorityClass = ({ '紧急': 'p-red', '高': 'p-orange', '中': 'p-blue', '低': 'p-gray' })[s.priority] || 'p-gray';
        return s;
      });
      const summary = res.summary || {};
      summary.amountYuan = fen2yuan(summary.amountFen || 0);
      summary.budgetYuan = fen2yuan(summary.budgetFen || 0);
      summary.spentYuan = fen2yuan(summary.spentFen || 0);
      summary.remainYuan = fen2yuan(summary.remainFen || 0);
      // v3.19.33 预算进度条百分比挪到 JS 计算，避免 wxml 内联样式复杂表达式触发 css-semicolon-expected 误报
      summary.budgetPct = (summary.budgetFen > 0) ? Math.min(100, Math.round((summary.spentFen || 0) / summary.budgetFen * 1000) / 10) : 0;
      // v3.19.33 整条 style 在 JS 拼好，wxml 只做纯插值 {{summary.budgetStyle}}，彻底规避 IDE 把内联样式当 CSS 解析的误报
      summary.budgetStyle = 'width:' + summary.budgetPct + '%;';
      // v3.19.19 排除原因透明化：0 建议时显示「为什么是 0」
      const ec = summary.excludedCounts || {};
      summary.excludedText = Object.keys(ec).map(k => k + ' ' + ec[k]).join(' · ');
      // v3.19.20 修正：交期提示只在真有「待配置」项时出现，「数据不足」单独解释（此前数据不足也误报交期未配置）
      summary.needLeadTime = !!ec['待配置'];
      summary.lowDataCount = ec['算不准'] || ec['数据不足'] || 0;
      // v3.19.31 排除明细：暂不订/算不准的商品逐个列出名称与原因，不再只给数字
      const excludedItems = (summary.excludedList || []).map(x => ({
        ...x,
        pc: ({ '暂不订': 'p-gray', '算不准': 'p-orange', '待配置': 'p-blue', '预算不足': 'p-blue', '不补货': 'p-gray' })[x.priority] || 'p-gray'
      }));
      // v3.19.42 两级分组；v3.19.43 二级维度按商品属性区分：
      //   串码（手机/平板）→ 按「品牌」；非串码（配件/周边）→ 按「商品名称」（用户要求，避免配件被乱猜品牌拆碎）
      // 兼容旧云函数：没下发 isSerial 字段时沿用原来的品牌分组，部署新版后自动切换
      const hasDim = excludedItems.some(x => Object.prototype.hasOwnProperty.call(x, 'isSerial'));
      const CAT_ORDER = ['手机', '平板', '配件', '周边', '二手'];
      const byCat = {};
      excludedItems.forEach(x => {
        const cat = x.category || '未分类';
        (byCat[cat] = byCat[cat] || {});
        const sub = hasDim
          ? (x.isSerial ? (x.brand || '未标品牌') : (x.baseName || x.name || '未命名'))
          : (x.brand || '未标品牌');
        (byCat[cat][sub] = byCat[cat][sub] || []).push(x);
      });
      const catSort = (a, b) => {
        const ia = CAT_ORDER.indexOf(a), ib = CAT_ORDER.indexOf(b);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
      };
      const excludedGroups = Object.keys(byCat).sort(catSort).map(cat => {
        const subs = Object.keys(byCat[cat]);
        // 该品类下是否全为串码，决定二级维度文案
        const allSerial = byCat[cat] && Object.keys(byCat[cat]).every(k => (byCat[cat][k][0] || {}).isSerial);
        const dimLabel = hasDim ? (allSerial ? '按品牌' : '按名称') : '';
        const brands = subs.sort((a, b) => a.localeCompare(b)).map(brand => ({
          brand, count: byCat[cat][brand].length, open: false, items: byCat[cat][brand]
        }));
        return {
          cat, count: brands.reduce((s, b) => s + b.count, 0),
          open: false, dimLabel, brands
        };
      });
      summary.excludedShown = excludedItems.length;
      this.setData({ restock: suggestions, excludedItems, excludedGroups, summary, legacyMode: false, loading: false, selMap: {}, selCount: 0, selAmountYuan: '0.00' });
      this.loadLegacy(); // 毛利/周转仍用旧接口，保持原逻辑
    } catch (e) {
      // 智能接口不可用 → 降级到旧 advisor 接口
      try {
        const old = await call('dashboard', { action: 'advisor' });
        const restock = (old.restock || []).map(it => { it.legacy = true; return it; });
        (old.profitRank || []).forEach(it => { it.profitYuan = fen2yuan(it.profit); });
        this.setData({
          restock, legacyMode: true, loading: false, summary: null, excludedItems: [], excludedGroups: [],
          profitRank: old.profitRank || [], fast: old.fast || [], stale: old.stale || []
        });
      } catch (e2) { this.setData({ loading: false, excludedItems: [], excludedGroups: [] }); }
    }
  },

  async loadLegacy() {
    try {
      const old = await call('dashboard', { action: 'advisor' });
      (old.profitRank || []).forEach(it => { it.profitYuan = fen2yuan(it.profit); });
      this.setData({ profitRank: old.profitRank || [], fast: old.fast || [], stale: old.stale || [] });
    } catch (e) { /* 毛利/周转独立，忽略 */ }
  },

  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()); },

  // 点击建议行 → 智能详情页（旧模式仍跳入库）
  goDetail(e) {
    if (this.data.legacyMode) {
      const it = this.data.restock[Number(e.currentTarget.dataset.idx)];
      if (!it) return;
      wx.setStorageSync('advisorGoods', { goodsId: it.goodsId, suggest: it.suggest });
      wx.switchTab({ url: '/pages/inventory/inventory' });
      return;
    }
    const goodsId = e.currentTarget.dataset.id;
    if (!goodsId) return;
    wx.navigateTo({ url: '/pages/order-advice/order-advice?goodsId=' + goodsId });
  },

  goConfig() { wx.navigateTo({ url: '/pages/advisor-config/advisor-config' }); },

  // v3.19.42 未列入建议：品类折叠
  toggleExCat(e) {
    const c = e.currentTarget.dataset.c;
    const groups = (this.data.excludedGroups || []).map(g => g.cat === c ? Object.assign({}, g, { open: !g.open }) : g);
    this.setData({ excludedGroups: groups });
  },
  // v3.19.42 未列入建议：品牌折叠
  toggleExBrand(e) {
    const c = e.currentTarget.dataset.c, b = e.currentTarget.dataset.b;
    const groups = (this.data.excludedGroups || []).map(g => {
      if (g.cat !== c) return g;
      return Object.assign({}, g, {
        brands: (g.brands || []).map(x => x.brand === b ? Object.assign({}, x, { open: !x.open }) : x)
      });
    });
    this.setData({ excludedGroups: groups });
  },

  // ---------- v3.19.25 批量开单 ----------
  toggleBatch() {
    const on = !this.data.batchMode;
    this.setData({ batchMode: on, selMap: {}, selCount: 0, selAmountYuan: '0.00' });
  },
  onRowTap(e) {
    if (this.data.batchMode) { this.toggleSelect(e.currentTarget.dataset.id); return; }
    this.goDetail(e);
  },
  toggleSelect(goodsId) {
    if (!goodsId) return;
    const hit = this.data.restock.find(x => x.goodsId === goodsId);
    if (!hit) return;
    const selMap = Object.assign({}, this.data.selMap);
    if (selMap[goodsId]) delete selMap[goodsId];
    else selMap[goodsId] = true;
    this.applySel(selMap);
  },
  applySel(selMap) {
    let count = 0, fen = 0;
    this.data.restock.forEach(it => {
      if (selMap[it.goodsId]) { count++; fen += it.amountFen || 0; }
    });
    this.setData({ selMap, selCount: count, selAmountYuan: fen2yuan(fen) });
  },
  selectAllBatch() {
    const selMap = {};
    // 全选当前筛选下可见的建议
    const f = this.data.filter;
    this.data.restock.forEach(it => {
      const vis = f === 'all' || (f === 'urgent' && it.priority === '紧急') ||
        (f === 'highM_highT' && it.quadrant === 'highM_highT') || (f === 'immediate' && it.immediate);
      if (vis) selMap[it.goodsId] = true;
    });
    this.applySel(selMap);
  },
  clearBatch() { this.setData({ selMap: {}, selCount: 0, selAmountYuan: '0.00' }); },

  // 批量生成一张采购单：到货日按所选商品各自的交期取最晚（一张单一起到，快递单号到货前手动/扫码登记）
  async submitBatch() {
    if (this.data.submittingBatch) return;
    const sel = this.data.restock.filter(it => this.data.selMap[it.goodsId]);
    if (!sel.length) { wx.showToast({ title: '先勾选要进货的商品', icon: 'none' }); return; }
    const that = this;
    wx.showModal({
      title: '批量生成采购单',
      content: '已选 ' + sel.length + ' 项 · 合计 ¥' + this.data.selAmountYuan +
        '。到货日按各项交期取最晚；生成后到「库存→采购」查看，快递单号到货前手动或扫码登记。',
      success(res) {
        if (res.confirm) that.doSubmitBatch(sel);
      }
    });
  },
  async doSubmitBatch(sel) {
    this.setData({ submittingBatch: true });
    try {
      const p = n => (n < 10 ? '0' + n : '' + n);
      let maxEta = 0;
      sel.forEach(it => {
        const eta = Date.now() + Math.max(1, it.leadTimeDays || 3) * 86400000;
        if (eta > maxEta) maxEta = eta;
      });
      const d = new Date(maxEta);
      const etaDate = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
      await call('dashboard', {
        action: 'purchaseOrders', op: 'save',
        items: sel.map(it => ({ goodsId: it.goodsId, name: it.name, qty: it.qty, unitCost: it.purchasePrice })),
        etaDate,
        note: '智能建议批量生成 ' + sel.length + ' 项；到货日按各项交期取最晚，快递单号手动/扫码登记',
        freightFen: 0, trackingNos: []
      });
      wx.showToast({ title: '采购单已生成', icon: 'success' });
      this.setData({ batchMode: false, submittingBatch: false });
      setTimeout(() => this.load(), 900);
    } catch (e) {
      this.setData({ submittingBatch: false });
    }
  }
});
