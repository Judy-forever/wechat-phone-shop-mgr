// v3.19 智能订货建议 · 详情页
// 展示单个 SKU 的可解释订货建议：决策头 / 数据依据 / 经营指标 / 计算详情（可展开）/ 风险 / 操作
const { call, fen2yuan, yuan2fen } = require('../../utils/cloud.js');

Page({
  data: {
    loading: true,
    goodsId: '',
    advice: null,
    showCalc: false,     // 灰色计算详情展开
    showOrderPop: false, // 生成采购单弹层
    etaDate: '',         // A5 必填
    submitting: false,
    postNote: '',        // 操作结果提示
    tipData: '',         // v3.19.25 「数据依据」卡当前展开的「?」
    tipMetric: '',       // v3.19.25 「经营指标」卡当前展开的「?」
    // v3.19.24 指标白话解释：界面保持专业术语，点「?」看通俗说明（低文化水平使用者也能看懂）
    HELPS: {
      available: '可用库存：现在就能拿出来卖的货。',
      lockedStock: '锁定库存：已被订单占用的货（如客人交了定金预订），发货核销前不能当可卖库存再卖一次。',
      inTransit: '在途库存：已经下了采购单、还在路上没到店的货。',
      forecastDaily: '预测日均销量：按近一个月的卖货情况估算，平均一天能卖几件。',
      daysCover: '预计可售天数：手里的货加上在途的，够卖多少天。数字越小越急着补货。',
      safetyStock: '安全库存：为了防止突然断货，多备出来的量。',
      margin: '毛利率 =（卖价 − 进价）÷ 卖价 × 100%。例：进价 18.7 卖 100，毛利率约 81%。越高越赚钱。',
      turnover: '周转率(28天)：近一个月库存卖完了多少轮。越大说明越好卖。',
      crossRatio: '交叉比率 = 毛利率 × 周转率，用来挑「又赚钱又好卖」的货，数字越大越该优先进货。',
      leadTime: '交期：从向供应商下单到货送到店里的天数，旁边括号里写的是这个天数从哪来（自己填的或供应商给的）。',
      safetyDays: '安全天数：销量有波动、到货可能延迟，所以多留几天的余量。',
      coverDays: '目标覆盖天数：进一次货打算卖多少天再进下一批。',
      lowConfidence: '低置信：这个商品卖得断断续续或数据少，估算不太准，建议按建议量适当少订点试试。'
    }
  },

  onHelp(e) {
    const { k, card } = e.currentTarget.dataset;
    const field = card === 'metric' ? 'tipMetric' : 'tipData';
    this.setData({ [field]: this.data[field] === k ? '' : k });
  },

  onLoad(options) {
    this.setData({ goodsId: options.goodsId || '' });
  },

  onShow() { this.load(); },

  async load() {
    this.setData({ loading: true });
    try {
      const res = await call('dashboard', { action: 'advisorSmart' });
      const list = res.suggestions || [];
      const hit = list.find(s => s.goodsId === this.data.goodsId);
      if (!hit) {
        wx.showToast({ title: '该商品当前无订货建议', icon: 'none' });
        setTimeout(() => wx.navigateBack(), 1200);
        return;
      }
      hit.amountYuan = fen2yuan(hit.amountFen);
      hit.purchaseYuan = fen2yuan(hit.purchasePrice);
      this.setData({ advice: hit, loading: false });
    } catch (e) {
      this.setData({ loading: false });
    }
  },

  toggleCalc() { this.setData({ showCalc: !this.data.showCalc }); },

  // 打开生成采购单弹层（A5：etaDate 必填，status 默认在途，receivedQty 默认 0）
  openOrderPop() {
    const d = new Date(Date.now() + (this.data.advice.leadTimeDays || 3) * 86400000);
    const p = n => (n < 10 ? '0' + n : '' + n);
    this.setData({
      showOrderPop: true,
      etaDate: d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    });
  },
  closeOrderPop() { this.setData({ showOrderPop: false }); },
  onEta(e) { this.setData({ etaDate: e.detail.value }); },

  // 生成采购单（在途），强制 etaDate
  async submitOrder() {
    const { goodsId, advice, etaDate, submitting } = this.data;
    if (submitting) return;
    if (!etaDate) {
      wx.showToast({ title: '预计到货日必填', icon: 'none' });
      return;
    }
    this.setData({ submitting: true });
    try {
      await call('dashboard', {
        action: 'createPurchaseOrder',
        goodsId,
        qty: advice.qty,
        purchasePrice: advice.purchasePrice,
        supplierId: advice.supplierId || '',
        supplierName: advice.supplierName || '',
        etaDate,
        reason: (advice.reasons || [])[0] || ''
      });
      this.setData({ showOrderPop: false, submitting: false, postNote: '已生成采购单（在途），预计 ' + etaDate + ' 到货' });
      wx.showToast({ title: '采购单已生成', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 1200);
    } catch (e) {
      this.setData({ submitting: false });
    }
  },

  // 暂缓（本地记录，不生成采购单）
  postpone() {
    wx.showModal({
      title: '暂缓本次订货',
      content: '暂缓后该 SKU 本期不再置顶提醒，下次进页仍按最新数据计算。',
      success: r => {
        if (r.confirm) {
          wx.setStorageSync('advicePostponed_' + this.data.goodsId, Date.now());
          wx.showToast({ title: '已暂缓', icon: 'none' });
          setTimeout(() => wx.navigateBack(), 800);
        }
      }
    });
  }
});
