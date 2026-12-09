const { call, fen2yuan, isOwner } = require('../../utils/cloud.js');

Page({
  data: {
    owner: false,
    model: '', imei: '', condition: '', price: '', phone: '',
    type: 'cash',
    refRange: null,
    list: []
  },

  onShow() {
    this.setData({ owner: isOwner() });
    this.loadList();
  },

  onInput(e) { this.setData({ [e.currentTarget.dataset.k]: e.detail.value }); },
  onType(e) { this.setData({ type: e.detail.value }); },

  async estimate() {
    if (!this.data.model) return wx.showToast({ title: '先填机型', icon: 'none' });
    try {
      const r = await call('recycle', { action: 'estimate', model: this.data.model, condition: this.data.condition });
      this.setData({ refRange: r.referenceRange || null });
      if (!r.referenceRange) wx.showToast({ title: '参考价仅店主可见', icon: 'none' });
    } catch (e) { /* toast */ }
  },

  async submit() {
    if (!this.data.imei.trim()) return wx.showToast({ title: '请输入串码', icon: 'none' });
    if (!this.data.price) return wx.showToast({ title: '请输入回收价', icon: 'none' });
    try {
      await call('recycle', {
        action: 'create',
        model: this.data.model, imei: this.data.imei.trim(),
        condition: this.data.condition, recyclePrice: this.data.price,
        type: this.data.type, customerPhone: this.data.phone
      });
      wx.showToast({ title: '回收成功', icon: 'success' });
      this.setData({ model: '', imei: '', condition: '', price: '', phone: '', refRange: null });
      this.loadList();
    } catch (e) { /* toast */ }
  },

  async loadList() {
    try {
      const list = await call('recycle', { action: 'list' });
      list.forEach(r => { r.priceYuan = fen2yuan(r.recyclePrice); });
      this.setData({ list });
    } catch (e) { /* toast */ }
  }
});
