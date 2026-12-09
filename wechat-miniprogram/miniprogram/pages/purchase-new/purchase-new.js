// v3.19.7 新建采购单：商品只能从已建档商品中搜索选择（与入库一致），新品先去建档
// 保存走 dashboard.purchaseOrders op=save；返回后采购 Tab 在 onShow 自动刷新
const { call, fen2yuan } = require('../../utils/cloud.js');

Page({
  data: {
    canEdit: false,
    saving: false,
    suppliers: [],
    supplierIndex: -1,
    supplierName: '',
    rows: [
      { goodsId: '', name: '', qty: '', price: '', searchKw: '', searchList: [] }
    ],
    eta: '',            // 预计到货日 YYYY-MM-DD
    note: '',
    freightYuan: '',    // v3.19.17 运费（元），不填按 0 记录
    trackingNos: [],    // v3.19.17 快递单号列表 [{no}]，支持扫码/手动，多批次分单登记
    totalQty: 0,
    totalAmountYuan: '0.00'
  },

  onLoad() {
    const app = getApp();
    const u = (app.globalData && app.globalData.user) || {};
    const canEdit = u.role === 'owner' || u.role === 'manager';
    this.setData({ canEdit, eta: this.defaultEta() });
    if (!canEdit) {
      wx.showModal({ title: '无权限', content: '新建采购单仅店长/值班管理可用', showCancel: false });
    }
    this.loadSuppliers();
    this.loadGoods();
  },

  // v3.19.8 建档返回后自动绑定新档案到待选行
  onShow() {
    if (this.data.goods) this._maybeBindNewGoods();
  },

  // 默认到货日：7 天后
  defaultEta() {
    const d = new Date(Date.now() + 7 * 86400000);
    const p = n => (n < 10 ? '0' + n : '' + n);
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  },

  async loadSuppliers() {
    try {
      const list = await call('supplier', { action: 'list' });
      this.setData({ suppliers: list || [] });
    } catch (e) { /* toast */ }
  },

  // v3.19.7 拉已建档商品（搜索选择数据源）
  async loadGoods() {
    try {
      const res = await call('inventory', { action: 'list' });
      const list = res.list || [];
      const canPrice = !!res.canPrice;
      list.forEach(g => {
        const head = g.version ? g.name + '(' + g.version + ')' : g.name;
        g.displayName = [head, g.spec].filter(Boolean).join(' ');
        if (canPrice && g.costPrice !== undefined) g.costPriceYuan = fen2yuan(g.costPrice);
      });
      this.setData({ goods: list, canPrice });
    } catch (e) { /* 数据源失败时只能看已有行 */ }
  },

  // 搜索候选：名称/规格/型号/条码/品牌模糊匹配（与入库页同口径）
  onRowSearch(e) {
    const i = Number(e.currentTarget.dataset.idx);
    const kw = (e.detail.value || '').trim();
    const rows = this.data.rows.slice();
    rows[i] = Object.assign({}, rows[i], { searchKw: e.detail.value, searchList: this.filterGoods(kw) });
    this.setData({ rows });
  },
  filterGoods(kw) {
    if (!kw) return [];
    const k = kw.toLowerCase();
    return (this.data.goods || []).filter(g =>
      [g.displayName, g.name, g.spec, g.model, g.barcode, g.brand]
        .some(f => f && String(f).toLowerCase().includes(k))
    ).slice(0, 20);
  },
  // 点选候选：绑定档案，带出建档进价
  tapRowItem(e) {
    const i = Number(e.currentTarget.dataset.rowIdx);
    const id = e.currentTarget.dataset.id;
    const g = (this.data.goods || []).find(x => x._id === id);
    if (!g) return;
    const rows = this.data.rows.slice();
    rows[i] = Object.assign({}, rows[i], {
      goodsId: g._id,
      name: g.displayName || g.name,
      searchKw: '',
      searchList: [],
      price: rows[i].price || (g.costPriceYuan !== undefined ? g.costPriceYuan : '')
    });
    this.setData(this.recalc(rows));
  },
  // 清除已选（重新选）
  clearRowGoods(e) {
    const i = Number(e.currentTarget.dataset.idx);
    const rows = this.data.rows.slice();
    rows[i] = Object.assign({}, rows[i], { goodsId: '', name: '', searchKw: '', searchList: [] });
    this.setData(this.recalc(rows));
  },
  // 新增商品建档：带采购名+进价预填，返回后自动绑定新档案（v3.19.8）
  goGoodsAdd(e) {
    const i = Number(e && e.currentTarget && e.currentTarget.dataset.idx);
    const row = !isNaN(i) ? this.data.rows[i] : this.data.rows.find(r => !r.goodsId);
    if (row) this._pnBindName = row.name || '';
    const q = row && row.name ? '?prefillName=' + encodeURIComponent(row.name) + '&prefillCost=' + encodeURIComponent(row.price || '') : '';
    wx.navigateTo({ url: '/pages/goods/goods' + q });
  },
  async _maybeBindNewGoods() {
    const g = getApp().globalData.lastCreatedGoods;
    if (!g) return;
    delete getApp().globalData.lastCreatedGoods;
    await this.loadGoods();
    const hit = (this.data.goods || []).find(x => (g._id && x._id === g._id) || (!g._id && (x.name === g.name || (x.displayName || '').indexOf(g.name) === 0)));
    if (!hit) return;
    const i = this.data.rows.findIndex(r => !r.goodsId && (!this._pnBindName || r.name === this._pnBindName));
    const idx = i >= 0 ? i : 0;
    const rows = this.data.rows.slice();
    rows[idx] = Object.assign({}, rows[idx], {
      goodsId: hit._id, name: hit.displayName || hit.name,
      price: rows[idx].price || (hit.costPriceYuan !== undefined ? hit.costPriceYuan : ''),
      searchKw: '', searchList: []
    });
    this.setData(this.recalc(rows));
    wx.showToast({ title: '已自动绑定新建档商品', icon: 'success' });
  },

  recalc(rows) {
    // 每行小计与合计统一在 JS 里算（分），避免 WXML 浮点乘法出现长小数
    const rs = rows.map(r => Object.assign({}, r, {
      sub: fen2yuan((Math.round(Number(r.price)) || 0) * 100 * (Math.round(Number(r.qty)) || 0))
    }));
    const totalQty = rs.reduce((s, r) => s + (Math.round(Number(r.qty)) || 0), 0);
    const totalFen = rs.reduce((s, r) => s + (Math.round(Number(r.price)) || 0) * 100 * (Math.round(Number(r.qty)) || 0), 0);
    // v3.19.17 含运费合计
    const freightFen = Math.round(Number(this.data.freightYuan) * 100) || 0;
    return {
      rows: rs, totalQty, totalAmountYuan: fen2yuan(totalFen),
      freightYuan2: fen2yuan(Math.max(0, freightFen)),
      grandTotalYuan: fen2yuan(totalFen + Math.max(0, freightFen))
    };
  },

  onRow(e) {
    const i = Number(e.currentTarget.dataset.idx);
    const fld = e.currentTarget.dataset.fld;
    const rows = this.data.rows.slice();
    rows[i] = Object.assign({}, rows[i], { [fld]: e.detail.value });
    this.setData(this.recalc(rows));
  },
  addRow() {
    const rows = this.data.rows.concat([{ goodsId: '', name: '', qty: '', price: '', searchKw: '', searchList: [] }]);
    this.setData({ rows });
  },
  rmRow(e) {
    if (this.data.rows.length <= 1) return;
    const i = Number(e.currentTarget.dataset.idx);
    const rows = this.data.rows.filter((_, k) => k !== i);
    this.setData(this.recalc(rows));
  },

  onSupplier(e) {
    const i = Number(e.detail.value);
    const sup = this.data.suppliers[i];
    this.setData({ supplierIndex: i, supplierName: sup ? sup.name : '' });
  },
  onEta(e) { this.setData({ eta: e.detail.value }); },
  onNote(e) { this.setData({ note: e.detail.value }); },

  // ===== v3.19.17 运费 + 快递单号 =====
  onFreight(e) {
    this.setData({ freightYuan: e.detail.value });
    // 运费变化后刷新「含运费合计」
    this.setData(this.recalc(this.data.rows));
  },
  addTrack() {
    if (this.data.trackingNos.length >= 20) return wx.showToast({ title: '最多 20 个快递单号', icon: 'none' });
    this.setData({ trackingNos: this.data.trackingNos.concat([{ no: '' }]) });
  },
  rmTrack(e) {
    const i = Number(e.currentTarget.dataset.idx);
    this.setData({ trackingNos: this.data.trackingNos.filter((_, k) => k !== i) });
  },
  onTrackInput(e) {
    const i = Number(e.currentTarget.dataset.idx);
    this.setData({ [`trackingNos[${i}].no`]: e.detail.value });
  },
  // 扫快递面单条码填入对应单号行（真机可用；开发者工具会弹模拟输入）
  scanTrack(e) {
    const i = Number(e.currentTarget.dataset.idx);
    wx.scanCode({
      success: res => {
        const code = (res.result || '').trim();
        if (!code) return;
        this.setData({ [`trackingNos[${i}].no`]: code });
        wx.showToast({ title: '已录入单号', icon: 'success' });
      }
    });
  },
  // 扫码直接新增一个单号行
  scanTrackNew() {
    if (this.data.trackingNos.length >= 20) return wx.showToast({ title: '最多 20 个快递单号', icon: 'none' });
    wx.scanCode({
      success: res => {
        const code = (res.result || '').trim();
        if (!code) return;
        this.setData({ trackingNos: this.data.trackingNos.concat([{ no: code }]) });
        wx.showToast({ title: '已录入单号', icon: 'success' });
      }
    });
  },

  async submit() {
    if (this.data.saving) return;
    if (!this.data.canEdit) return wx.showToast({ title: '仅店长/值班管理可新建', icon: 'none' });
    const rows = this.data.rows;
    // v3.19.7：必须选已建档商品
    const noPick = rows.find(r => !r.goodsId && (String(r.qty || '').trim() || String(r.price || '').trim()));
    if (noPick) return wx.showToast({ title: '请先搜索选择已建档商品（新品请先建档）', icon: 'none' });
    const items = rows
      .map(r => ({ goodsId: r.goodsId, name: String(r.name || '').trim(), qty: Math.round(Number(r.qty)) || 0, unitCost: Math.round(Number(r.price) || 0) * 100 }))
      .filter(r => r.goodsId && r.qty > 0);
    if (!items.length) return wx.showToast({ title: '请至少填写一行商品（选商品 + 数量）', icon: 'none' });
    if (!this.data.eta) return wx.showToast({ title: '预计到货日必填（到货核对依据）', icon: 'none' });
    this.setData({ saving: true });
    try {
      await call('dashboard', {
        action: 'purchaseOrders', op: 'save',
        items,
        etaDate: this.data.eta,
        supplierId: (this.data.suppliers[this.data.supplierIndex] || {})._id || '',
        supplierName: this.data.supplierName,
        note: this.data.note,
        // v3.19.17 运费（分）与快递单号列表
        freightFen: Math.round(Number(this.data.freightYuan) * 100) || 0,
        trackingNos: this.data.trackingNos.map(t => String(t.no || '').trim()).filter(Boolean),
        // v3.19.26 用户显式填过运费（含 0）或加过单号 = 已登记物流，否则在途时强制补登记
        logisticsTouched: (String(this.data.freightYuan || '').trim() !== '') || this.data.trackingNos.some(t => String(t.no || '').trim() !== '')
      });
      wx.showToast({ title: '已保存，状态在途', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 800);
    } catch (e) {
      this.setData({ saving: false });
    }
  }
});
