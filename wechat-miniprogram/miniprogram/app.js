// app.js —— 微信云开发原生壳入口
App({
  globalData: {
    user: null,        // 当前登录用户 { _id, openid, role, name, permissions }
    shopId: null,      // 门店 id
    isOwner: false     // 是否店主
  },

  onLaunch() {
    if (!wx.cloud) {
      console.error('请使用 2.2.3 以上基础库以使用云能力');
      return;
    }
    wx.cloud.init({
      // env: '你的云开发环境ID',  // 首次导入后请填入你的云环境 ID
      traceUser: true
    });
  },

  // ===== v3.15.1 新消息提醒（App 打开期间有效）=====
  // v3.17.3 轮询提速到 3s：与红点/聊天页同节奏，红点、声音、消息同步到达
  onShow() {
    this._prevLastId = null;
    this._prevUnread = null;
    this._remindTimer = setInterval(() => this.checkRemind(), 3000);
  },

  onHide() {
    if (this._remindTimer) { clearInterval(this._remindTimer); this._remindTimer = null; }
  },

  checkRemind() {
    if (!this.globalData.user) return;
    // 正在看聊天页时不提醒（消息就在眼前，且聊天页会自动标记已读）
    const pages = getCurrentPages();
    const route = pages.length ? pages[pages.length - 1].route : '';
    if (route === 'pages/chat/chat') { this._prevLastId = null; this._prevUnread = null; return; }
    wx.cloud.callFunction({ name: 'chat', data: { action: 'unread' } })
      .then(res => this.handleUnread((res.result && res.result.data) || {}))
      .catch(() => {});
  },

  // v3.17.2 未读结果统一处理（全局轮询与「我的」页红点刷新共用，状态共享自动去重）：
  // 新云函数返回 lastId → 每条新消息响一次；旧云函数（无 lastId）退回「未读上涨」判断
  handleUnread(r) {
    const lastId = r.lastId || '';
    const unread = r.unread || 0;
    const prevId = this._prevLastId;
    const prevUnread = this._prevUnread;
    this._prevLastId = lastId;
    this._prevUnread = unread;
    if (r.remind === 'off') return;
    // 首轮只记录基准，不响
    if (prevId === null || prevId === undefined) return;
    const isNew = lastId ? (lastId !== prevId) : (unread > prevUnread && unread > 0);
    if (isNew) {
      const { notify } = require('./utils/remind.js');
      notify(r.remind, r.sound);
    }
  },

  // 权限判断：owner 全权；manager 默认含库存类权限；staff 按店长授权（permissions）
  can(perm) {
    const u = this.globalData.user;
    if (!u) return false;
    if (u.role === 'owner') return true;
    // v3.10 值班管理默认也含「库存状态」
    if (u.role === 'manager') return ['purchase', 'stockcheck', 'procurement', 'stockstat'].includes(perm);
    return (u.permissions || []).includes(perm);
  },

  // 进价可见性：店长/值班管理，或被授权入库/盘点/供应商权限的店员
  // v3.10 注意：仅授权「库存状态」的店员不开放进价（库存状态卡只用售价口径）
  canViewPrice() {
    const u = this.globalData.user;
    if (!u) return false;
    if (u.role === 'owner' || u.role === 'manager') return true;
    return ['purchase', 'stockcheck', 'procurement']
      .some(p => (u.permissions || []).includes(p));
  },

  // 登录态检查：未登录跳登录页
  checkLogin() {
    return new Promise((resolve) => {
      if (this.globalData.user) return resolve(this.globalData.user);
      wx.navigateTo({ url: '/pages/login/login' });
      resolve(null);
    });
  }
});
