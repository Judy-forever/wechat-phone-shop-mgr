// v3.13.4 店长端成员详细资料页（微信个人信息风格）
// 自动绑定员工自填内容；店长修改保存为店长版本；「恢复」还原员工自填版
const { call } = require('../../utils/cloud.js');

const ROLE_TEXT = { owner: '店长', manager: '值班管理', staff: '店员' };

Page({
  data: {
    userId: '',
    name: '',
    roleText: '店员',
    staffNo: '',
    initial: '员',
    hasOwnerEdit: false,
    form: { phone: '', birthday: '', address: '', note: '' },
    staffVer: { phone: '', birthday: '', address: '', note: '' },   // 员工自填版（恢复用）
    saving: false
  },

  onLoad(options) {
    this.setData({ userId: options.uid || '' });
    this.load();
  },

  async load() {
    try {
      const r = await call('staff', { action: 'getStaff', userId: this.data.userId });
      const staffVer = { phone: r.phone || '', birthday: r.birthday || '', address: r.address || '', note: r.note || '' };
      const ownerVer = { phone: r.ownerPhone || '', birthday: r.ownerBirthday || '', address: r.ownerAddress || '', note: r.ownerNote || '' };
      const hasOwnerEdit = !!r.ownerEdited;
      this.setData({
        name: r.name || '未命名',
        roleText: ROLE_TEXT[r.role] || '店员',
        staffNo: r.staffNo || '',
        initial: (r.name || '员').slice(0, 1),
        hasOwnerEdit,
        staffVer,
        // 已有店长修改版则预填店长版，否则预填员工自填版
        form: hasOwnerEdit ? ownerVer : { ...staffVer }
      });
    } catch (e) { /* toast */ }
  },

  // 表单编辑（data-field 指定字段）
  onFieldInput(e) {
    const f = e.currentTarget.dataset.field;
    this.setData({ ['form.' + f]: e.detail.value });
  },

  onBirthdayChange(e) {
    this.setData({ 'form.birthday': e.detail.value });
  },

  // 保存店长修改（云端存 owner* 字段，员工自填版不受影响）
  async save() {
    if (this.data.saving) return;
    this.setData({ saving: true });
    try {
      await call('staff', { action: 'updateProfile', userId: this.data.userId, ...this.data.form });
      wx.showToast({ title: '已保存', icon: 'success' });
      this.setData({ hasOwnerEdit: true });
    } catch (e) { /* toast */ } finally {
      this.setData({ saving: false });
    }
  },

  // 恢复员工自填版
  reset() {
    wx.showModal({
      title: '恢复员工填写',
      content: '确定放弃你的修改，恢复为员工自己填写的内容吗？',
      confirmText: '恢复',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await call('staff', { action: 'updateProfile', userId: this.data.userId, resetOwner: true });
          wx.showToast({ title: '已恢复', icon: 'success' });
          this.setData({ hasOwnerEdit: false, form: { ...this.data.staffVer } });
        } catch (e) { /* toast */ }
      }
    });
  }
});
