// 货损盘点月度详情（v2.9）：月份选择 + 盘亏环比/同比 + 每条记录明细（含手动调整）
const { call, fen2yuan } = require('../../utils/cloud.js');

Page({
  data: {
    month: '',            // 当前查看的月份 2026-11
    monthText: '',
    monthLoss: 0, monthGain: 0, monthLossStr: '0.00', monthGainStr: '0.00',
    mom: null, yoy: null, hasMomData: false, hasYoyData: false,
    checks: [],
    openIdx: -1,          // 展开明细的记录
    openLog: -1           // 展开原因修改历史的记录（v3.3）
  },

  onLoad() {
    const d = new Date();
    this.setMonth(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  },

  // 月份选择器
  onPickMonth(e) { this.setMonth(e.detail.value); },

  setMonth(month) {
    this.setData({ month, monthText: month.replace('-', '年') + '月' });
    this.load();
  },

  toggleItem(e) {
    const i = Number(e.currentTarget.dataset.i);
    this.setData({ openIdx: this.data.openIdx === i ? -1 : i, openLog: -1 });
  },

  // v3.3 带圈问号：展开/收起原因修改历史
  toggleLog(e) {
    const i = Number(e.currentTarget.dataset.i);
    this.setData({ openLog: this.data.openLog === i ? -1 : i });
  },

  // v3.3 补填/修改原因：忙时先操作、闲时补描述，云端追加留痕
  async editReason(e) {
    const i = Number(e.currentTarget.dataset.i);
    const c = this.data.checks[i];
    if (!c) return;
    const r = await new Promise(resolve => {
      wx.showModal({
        title: c.reason ? '追加/修改原因' : '补填原因',
        editable: true,
        placeholderText: '如：当天忙先记的账，实际是样机拿出去了…',
        confirmText: '保存',
        cancelText: '取消',
        success: res => resolve(res.confirm ? (res.content || '').trim() : null)
      });
    });
    if (!r) return;
    try {
      await call('dashboard', { action: 'updateReason', orderNo: c.orderNo, reason: r });
      wx.showToast({ title: '已留痕', icon: 'success' });
      this.load();   // 重载后该记录带 reasonEdited 标记，？点开可看历史
    } catch (err) { /* toast */ }
  },

  async load() {
    try {
      const res = await call('dashboard', { action: 'lossDetail', month: this.data.month });
      // 兼容旧云函数：未部署 lossDetail 时返回无 month 字段的整包数据
      if (!res.month) {
        wx.showModal({
          title: '云函数未更新',
          content: '请右键 cloudfunctions/dashboard → 上传并部署后重试',
          showCancel: false
        });
        return;
      }
      res.checks.forEach(c => {
        c.amountStr = fen2yuan(c.diffAmount);
        c.items.forEach(d => { d.amountYuan = fen2yuan(d.amount); d.costYuan = fen2yuan(d.unitCost); });
      });
      this.setData({
        monthLossStr: fen2yuan(res.monthLoss),
        monthGainStr: fen2yuan(res.monthGain),
        monthLoss: res.monthLoss, monthGain: res.monthGain,
        mom: res.mom, yoy: res.yoy,
        hasMomData: res.hasMomData, hasYoyData: res.hasYoyData,
        checks: res.checks
      });
    } catch (e) { /* toast */ }
  }
});
