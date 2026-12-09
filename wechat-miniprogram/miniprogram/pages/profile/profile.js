// v3.13.5 个人信息页（微信「个人信息」风格）：头像/昵称/角色/工号/手机号/生日/地址
// 保存策略三重保险（修复"改完立刻退出导致未保存"）：
//   ① 底部「保存」按钮显式保存（主路径，保存成功可留在此页继续改）
//   ② 输入/选择即标记 dirty，失焦仍自动保存（老习惯不受影响）
//   ③ onUnload 兜底：还有未保存改动时，退出瞬间再补发一次保存请求
// 顶部提示显示「上次保存 HH:MM」，一眼确认改动有没有落库
const { call } = require('../../utils/cloud.js');
const app = getApp();

Page({
  data: {
    user: null,
    roleText: '店员',
    staffNo: '',
    nickname: '',
    avatarUrl: '',
    phone: '',
    birthday: '',
    address: '',
    dirty: false,      // 是否有未保存的修改
    saving: false,     // 保存请求进行中
    savedTip: ''       // 如「上次保存 13:05」
  },

  onShow() {
    const user = app.globalData.user;
    this.setData({
      user,
      roleText: { owner: '店长', manager: '值班管理', staff: '店员' }[(user && user.role) || 'staff'],
      staffNo: (user && user.staffNo) || '',
      nickname: (user && user.name) || '',
      avatarUrl: (user && user.avatarUrl) || '',
      phone: (user && user.phone) || '',
      birthday: (user && user.birthday) || '',
      address: (user && user.address) || '',
      dirty: false
    });
    this._dirtyName = false;
  },

  // v3.13.5 记录「已保存基线」，用于 dirty 判断与 onUnload 兜底
  _snapshot() {
    return {
      name: (this.data.nickname || '').trim(),
      avatarUrl: this.data.avatarUrl || '',
      phone: this.data.phone || '',
      birthday: this.data.birthday || '',
      address: this.data.address || ''
    };
  },

  // v3.13.3 选择头像：wx.chooseMedia 从相册/拍照选图后上传
  // 不再用 open-type=chooseAvatar 的 button（取消回调会刷红色报错、默认样式干扰布局）
  chooseAvatar() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (r) => {
        const tmp = r.tempFiles[0].tempFilePath;
        wx.showLoading({ title: '上传中' });
        wx.cloud.uploadFile({
          cloudPath: 'avatars/' + Date.now() + '.png',
          filePath: tmp
        }).then(res => {
          this.setData({ avatarUrl: res.fileID, dirty: true });
          return this.saveAll();
        }).catch(() => {
          wx.showToast({ title: '头像上传失败', icon: 'none' });
        }).then(() => wx.hideLoading());
      }
    });
  },

  // v3.13.5 昵称输入：输入即标记未保存（bindinput 每个键都触发，不会漏）
  onNicknameInput(e) {
    const name = (e.detail.value || '').trim();
    const changed = name !== (this.data.user && this.data.user.name);
    this.setData({ nickname: e.detail.value || '', dirty: changed || this._isDirtyExceptName() });
    if (changed) this._dirtyName = true;
  },

  // v3.13.5 手机号/地址输入：输入即标记未保存，data-field 指定字段
  onFieldInput(e) {
    const field = e.currentTarget.dataset.field;
    const changed = (e.detail.value || '') !== (this.data[field] || '');
    this.setData({ [field]: e.detail.value || '', dirty: true });
  },

  // 昵称失焦自动保存（老习惯兜底）
  onNicknameBlur(e) {
    const name = (e.detail.value || '').trim();
    if (!name || name === (this.data.user && this.data.user.name)) return;
    this.setData({ nickname: name });
    this.saveAll();
  },

  // 手机号/地址失焦自动保存（老习惯兜底），data-field 指定字段
  onFieldBlur(e) {
    const field = e.currentTarget.dataset.field;
    const val = (e.detail.value || '').trim();
    if (val === (this.data[field] || '')) return;
    this.setData({ [field]: val });
    this.saveAll();
  },

  // 生日（picker 选择后自动保存）
  onBirthdayChange(e) {
    this.setData({ birthday: e.detail.value, dirty: true });
    this.saveAll();
  },

  // v3.13.5 除昵称外是否仍有改动（用于输入回调里的 dirty 精确计算）
  _isDirtyExceptName() {
    const s = this._snapshot();
    const u = app.globalData.user || {};
    return (s.avatarUrl || '') !== (u.avatarUrl || '') ||
      (s.phone || '') !== (u.phone || '') ||
      (s.birthday || '') !== (u.birthday || '') ||
      (s.address || '') !== (u.address || '');
  },

  // v3.13.5 底部「保存」按钮：显式保存，成功后留在本页可继续修改
  onSaveTap() {
    if (this.data.saving) return;
    this.saveAll();
  },

  // 统一保存（profile 云函数白名单：name/avatarUrl/phone/birthday/address）
  async saveAll(silent) {
    const name = (this.data.nickname || '').trim();
    if (!name) { wx.showToast({ title: '昵称不能为空', icon: 'none' }); return; }
    if (this.data.saving) return;
    this.setData({ saving: true });
    try {
      await call('profile', {
        name,
        avatarUrl: this.data.avatarUrl,
        phone: this.data.phone || '',
        birthday: this.data.birthday || '',
        address: this.data.address || ''
      });
      app.globalData.user = { ...app.globalData.user,
        name, avatarUrl: this.data.avatarUrl,
        phone: this.data.phone, birthday: this.data.birthday, address: this.data.address };
      const t = new Date();
      const hm = t.getHours() + ':' + (t.getMinutes() < 10 ? '0' : '') + t.getMinutes();
      this._dirtyName = false;
      this.setData({ dirty: false, savedTip: '上次保存 ' + hm });
      if (!silent) wx.showToast({ title: '已保存', icon: 'success' });
    } catch (e) {
      if (!silent) wx.showToast({ title: '保存失败，请重试', icon: 'none' });
    }
    this.setData({ saving: false });
  },

  // v3.13.5 退出兜底：还有未保存改动时补发一次保存（fire-and-forget，不阻塞返回）
  onUnload() {
    if (!this.data.dirty && !this._dirtyName) return;
    const s = this._snapshot();
    if (!s.name) return;
    wx.cloud.callFunction({
      name: 'profile',
      data: s
    }).catch(() => {});
  }
});
