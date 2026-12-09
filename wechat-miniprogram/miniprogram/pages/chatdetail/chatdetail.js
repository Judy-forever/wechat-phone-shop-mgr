// v3.15.0 聊天详情：成员列表 / 查找聊天记录 / 消息免打扰 / 清空聊天记录
const { call } = require('../../utils/cloud.js');

const ROLE_TEXT = { owner: '店长', manager: '值班管理', staff: '店员' };

Page({
  data: {
    members: [],
    mute: false,
    remind: 'vibrate',   // off / vibrate / sound
    sound: 'a',          // a / b / c
    remindText: { off: '关闭', vibrate: '震动', sound: '声音' },
    searching: false,
    announce: null       // v3.18.0 群公告（微信同款：公告在聊天信息页展示/编辑）
  },

  onShow() { this.load(); },

  async load() {
    try {
      const r = await call('chat', { action: 'detail' });
      this.setData({
        members: (r.members || []).map(m => ({ ...m, roleText: ROLE_TEXT[m.role] || '店员' })),
        mute: !!r.mute,
        remind: r.remind || 'vibrate',
        sound: r.sound || 'a',
        announce: r.announce || null   // v3.18.0 公告随详情下发
      });
    } catch (e) { /* toast */ }
  },

  // v3.18.0 群资料库入口（微信同款「群相册」位置）
  goFiles() { wx.navigateTo({ url: '/pages/chatfiles/chatfiles' }); },

  // v3.18.0 发布/编辑群公告（店长/值班管理/授权店员）
  editAnnounce() {
    const old = (this.data.announce && this.data.announce.text) || '';
    wx.showModal({
      title: '群公告',
      editable: true,
      placeholderText: '如：本周六盘点，请提前整理货架',
      content: old,
      confirmText: '发布',
      success: async (r) => {
        if (!r.confirm) return;
        const text = (r.content || '').trim();
        if (!text) { wx.showToast({ title: '内容不能为空', icon: 'none' }); return; }
        try {
          await call('chat', { action: 'setAnnounce', text });
          wx.showToast({ title: '已发布', icon: 'success' });
          this.load();
        } catch (e) { /* toast */ }
      }
    });
  },

  // v3.18.0 删除群公告
  delAnnounce() {
    wx.showModal({
      title: '删除公告',
      content: '确定删除当前公告吗？删除后成员进入聊天页不再弹出。',
      confirmText: '删除',
      confirmColor: '#e64340',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await call('chat', { action: 'delAnnounce' });
          this.setData({ announce: null });
          wx.showToast({ title: '已删除', icon: 'success' });
        } catch (e) { /* toast */ }
      }
    });
  },

  // v3.16.0 查找聊天内容 → 独立页（微信式：文件/日期/关键词）
  goSearch() { wx.navigateTo({ url: '/pages/chatsearch/chatsearch' }); },

  // v3.17.0 新消息提醒 → 独立页（替代 ActionSheet）
  goRemind() { wx.navigateTo({ url: '/pages/chatremind/chatremind' }); },

  // 消息免打扰（开启后不显示未读红点）
  onMute(e) {
    const mute = e.detail.value;
    call('chat', { action: 'setMute', mute })
      .then(() => this.setData({ mute }))
      .catch(() => this.setData({ mute: !mute }));
  },

  // 清空聊天记录（仅清自己视角，其他人不受影响）
  clearChat() {
    wx.showModal({
      title: '清空聊天记录',
      content: '清空后你将看不到之前的消息（仅影响你自己的界面，其他同事不受影响，且不可恢复）。确定清空吗？',
      confirmText: '清空',
      confirmColor: '#e64340',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await call('chat', { action: 'clearMine' });
          wx.showToast({ title: '已清空', icon: 'success' });
        } catch (e) { /* toast */ }
      }
    });
  }
});
