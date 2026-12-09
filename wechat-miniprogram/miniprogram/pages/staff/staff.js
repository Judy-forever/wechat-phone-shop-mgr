const { call } = require('../../utils/cloud.js');
const app = getApp();

// v3.10 新增 stockstat（库存状态）
const PERM_LABELS = [
  { key: 'purchase', label: '入库' },
  { key: 'stockcheck', label: '盘点' },
  { key: 'procurement', label: '采购与供应商' },
  { key: 'stockstat', label: '库存状态' },
  { key: 'announce', label: '发公告' }   // v3.14.0
];

// v3.10.2 WXML 模板里写不了 (x||[]).indexOf() 这类复杂表达式（编译报 unexpected token）
// → 在 JS 里预计算每个权限圈的选中态，生成 [{key,label,on}]，模板只做简单取值
function buildChips(perms) {
  const on = {};
  (perms || []).forEach(k => { on[k] = true; });
  return PERM_LABELS.map(p => ({ key: p.key, label: p.label, on: !!on[p.key] }));
}

Page({
  data: {
    staff: [],        // 正式成员 [{ _id, name, staffNo, initial, role, permissions, chips }]
    pending: [],      // 待审核申请
    shop: null,       // 本店信息 { shopId, name, joinCode }
    permLabels: PERM_LABELS,
    roleIndex: {},    // userId -> 0(店员) / 1(值班管理)
    expandedId: ''    // v3.12.1 展开的成员卡（默认全部收起为一行）
  },

  onShow() { this.load(); },

  async load() {
    try {
      const r = await call('staff', { action: 'list' });
      // v3.12 云函数返回 { members, pending, shop }（兼容旧版直接返回数组）
      const members = Array.isArray(r) ? r : (r.members || []);
      const pending = Array.isArray(r) ? [] : (r.pending || []);
      const shop = Array.isArray(r) ? null : (r.shop || null);

      const roleIndex = {};
      members.forEach(u => {
        roleIndex[u._id] = u.role === 'manager' ? 1 : 0;
        u.permissions = u.permissions || [];   // 兼容老数据缺字段
        // v3.12.4 值班管理默认拥有全部权限：胶囊直接渲染为全绿锁定态
        u.chips = roleIndex[u._id] === 1
          ? buildChips(PERM_LABELS.map(p => p.key))
          : buildChips(u.permissions);
        u.initial = (u.name || '员').slice(0, 1);
        // v3.13.4 店长是否修改过详细资料（入口行显示状态徽标）
        u.ownerEdited = !!(u.ownerPhone || u.ownerBirthday || u.ownerAddress || u.ownerNote);
      });
      pending.forEach(u => { u.initial = (u.name || '员').slice(0, 1); });
      // v3.13 店长工号回写 globalData（首次分配后「我的」页立即显示，无需重新登录）
      if (r && r.ownerStaffNo && app.globalData.user) {
        app.globalData.user.staffNo = r.ownerStaffNo;
      }
      this.setData({ staff: members, pending, shop, roleIndex });
    } catch (e) { /* toast */ }
  },

  // v3.12.1 手动刷新（页面数据卡住时不用退出重进）
  refresh() {
    this.load();
    wx.showToast({ title: '已刷新', icon: 'none' });
  },

  // v3.12.1 展开/收起成员设置区（默认收起为一行）
  toggleExpand(e) {
    const uid = e.currentTarget.dataset.uid;
    this.setData({ expandedId: this.data.expandedId === uid ? '' : uid });
  },

  // ===== v3.12 店铺邀请码 =====

  // 创建店铺（取名可重复），拿到邀请码
  createShop() {
    wx.showModal({
      title: '创建店铺',
      editable: true,
      placeholderText: '给店铺取个名字（可与其他店重名）',
      success: async (r) => {
        if (!r.confirm) return;
        const name = (r.content || '').trim();
        if (!name) { wx.showToast({ title: '请输入店铺名称', icon: 'none' }); return; }
        try {
          const shop = await call('staff', { action: 'createShop', name });
          this.setData({ shop });
          wx.showModal({
            title: '创建成功',
            content: '店铺「' + shop.name + '」的邀请码是 ' + shop.joinCode + '，店员注册时输入。请妥善保管，泄露可重置。',
            showCancel: false
          });
        } catch (e) { /* toast */ }
      }
    });
  },

  // 复制邀请码
  copyCode() {
    const code = this.data.shop && this.data.shop.joinCode;
    if (!code) return;
    wx.setClipboardData({ data: code });
  },

  // 重置邀请码（防泄露，旧码立即失效）
  resetCode() {
    wx.showModal({
      title: '重置邀请码',
      content: '重置后旧邀请码立即失效，已加入的成员不受影响。确定重置吗？',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          const res = await call('staff', { action: 'resetJoinCode' });
          this.setData({ 'shop.joinCode': res.joinCode });
          wx.showToast({ title: '已重置', icon: 'success' });
        } catch (e) { /* toast */ }
      }
    });
  },

  // ===== v3.12 待审核 =====

  approve(e) {
    const uid = e.currentTarget.dataset.uid;
    const u = this.data.pending.find(x => x._id === uid);
    if (!u) return;
    wx.showModal({
      title: '通过申请',
      content: '通过 ' + (u.name || '该用户') + ' 的加入申请？通过后为店员角色并分配工号，权限需单独授权。',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await call('staff', { action: 'approveStaff', userId: uid });
          wx.showToast({ title: '已通过', icon: 'success' });
          this.load();
        } catch (e2) { /* toast */ }
      }
    });
  },

  reject(e) {
    const uid = e.currentTarget.dataset.uid;
    const u = this.data.pending.find(x => x._id === uid);
    if (!u) return;
    wx.showModal({
      title: '拒绝申请',
      content: '拒绝 ' + (u.name || '该用户') + ' 的加入申请？拒绝后对方可重新输码申请。',
      confirmText: '拒绝',
      confirmColor: '#e64340',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await call('staff', { action: 'rejectStaff', userId: uid });
          wx.showToast({ title: '已拒绝', icon: 'success' });
          this.load();
        } catch (e2) { /* toast */ }
      }
    });
  },

  onRoleChange(e) {
    const uid = e.currentTarget.dataset.uid;
    this.setData({ [`roleIndex.${uid}`]: Number(e.detail.value) });
  },

  // 勾选/取消某个权限
  togglePerm(e) {
    const { uid, perm } = e.currentTarget.dataset;
    // v3.12.4 值班管理权限胶囊为锁定展示态，不可点
    if (this.data.roleIndex[uid] === 1) {
      wx.showToast({ title: '值班管理默认拥有全部权限', icon: 'none' });
      return;
    }
    const idx = this.data.staff.findIndex(x => x._id === uid);
    if (idx < 0) return;
    const u = this.data.staff[idx];
    // 新建数组再 setData（不原地改），permissions 存真值、chips 供渲染
    const perms = (u.permissions || []).slice();
    const at = perms.indexOf(perm);
    if (at >= 0) perms.splice(at, 1); else perms.push(perm);
    this.setData({
      [`staff[${idx}].permissions`]: perms,
      [`staff[${idx}].chips`]: buildChips(perms)
    });
  },

  // v3.11 移除成员（历史业绩保留在报表，仅移出成员列表）
  removeStaff(e) {
    const uid = e.currentTarget.dataset.uid;
    const u = this.data.staff.find(x => x._id === uid);
    if (!u) return;
    wx.showModal({
      title: '移除成员',
      content: '确定移除 ' + (u.name || '该成员') + ' 吗？移除后其历史业绩仍保留在报表中，对方重新申请加入需你审核。',
      confirmText: '移除',
      confirmColor: '#e64340',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await call('staff', { action: 'removeStaff', userId: uid });
          wx.showToast({ title: '已移除', icon: 'success' });
          this.load();
        } catch (e2) { /* toast */ }
      }
    });
  },

  // v3.13.4 进入成员详细资料页（自动绑定员工填写内容，店长可修改/恢复）
  goStaffProfile(e) {
    wx.navigateTo({ url: '/pages/staffprofile/staffprofile?uid=' + e.currentTarget.dataset.uid });
  },

  // v3.11 成员变动记录（独立页，双端共用）
  goLogs() { wx.navigateTo({ url: '/pages/stafflogs/stafflogs' }); },

  async saveStaff(e) {
    const uid = e.currentTarget.dataset.uid;
    const u = this.data.staff.find(x => x._id === uid);
    if (!u) return;
    const role = this.data.roleIndex[uid] === 1 ? 'manager' : 'staff';
    // v3.12.4 值班管理权限落全量；店员按勾选保存
    const perms = role === 'manager' ? PERM_LABELS.map(p => p.key) : (u.permissions || []);
    try {
      await call('staff', { action: 'setStaff', userId: uid, role, permissions: perms });
      wx.showToast({ title: '已保存', icon: 'success' });
    } catch (e2) { /* toast */ }
  }
});
