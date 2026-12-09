const { call } = require('../../utils/cloud.js');
const app = getApp();

// v3.12.2 登录状态机升级：
//  · 登录页常驻「新员工注册」入口（微信无账号密码体系，注册=输店铺邀请码）
//  · 等待审核页回到页面时自动重查状态 + 手动刷新按钮，店长通过后无需关闭重开
Page({
  data: {
    loading: false,
    view: 'login',      // login / removed / pending
    removedName: '',
    pendingName: '',
    pendingShop: ''
  },

  onShow() {
    // 停在等待审核页时，每次回到页面自动重查一次审核状态
    if (this.data.view === 'pending') this.checkStatus();
  },

  async onLogin() {
    if (this.data.loading) return;
    this.setData({ loading: true });
    try {
      const user = await call('login');

      if (user && user.needSetup) {
        wx.redirectTo({ url: '/pages/setup/setup' });
        return;
      }
      if (user && user.removed) {
        this.setData({ view: 'removed', removedName: user.name || '' });
        return;
      }
      if (user && user.pending) {
        this.setData({ view: 'pending', pendingName: user.name || '', pendingShop: user.shopName || '' });
        return;
      }

      app.globalData.user = user;
      app.globalData.isOwner = user.role === 'owner';
      wx.switchTab({ url: '/pages/home/home' });
    } catch (e) {
      wx.showToast({ title: '登录失败，请重试', icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  // v3.12.2 已退出 → 重新申请加入（变为待审核，店长通过后才能进入）
  async onReapply() {
    if (this.data.loading) return;
    this.setData({ loading: true });
    try {
      await call('staff', { action: 'applyShop' });
      this.setData({ view: 'pending', pendingName: this.data.removedName });
      wx.showToast({ title: '已提交申请', icon: 'success' });
    } catch (e) {
      wx.showToast({ title: (e && e.msg) || '申请失败，请重试', icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  // v3.12.2 等待审核：重查状态，已通过则直接进入（不用关闭重开）
  async checkStatus() {
    try {
      const user = await call('login');
      if (user && user.pending) return;   // 仍在审核中，保持等待页
      if (user && (user.needSetup || user.removed)) {
        this.setData({ view: user.needSetup ? 'login' : 'removed', removedName: user.name || '' });
        return;
      }
      app.globalData.user = user;
      app.globalData.isOwner = user.role === 'owner';
      wx.showToast({ title: '审核已通过，欢迎加入！', icon: 'success' });
      wx.switchTab({ url: '/pages/home/home' });
    } catch (e) { /* 静默重试 */ }
  },

  goSetup() { wx.navigateTo({ url: '/pages/setup/setup' }); }
});
