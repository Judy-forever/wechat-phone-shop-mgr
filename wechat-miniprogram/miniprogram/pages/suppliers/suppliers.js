const { call } = require('../../utils/cloud.js');

Page({
  data: {
    list: [],
    form: { name: '', contact: '', phone: '', address: '', note: '' },
    showForm: false
  },

  onShow() { this.load(); },

  async load() {
    try {
      const list = await call('supplier', { action: 'list' });
      this.setData({ list: list || [] });
    } catch (e) { /* toast */ }
  },

  toggleForm() { this.setData({ showForm: !this.data.showForm }); },

  onInput(e) {
    const f = e.currentTarget.dataset.f;
    this.setData({ [`form.${f}`]: e.detail.value });
  },

  async doAdd() {
    const { name, contact, phone, address, note } = this.data.form;
    if (!name.trim()) return wx.showToast({ title: '请填供应商名称', icon: 'none' });
    try {
      await call('supplier', { action: 'add', name: name.trim(), contact, phone, address, note });
      wx.showToast({ title: '已添加', icon: 'success' });
      this.setData({ form: { name: '', contact: '', phone: '', address: '', note: '' }, showForm: false });
      this.load();
    } catch (e) { /* toast */ }
  },

  async doDel(e) {
    const { id, name } = e.currentTarget.dataset;
    const ok = await new Promise(r => wx.showModal({
      title: '删除供应商',
      content: `确定删除「${name}」吗？`,
      success: res => r(res.confirm)
    }));
    if (!ok) return;
    try {
      await call('supplier', { action: 'del', _id: id });
      wx.showToast({ title: '已删除', icon: 'success' });
      this.load();
    } catch (e2) { /* toast */ }
  }
});
