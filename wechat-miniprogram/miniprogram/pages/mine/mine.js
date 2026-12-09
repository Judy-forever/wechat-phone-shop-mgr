const { call } = require('../../utils/cloud.js');
const app = getApp();

// 角色文案（v1.6 三角色）
const ROLE_TEXT = { owner: '店长', manager: '值班管理', staff: '店员' };

Page({
  data: {
    user: null,
    isOwner: false,
    roleText: '店员',
    staffNo: '',      // v3.12.4 工号（店员/值班管理可见）
    nickname: '',
    avatarUrl: '',
    chatUnread: 0     // v3.15.0 工作交接群聊未读数（红点）
  },

  onShow() {
    this.loadUser();
    // v3.17.0 未读红点实时刷新；v3.17.3 提速到 3s 与全局提醒同节奏
    this.refreshUnread();
    this._unreadTimer = setInterval(() => this.refreshUnread(), 3000);
  },

  onHide() {
    if (this._unreadTimer) { clearInterval(this._unreadTimer); this._unreadTimer = null; }
  },

  onUnload() {
    if (this._unreadTimer) { clearInterval(this._unreadTimer); this._unreadTimer = null; }
  },

  // v3.15.0→v3.17.2 未读红点（免打扰时云端直接返回 0）
  // 红点与提示音同源同时：刷红点的结果直接喂给全局提醒判断，红点亮起的同一刻响声
  refreshUnread() {
    const { call } = require('../../utils/cloud.js');
    call('chat', { action: 'unread' })
      .then(r => {
        this.setData({ chatUnread: (r && r.unread) || 0 });
        const a = getApp();
        if (a && a.handleUnread) a.handleUnread(r || {});
      })
      .catch(() => {});
  },

  loadUser() {
    const user = app.globalData.user;
    this.setData({
      user,
      isOwner: !!(user && user.role === 'owner'),
      roleText: ROLE_TEXT[(user && user.role) || 'staff'],
      staffNo: (user && user.staffNo) || '',
      nickname: (user && user.name) || '',
      avatarUrl: (user && user.avatarUrl) || ''
    });
  },

  // v3.12.6 点顶部个人信息卡 → 进入「个人信息」页（微信「我」页交互：资料在那里编辑）
  goProfile() {
    wx.navigateTo({ url: '/pages/profile/profile' });
  },

  // v3.13 工作交接群聊（全店成员共用）
  goChat() { wx.navigateTo({ url: '/pages/chat/chat' }); },

  // v3.14.0 店铺资料库（群文件，全店共享）
  goChatFiles() { wx.navigateTo({ url: '/pages/chatfiles/chatfiles' }); },

  goGoods() { wx.navigateTo({ url: '/pages/goods/goods' }); },

  // 员工与权限：店长进管理页，其他角色看说明
  tapStaff() {
    if (this.data.isOwner) {
      wx.navigateTo({ url: '/pages/staff/staff' });
    } else {
      wx.showModal({
        title: '员工与权限',
        content: '仅店长可设置角色与权限。角色说明：值班管理默认拥有入库/盘点/供应商管理；店员仅可开单与查看售价，可由店长单独授权入库、盘点、供应商管理。',
        showCancel: false
      });
    }
  },

  // v3.11 成员变动记录（店员/值班管理入口；店长走员工管理页）
  goMyLogs() { wx.navigateTo({ url: '/pages/stafflogs/stafflogs' }); },

  // v3.11 店员主动退出店铺（历史业绩保留；退出后可从登录页重新加入）
  leaveShop() {
    wx.showModal({
      title: '退出店铺',
      content: '确定退出店铺吗？退出后你的历史业绩仍保留在店铺报表中，重新加入后为店员角色，权限需店长重新授权。',
      confirmText: '退出',
      confirmColor: '#e64340',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await call('staff', { action: 'leave' });
          app.globalData.user = null;
          app.globalData.isOwner = false;
          wx.showToast({ title: '已退出', icon: 'success' });
          setTimeout(() => wx.reLaunch({ url: '/pages/login/login' }), 600);
        } catch (e2) { /* toast */ }
      }
    });
  },

  about() {
    wx.showModal({
      title: '关于',
      content: '手机门店管家 · 微信云开发原生壳。依据 PRD V1.0 实现，用于验证业务流程，生产上线请结合研发/合规/法务评审。',
      showCancel: false
    });
  }
});
