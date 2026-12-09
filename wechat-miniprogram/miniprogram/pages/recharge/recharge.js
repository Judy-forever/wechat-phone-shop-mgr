const { call, fen2yuan } = require('../../utils/cloud.js');

Page({
  data: {
    phone: '', carrier: '移动', faceValue: '', cashReceived: '', note: '',
    carriers: ['移动', '联通', '电信'],
    list: [],
    summary: null
  },

  onShow() { this.loadList(); },

  onInput(e) { this.setData({ [e.currentTarget.dataset.k]: e.detail.value }); },
  onCarrier(e) { this.setData({ carrier: this.data.carriers[Number(e.detail.value)] }); },

  async submit() {
    if (!this.data.phone.trim()) return wx.showToast({ title: '请输入号码', icon: 'none' });
    if (!this.data.cashReceived) return wx.showToast({ title: '请填实收现金（现金核对依据）', icon: 'none' });
    try {
      await call('recharge', {
        action: 'create', phone: this.data.phone.trim(), carrier: this.data.carrier,
        faceValue: this.data.faceValue, cashReceived: this.data.cashReceived, note: this.data.note
      });
      wx.showToast({ title: '登记成功', icon: 'success' });
      this.setData({ phone: '', faceValue: '', cashReceived: '', note: '' });
      this.loadList();
    } catch (e) { /* toast */ }
  },

  async loadList() {
    try {
      const res = await call('recharge', { action: 'list' });
      (res.list || []).forEach(r => { r.cashYuan = fen2yuan(r.cashReceived); });
      const s = res.summary || {};
      this.setData({
        list: res.list || [],
        summary: s.count != null ? {
          count: s.count,
          faceYuan: fen2yuan(s.faceTotal),
          cashYuan: fen2yuan(s.cashTotal)
        } : null
      });
    } catch (e) { /* toast */ }
  }
});
