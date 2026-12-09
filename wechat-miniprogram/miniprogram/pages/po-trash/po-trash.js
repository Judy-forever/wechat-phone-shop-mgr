// v3.19.41 采购回收站：店长查看已软删除的采购单，按删除日期折叠，可恢复
const { call, fen2yuan } = require('../../utils/cloud.js');

Page({
  data: {
    list: [], groups: [], loading: true,
    isOwner: false, restoring: false, loadErr: ''
  },

  onLoad() {
    // v3.19.43 不再用本地 globalData.user.role 拦截并自动返回：
    // 该值在页面直开/重编译时序下可能尚未就绪，会误判导致「页面一闪就退、像打不开」。
    // 改为照常载入，由云端 deletedList 做 owner 鉴权；无权限时在页内显示提示，不自动退出。
    const u = (getApp().globalData && getApp().globalData.user) || {};
    this.setData({ isOwner: u.role === 'owner' });
    // 实际载入交给 onShow（每次进入/返回都会触发），避免与 onLoad 重复请求
  },

  onShow() {
    this.load();
  },

  async load() {
    this.setData({ loading: true, loadErr: '' });
    try {
      const d = await call('dashboard', { action: 'purchaseOrders', op: 'deletedList' });
      const list = (d.list || []).map(x => Object.assign({}, x, { amountYuan: fen2yuan(x.amount) }));
      // 按删除日期分组、倒序、默认收起（遵循全局 UI 约定：记录按时间折叠）
      const byDate = {};
      list.forEach(x => { (byDate[x.deleteTime || '未标日期'] = byDate[x.deleteTime || '未标日期'] || []).push(x); });
      const keys = Object.keys(byDate).sort((a, b) => b.localeCompare(a));
      const oldOpen = {};
      (this.data.groups || []).forEach(g => { if (g.open) oldOpen[g.date] = true; });
      const groups = keys.map(k => ({
        date: k, count: byDate[k].length, list: byDate[k],
        open: oldOpen[k] === true
      }));
      this.setData({ list, groups, loading: false });
    } catch (e) {
      // v3.19.43 显示可诊断的错误，而不是空白页
      const m = (e && e.message) || '';
      let tip = '载入失败：' + (m || '请检查网络后重试');
      if (m.includes('未知操作')) tip = '云端尚无删除记录接口，请重新部署 dashboard 云函数后重试';
      else if (m.includes('仅店长')) tip = '仅店长可查看回收站';
      this.setData({ loading: false, loadErr: tip });
    }
  },

  toggleGroup(e) {
    const d = e.currentTarget.dataset.d;
    const groups = (this.data.groups || []).map(g =>
      g.date === d ? Object.assign({}, g, { open: !g.open }) : g);
    this.setData({ groups });
  },

  async restoreOne(e) {
    if (this.data.restoring) return;
    const id = e.currentTarget.dataset.id;
    const ok = await new Promise(resolve => {
      wx.showModal({ title: '恢复采购单', content: '恢复后该采购单回到采购列表，是否继续？', success: r => resolve(r.confirm) });
    });
    if (!ok) return;
    this.setData({ restoring: true });
    try {
      await call('dashboard', { action: 'purchaseOrders', op: 'restore', ids: [id] });
      wx.showToast({ title: '已恢复', icon: 'success' });
      this.setData({ restoring: false });
      this.load();
    } catch (err) {
      this.setData({ restoring: false });
    }
  }
});
