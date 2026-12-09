// v3.18.3 查找聊天内容（微信同款）：主页=「快速搜索聊天内容」文字网格（群成员/日期/文件/图片与视频）
// + 关键词搜索；群成员→成员列表→点成员看 TA 的消息
const { call } = require('../../utils/cloud.js');

const CAT_ICON = { pdf: '📕', word: '📘', excel: '📗', ppt: '📙', zip: '🗜', txt: '📄', image: '🖼', other: '📎' };

Page({
  data: {
    mode: 'main',      // main 主页 / kw 关键词 / files 文件 / images 图片与视频 / members 成员 / member 某成员消息 / days 天列表 / day 某天消息
    kw: '',
    searching: false,
    results: [],       // kw / member
    memberLabel: '',   // member 模式标题
    files: [],         // files
    images: [],        // images
    members: [],       // members
    days: [],          // days
    dayLabel: '',
    dayMsgs: []        // day
  },

  onKw(e) { this.setData({ kw: e.detail.value }); },

  // 关键词搜索
  async doSearch() {
    const kw = (this.data.kw || '').trim();
    if (!kw) { wx.showToast({ title: '请输入关键词', icon: 'none' }); return; }
    this.setData({ searching: true });
    try {
      const r = await call('chat', { action: 'search', kw });
      this.setData({ results: r || [], mode: 'kw' });
    } catch (e) { /* toast */ }
    this.setData({ searching: false });
  },

  // 群成员列表（微信同款：点成员看 TA 的聊天记录）
  goMembers() {
    this.setData({ searching: true });
    call('chat', { action: 'detail' })
      .then(r => this.setData({ members: r.members || [], mode: 'members' }))
      .catch(() => {})
      .then(() => this.setData({ searching: false }));
  },

  goMember(e) {
    const { id, name } = e.currentTarget.dataset;
    this.setData({ searching: true });
    call('chat', { action: 'searchMember', userId: id })
      .then(msgs => this.setData({ results: msgs || [], memberLabel: name, mode: 'member' }))
      .catch(() => {})
      .then(() => this.setData({ searching: false }));
  },

  // 文件往来
  goFiles() {
    this.setData({ searching: true });
    call('chat', { action: 'searchFiles' })
      .then(files => this.setData({ files: (files || []).map(f => ({ ...f, icon: CAT_ICON[f.fileCat] || '📎' })), mode: 'files' }))
      .catch(() => {})
      .then(() => this.setData({ searching: false }));
  },

  // 图片与视频（聊天里的图片消息）
  goImages() {
    this.setData({ searching: true });
    call('chat', { action: 'searchFiles', kind: 'image' })
      .then(list => this.setData({ images: list || [], mode: 'images' }))
      .catch(() => {})
      .then(() => this.setData({ searching: false }));
  },

  goDays() {
    this.setData({ searching: true });
    call('chat', { action: 'searchDays' })
      .then(days => this.setData({ days: days || [], mode: 'days' }))
      .catch(() => {})
      .then(() => this.setData({ searching: false }));
  },

  goDay(e) {
    const { date, label } = e.currentTarget.dataset;
    this.setData({ searching: true });
    call('chat', { action: 'searchDay', date })
      .then(msgs => this.setData({ dayMsgs: msgs || [], dayLabel: label, mode: 'day' }))
      .catch(() => {})
      .then(() => this.setData({ searching: false }));
  },

  backMain() { this.setData({ mode: 'main', results: [] }); },
  backMembers() { this.setData({ mode: 'members' }); }
});
