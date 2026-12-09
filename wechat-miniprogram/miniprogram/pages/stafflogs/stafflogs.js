const { call } = require('../../utils/cloud.js');
const app = getApp();

// v3.11 成员变动记录（双端共用）；v3.12.2 按日期折叠分组 + 批量删除
// 删除只标记自己这一侧不可见（云端按角色写 deletedByOwner / deletedByStaff），事件本身保留
Page({
  data: {
    isOwner: false,
    groups: [],        // [{ dateLabel, dateKey, count, expanded, logs: [{...原字段, checked}] }]
    totalCount: 0,
    selectMode: false, // 批量管理模式
    selectedCount: 0,
    loading: false
  },

  onShow() { this.load(); },

  async load() {
    const user = app.globalData.user || {};
    const isOwner = user.role === 'owner';
    this.setData({ isOwner, loading: true });
    try {
      const logs = await call('staff', { action: isOwner ? 'logs' : 'myLogs' });
      // v3.12.3 修复：buildGroups 返回对象 {groups,selectedCount,totalCount}，之前整对象误塞给 groups
      // 导致页面把对象当数组遍历（组名变成字段名、折叠 index 非法、批量选择全废）
      const r = this.buildGroups(Array.isArray(logs) ? logs : []);
      this.setData({ groups: r.groups, selectedCount: r.selectedCount, totalCount: r.totalCount });
    } catch (e) { /* toast */ }
    this.setData({ loading: false });
  },

  // 按日期分组：今天/昨天/具体日期；默认折叠（今天展开）
  buildGroups(logs) {
    const p2 = n => (n < 10 ? '0' + n : '' + n);
    const d = new Date();
    const today = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
    const yest = new Date(d.getTime() - 24 * 3600 * 1000);
    const yesterday = yest.getFullYear() + '-' + p2(yest.getMonth() + 1) + '-' + p2(yest.getDate());

    const map = {};
    const order = [];
    logs.forEach(l => {
      const key = l.dateStr || '未知';
      if (!map[key]) {
        let label = key;
        if (key === today) label = '今天';
        else if (key === yesterday) label = '昨天';
        else {
          const parts = key.split('-');
          label = parseInt(parts[0], 10) === d.getFullYear()
            ? (parseInt(parts[1], 10) + '月' + parseInt(parts[2], 10) + '日')
            : key;   // 跨年保留完整日期
        }
        map[key] = { dateKey: key, dateLabel: label, count: 0, expanded: key === today, logs: [] };
        order.push(key);
      }
      map[key].count += 1;
      map[key].logs.push({ ...l, checked: false });
    });

    const groups = order.map(k => map[k]);
    const selectedCount = groups.reduce((s, g) => s + g.logs.filter(x => x.checked).length, 0);
    return { groups, selectedCount, totalCount: logs.length };
  },

  // 折叠/展开某个日期组
  toggleGroup(e) {
    const idx = e.currentTarget.dataset.index;
    this.setData({ ['groups[' + idx + '].expanded']: !this.data.groups[idx].expanded });
  },

  // 勾选/取消一条（批量模式）
  toggleItem(e) {
    if (!this.data.selectMode) return;   // 非批量模式下点整行无操作
    const { gidx, idx } = e.currentTarget.dataset;
    const g = this.data.groups[gidx];
    if (!g || !g.logs[idx]) return;
    const val = !g.logs[idx].checked;
    this.setData({
      ['groups[' + gidx + '].logs[' + idx + '].checked']: val,
      selectedCount: this.data.selectedCount + (val ? 1 : -1)
    });
  },

  // 全选/取消全选
  toggleAll() {
    const selectAll = this.data.selectedCount < this.data.totalCount;
    const groups = this.data.groups.map(g => ({
      ...g,
      logs: g.logs.map(l => ({ ...l, checked: selectAll }))
    }));
    const selectedCount = selectAll ? this.data.totalCount : 0;
    this.setData({ groups, selectedCount });
  },

  // 进入/退出批量管理模式
  toggleSelectMode() {
    const selectMode = !this.data.selectMode;
    if (!selectMode) {
      // 退出时清空勾选
      const groups = this.data.groups.map(g => ({
        ...g, logs: g.logs.map(l => ({ ...l, checked: false }))
      }));
      this.setData({ groups, selectedCount: 0 });
    }
    this.setData({ selectMode });
  },

  // 批量删除（二次确认；仅影响自己这一侧显示）
  batchDelete() {
    const n = this.data.selectedCount;
    if (!n) { wx.showToast({ title: '请先勾选记录', icon: 'none' }); return; }
    const sideText = this.data.isOwner ? '店长端' : '店员端';
    wx.showModal({
      title: '批量删除',
      content: '确定删除选中的 ' + n + ' 条记录吗？仅删除' + sideText + '的显示，另一端仍可查看。',
      confirmText: '删除',
      confirmColor: '#e64340',
      success: async (r) => {
        if (!r.confirm) return;
        const ids = [];
        this.data.groups.forEach(g => g.logs.forEach(l => { if (l.checked) ids.push(l._id); }));
        try {
          await call('staff', { action: 'delLogs', logIds: ids });
          wx.showToast({ title: '已删除 ' + ids.length + ' 条', icon: 'success' });
          this.setData({ selectMode: false });
          this.load();
        } catch (e2) { /* toast */ }
      }
    });
  },

  // 单条删除（二次确认）
  delLog(e) {
    const id = e.currentTarget.dataset.id;
    const sideText = this.data.isOwner ? '店长端' : '店员端';
    wx.showModal({
      title: '删除记录',
      content: '确定删除这条记录吗？仅删除' + sideText + '的显示，另一端仍可查看。',
      confirmText: '删除',
      confirmColor: '#e64340',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await call('staff', { action: 'delLog', logId: id });
          wx.showToast({ title: '已删除', icon: 'success' });
          this.load();
        } catch (e2) { /* toast */ }
      }
    });
  }
});
