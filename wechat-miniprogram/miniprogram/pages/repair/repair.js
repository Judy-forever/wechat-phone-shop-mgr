const { call, fen2yuan, yuan2fen } = require('../../utils/cloud.js');

// 状态机流转映射（与云函数一致）
const NEXT = {
  '待维修': [['维修中', '开始维修']],
  '维修中': [['待取件', '完工待取']],
  '待取件': [['已完成', 'done']]   // 完成取件走结算弹层
};

const pad = n => (n < 10 ? '0' + n : '' + n);

Page({
  data: {
    model: '', imei: '', fault: '', price: '', phone: '',
    promiseDate: '', promiseTime: '', promiseText: '',   // v1.8 精确预约
    list: [], expanded: -1,
    listOpen: true,   // v3.18.46 整块「维修工单」列表可折叠（标题点击切换）
    goods: [],                 // 非串码配件（完工结算用）
    showDone: false, doneId: '',
    partIndex: -1, partQty: '1', partPrice: '', laborFee: '',
    partsList: [],
    // v3.18.22/v3.18.23 配件搜索式选择 + 全部列表三级滚轮
    partSearchKw: '', partSearchList: [],
    partPickerCols: [[], [], []],
    partPickerIdx: [0, 0, 0],
    // 取消弹层
    showCancel: false, cancelId: '', cancelFee: '', cancelReason: '',
    isOwner: false,
    myOpenid: '', myName: ''   // v3.18.21 当前登录人（判断能否操作工单）
  },

  onShow() {
    const app = getApp();
    this.setData({
      isOwner: app.globalData.user.role === 'owner',
      myOpenid: app.globalData.user.openid || '',
      myName: app.globalData.user.name || ''
    });
    this.loadList(); this.loadParts();
  },

  onInput(e) { this.setData({ [e.currentTarget.dataset.k]: e.detail.value }); },

  // v1.8 预约取件：日期 + 时间选择器
  onPromiseDate(e) { this.setData({ promiseDate: e.detail.value }); },
  onPromiseTime(e) { this.setData({ promiseTime: e.detail.value }); },

  async loadParts() {
    try {
      const res = await call('goods', { action: 'list' });
      const goods = (res || []).filter(g => !g.isSerial);
      this.setData({ goods });
      this.buildPartPickTree(goods);   // v3.18.23 构建全部列表滚轮
    } catch (e) { /* toast */ }
  },

  // ===== v3.18.23 配件全部列表三级滚轮（分类→型号→规格，逻辑同入库页）=====
  buildPartPickTree(list) {
    const catMap = {};
    list.forEach(g => {
      const cat = g.category || '未分类';
      if (!catMap[cat]) catMap[cat] = {};
      // 同款（SPU）按名称+版本归组，散件按自身显示名
      const label = g.spuId
        ? `${g.name}${g.version ? '(' + g.version + ')' : ''}`
        : (g.displayName || g.name);
      if (!catMap[cat][label]) catMap[cat][label] = [];
      catMap[cat][label].push(g);
    });
    const CAT_ORDER = ['手机', '平板', '二手', '配件', '周边'];
    const cats = Object.keys(catMap).sort((a, b) => {
      const ia = CAT_ORDER.indexOf(a), ib = CAT_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    this.partPickTree = cats.map(cat => ({
      cat,
      labels: Object.keys(catMap[cat]),
      groups: Object.keys(catMap[cat]).map(l => catMap[cat][l])
    }));
    this.refreshPartPickerCols();
  },
  refreshPartPickerCols() {
    const tree = this.partPickTree || [];
    const idx = this.data.partPickerIdx;
    const cat = tree[idx[0]] || { labels: [], groups: [] };
    const group = cat.groups[idx[1]] || [];
    this.setData({
      partPickerCols: [
        tree.map(t => t.cat),
        cat.labels,
        group.map(g => g.spec || '默认规格')
      ]
    });
  },
  onPartPickCol(e) {
    const { column, value } = e.detail;
    const idx = [...this.data.partPickerIdx];
    idx[column] = value;
    if (column === 0) { idx[1] = 0; idx[2] = 0; }
    if (column === 1) { idx[2] = 0; }
    this.setData({ partPickerIdx: idx });
    this.refreshPartPickerCols();
  },
  onPartPickGoods(e) {
    const [ci, gi, si] = e.detail.value;
    const cat = (this.partPickTree || [])[ci];
    const g = ((cat || {}).groups[gi] || [])[si];
    if (!g) return;
    const idx = this.data.goods.findIndex(x => x._id === g._id);
    if (idx < 0) return;
    // 滚轮确认：定位到具体 SKU 并带出该规格售价，同步搜索式选中态
    this.setData({
      partIndex: idx,
      partPrice: fen2yuan(g.salePrice || 0),
      partSearchKw: '', partSearchList: [],
      partPickerIdx: [ci, gi, si]
    });
  },

  async submit() {
    if (!this.data.model && !this.data.imei) return wx.showToast({ title: '请填机型或串码', icon: 'none' });
    let promiseAt = 0;
    if (this.data.promiseDate) {
      const t = this.data.promiseTime || '23:59';
      promiseAt = new Date(this.data.promiseDate + 'T' + t + ':00').getTime();
    }
    try {
      await call('repair', {
        action: 'create', model: this.data.model, imei: this.data.imei.trim(),
        fault: this.data.fault, estimatePrice: this.data.price,
        customerPhone: this.data.phone,
        promiseAt, promiseText: this.data.promiseText
      });
      wx.showToast({ title: '接单成功', icon: 'success' });
      this.setData({ model: '', imei: '', fault: '', price: '', phone: '', promiseDate: '', promiseTime: '', promiseText: '' });
      this.loadList();
    } catch (e) { /* toast */ }
  },

  // 普通流转（开始维修 / 完工待取）
  async nextStep(e) {
    const { id, next } = e.currentTarget.dataset;
    try {
      await call('repair', { action: 'update', id, nextStatus: next });
      wx.showToast({ title: '已更新', icon: 'success' });
      this.loadList();
    } catch (e) { /* toast */ }
  },

  // 展开/收起单条工单详情
  toggleDetail(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    this.setData({ expanded: this.data.expanded === idx ? -1 : idx });
  },

  // v3.18.46 展开/收起整个「维修工单」列表卡片（不影响上面的开单表单）
  toggleList() {
    this.setData({ listOpen: !this.data.listOpen });
  },

  // ===== 取消工单弹层（可计费用，如检测费/已用材料费）=====
  openCancel(e) {
    this.setData({ showCancel: true, cancelId: e.currentTarget.dataset.id, cancelFee: '', cancelReason: '' });
  },
  cancelCancel() { this.setData({ showCancel: false }); },
  onCancelFee(e) { this.setData({ cancelFee: e.detail.value }); },
  onCancelReason(e) { this.setData({ cancelReason: e.detail.value }); },

  async confirmCancel() {
    const fee = yuan2fen(this.data.cancelFee || '0');
    const ok = await new Promise(resolve => {
      wx.showModal({
        title: '确认取消工单',
        content: Number(this.data.cancelFee || 0) > 0
          ? `将按取消工单结算 ¥${this.data.cancelFee}（计入维修收费），确认？`
          : '确认取消该工单？取消后不可恢复。',
        confirmText: '确认',
        success: r => resolve(r.confirm)
      });
    });
    if (!ok) return;
    try {
      await call('repair', {
        action: 'update', id: this.data.cancelId, nextStatus: '已取消',
        cancelFee: fee, cancelReason: this.data.cancelReason
      });
      wx.showToast({ title: '已取消', icon: 'success' });
      this.setData({ showCancel: false });
      this.loadList();
    } catch (e) { /* toast */ }
  },

  // 删除已取消工单（仅店长）
  async removeOrder(e) {
    const ok = await new Promise(resolve => {
      wx.showModal({
        title: '删除工单', content: '删除后不可恢复，确认？',
        confirmText: '删除', success: r => resolve(r.confirm)
      });
    });
    if (!ok) return;
    try {
      await call('repair', { action: 'remove', id: e.currentTarget.dataset.id });
      wx.showToast({ title: '已删除', icon: 'success' });
      this.loadList();
    } catch (e) { /* toast */ }
  },

  // ===== 完工结算弹层（配件 + 人工费 + 业绩归属）=====
  openDone(e) {
    this.setData({ showDone: true, doneId: e.currentTarget.dataset.id, partIndex: -1, partQty: '1', partPrice: '', laborFee: '', partsList: [], partSearchKw: '', partSearchList: [], partPickerIdx: [0, 0, 0] });
    this.refreshPartPickerCols();
  },
  cancelDone() { this.setData({ showDone: false }); },

  // ===== v3.18.22 配件搜索式选择（参考入库页，名称/规格/型号/条码/品牌模糊匹配，大小写不敏感）=====
  onPartSearch(e) {
    const kw = (e.detail.value || '').trim();
    this.setData({ partSearchKw: e.detail.value, partSearchList: this.filterParts(kw) });
  },
  filterParts(kw) {
    if (!kw) return [];
    const k = kw.toLowerCase();
    // displayName 已含「名称(版本) 规格」，直接匹配即可区分具体规格
    return this.data.goods.filter(g =>
      [g.displayName, g.name, g.spec, g.model, g.barcode, g.brand]
        .some(f => f && String(f).toLowerCase().includes(k))
    ).slice(0, 20);
  },
  tapPartItem(e) {
    const id = e.currentTarget.dataset.id;
    const idx = this.data.goods.findIndex(x => x._id === id);
    if (idx < 0) return;
    const g = this.data.goods[idx];
    // 点选候选即带出该规格的建档售价，并清空候选列表
    this.setData({
      partIndex: idx,
      partPrice: fen2yuan(g.salePrice || 0),
      partSearchKw: '', partSearchList: []
    });
  },
  onPartQty(e) { this.setData({ partQty: e.detail.value }); },
  onPartPrice(e) { this.setData({ partPrice: e.detail.value }); },
  onLabor(e) { this.setData({ laborFee: e.detail.value }); },

  addPart() {
    const g = this.data.goods[this.data.partIndex];
    if (!g) return wx.showToast({ title: '请先搜索并选择配件', icon: 'none' });
    const qty = Math.max(Number(this.data.partQty) || 1, 1);
    const price = yuan2fen(this.data.partPrice || '0');
    // v3.18.22 存 displayName（含规格），工单详情里不再只显示大类
    const partsList = this.data.partsList.concat({ goodsId: g._id, name: g.displayName || g.name, qty, price, priceYuan: fen2yuan(price) });
    this.setData({ partsList, partIndex: -1, partSearchKw: '', partSearchList: [], partQty: '1', partPrice: '' });
  },
  removePart(e) {
    const i = Number(e.currentTarget.dataset.i);
    this.setData({ partsList: this.data.partsList.filter((_, idx) => idx !== i) });
  },

  async confirmDone() {
    const parts = this.data.partsList.map(p => ({ goodsId: p.goodsId, qty: p.qty, price: p.price }));
    try {
      await call('repair', {
        action: 'update', id: this.data.doneId, nextStatus: '已完成',
        laborFee: yuan2fen(this.data.laborFee || '0'), parts
      });
      wx.showToast({ title: '完工结算成功', icon: 'success' });
      this.setData({ showDone: false });
      this.loadList();
    } catch (e) { /* toast */ }
  },

  async loadList() {
    try {
      const list = await call('repair', { action: 'list' });
      const now = new Date();
      list.forEach(r => {
        r.next = (NEXT[r.status] || []).map(n => n[1] === 'done' ? [n[0], n[1], true] : [n[0], n[1], false]);
        r.parts = r.parts || [];
        r.parts.forEach(p => { p.priceYuan = fen2yuan(p.price); });
        r.laborYuan = fen2yuan(r.laborFee);
        r.totalYuan = fen2yuan(r.totalFee);
        r.cancelFeeYuan = fen2yuan(r.cancelFee || 0);
        r.profitYuan = r.profit != null ? fen2yuan(r.profit) : null;
        // v3.18.21 只有接单人和老板能操作工单，其他员工只读
        r.canOp = this.data.isOwner || (r.acceptorOpenid && r.acceptorOpenid === this.data.myOpenid);
        // 收件时间
        const rc = r.receiveTime ? new Date(r.receiveTime) : (r.createTime ? new Date(r.createTime) : null);
        r.receiveText = rc ? `${pad(rc.getMonth() + 1)}-${pad(rc.getDate())} ${pad(rc.getHours())}:${pad(rc.getMinutes())}` : '';
        // 预约取件时间（精确到分）
        if (r.promiseAt) {
          const p = new Date(r.promiseAt);
          r.promiseShow = `${p.getMonth() + 1}月${p.getDate()}日 ${pad(p.getHours())}:${pad(p.getMinutes())}`;
        } else if (r.promiseText) {
          r.promiseShow = r.promiseText;
        } else {
          r.promiseShow = '';
        }
      });
      // 排序：未完结在前，超期置顶；已完结/已取消按收件时间倒序
      const rank = s => (s === '已取消' || s === '已完成') ? 2 : 1;
      list.sort((a, b) => (rank(a.status) - rank(b.status)) || ((b.overdue ? 1 : 0) - (a.overdue ? 1 : 0)));
      this.setData({ list, expanded: -1 });
    } catch (e) { /* toast */ }
  }
});
