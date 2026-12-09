const { call, fen2yuan, yuan2fen } = require('../../utils/cloud.js');

Page({
  data: {
    active: 'sales',
    tabs: [
      { key: 'sales', name: '销售', url: '/pages/sales/sales' },
      { key: 'recycle', name: '回收', url: '/pages/recycle/recycle' },
      { key: 'repair', name: '维修', url: '/pages/repair/repair' },
      { key: 'recharge', name: '充值', url: '/pages/recharge/recharge' }
    ],
    keyword: '',
    goods: [],
    // v2.4.5 三级结构：分类（一级）→ SPU 型号（二级）→ 规格 SKU（三级）
    // v3.18.5 分类默认折叠；手机类下再按品牌分一层（品牌 → 型号 → 规格）
    catGroups: [],
    openCats: {},          // 分类折叠状态（默认全部收起）
    openBrands: {},        // 品牌折叠状态，key = 分类|品牌（默认全部收起）
    openSpus: {},
    cart: [],
    cartTotalQty: 0,          // v3.18.5 总件数（同类合并后 cart.length 不再等于件数，淘宝同款按件计）
    showCart: false,          // v2.7 购物车明细弹层（默认收起，底部只留收银条）
    totalYuan: '0.00',
    bargainYuan: '',        // 整单打包价（元，议价，可选）
    showSerial: false,
    serialItem: null,
    imei: ''
  },

  async onShow() {
    await this.loadGoods();
    // v3.18.12 从库存页补货回来：展开该商品所在分类/品牌/型号，并滚动定位到它
    const loc = wx.getStorageSync('locateGoods');
    if (loc && loc.goodsId) {
      wx.removeStorageSync('locateGoods');
      this.locateGoods(loc.goodsId);
    }
  },

  // v3.18.12 定位到指定商品：逐层展开 + 滚动到该行
  locateGoods(goodsId) {
    const g = this.data.goods.find(x => x._id === goodsId);
    if (!g) return;
    const cg = this.data.catGroups.find(c => c.cat === (g.category || '其他'));
    if (!cg) return;
    const openCats = { ...this.data.openCats, [cg.cat]: true };
    const openBrands = { ...this.data.openBrands };
    const openSpus = { ...this.data.openSpus };
    if (cg.showBrands) {
      const bg = cg.brands.find(b =>
        b.spus.some(sp => sp.spuId === g.spuId) || b.singles.some(s => s._id === g._id));
      if (bg) openBrands[bg.key] = true;
    }
    if (g.spuId) openSpus[g.spuId] = true;   // 展开规格层，才能看到并滚动到具体规格行
    this.setData({ openCats, openBrands, openSpus }, () => {
      setTimeout(() => {
        wx.pageScrollTo({ selector: '#g-' + goodsId, duration: 300, offsetTop: -160 });
      }, 120);
    });
  },

  onSearch(e) {
    const kw = e.detail.value;
    this.setData({ keyword: kw });
    // v3.18.7 搜索框没有搜索按钮：清空到空串时立即回到默认列表（原来要先按回车才刷新）
    if (!kw.trim() && this._lastKw) { this._lastKw = ''; this.loadGoods(); return; }
    this._lastKw = kw.trim();
  },
  doSearch() {
    this._lastKw = this.data.keyword.trim();
    // v3.18.11 搜索时才自动展开全部分类和品牌（否则搜到的东西被折叠看不见）；
    // 清空搜索、页面刷新、补货回来都不动展开状态——保留用户手动展开的样子
    if (this._lastKw) this.expandAll();
    this.loadGoods();
  },

  // v3.18.11 展开全部分类与品牌
  expandAll() {
    const openCats = { ...this.data.openCats }, openBrands = { ...this.data.openBrands };
    this.data.catGroups.forEach(cg => {
      openCats[cg.cat] = true;
      if (cg.showBrands) cg.brands.forEach(bg => { openBrands[bg.key] = true; });
    });
    this.setData({ openCats, openBrands });
  },

  // v3.18.7 一键清空搜索词并回到默认列表（微信/淘宝同款小 ✕）
  clearKeyword() {
    this._lastKw = '';
    this.setData({ keyword: '' });
    this.loadGoods();
  },

  async loadGoods() {
    try {
      const list = await call('goods', { action: 'list', keyword: this.data.keyword });
      list.forEach(g => { g.salePriceYuan = fen2yuan(g.salePrice); });
      // v3.18.7 无库存标记：列表行置灰（点击仍给 toast 提示，不会静默）
      const withStock = list.map(g => {
        const avail = g.available || 0;
        return { ...g, soldOut: avail <= 0, lowStock: avail > 0 && avail <= 3 };
      });
      const catGroups = this.buildCatGroups(withStock);
      // v3.18.11 刷新数据不再重置展开状态（之前每次 loadGoods 都把分类收回折叠，
      // 导致搜索完、补货回来列表全折叠）；展开/收起完全跟随用户手动操作，
      // 只在 doSearch 主动搜索时自动展开全部
      this.setData({ goods: withStock, catGroups });
    } catch (e) { /* toast */ }
  },

  // v2.4.5 分类（建档分类）→ SPU 型号 → 规格 SKU 三级结构
  // v3.18.5 手机类下按品牌再叠一层（OPPO/iPhone/vivo…各成一组可折叠），其余分类直接平铺型号
  buildCatGroups(list) {
    const CAT_ORDER = ['手机', '平板', '配件', '周边', '二手'];
    const map = {};
    list.forEach(g => {
      const c = g.category || '其他';
      if (!map[c]) map[c] = { spus: {}, singles: [] };
      if (g.spuId) {
        if (!map[c].spus[g.spuId]) map[c].spus[g.spuId] = { spuId: g.spuId, name: g.name, version: g.version || '', brand: g.brand || '', skus: [] };
        map[c].spus[g.spuId].skus.push(g);
      } else {
        map[c].singles.push(g);
      }
    });
    const cats = Object.keys(map).sort((a, b) => {
      const ia = CAT_ORDER.indexOf(a), ib = CAT_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    return cats.map(cat => {
      const spus = Object.values(map[cat].spus);
      spus.forEach(sp => {
        const ps = sp.skus.map(k => k.salePrice || 0);
        const min = Math.min(...ps), max = Math.max(...ps);
        sp.priceRange = min === max ? fen2yuan(min) : `${fen2yuan(min)}~${fen2yuan(max)}`;
      });
      const count = map[cat].singles.length + spus.reduce((t, sp) => t + sp.skus.length, 0);
      // v3.18.5 手机类：型号按品牌分组（无品牌归「其他品牌」），散件也归入对应品牌组
      if (cat === '手机') {
        const bmap = {}, border = [];
        const put = (b, item, isSpu) => {
          const key = b || '其他品牌';
          if (!bmap[key]) { bmap[key] = { spus: [], singles: [] }; border.push(key); }
          isSpu ? bmap[key].spus.push(item) : bmap[key].singles.push(item);
        };
        spus.forEach(sp => put(sp.brand, sp, true));
        map[cat].singles.forEach(sg => put(sg.brand, sg, false));
        const brands = border.map(b => ({
          brand: b, key: cat + '|' + b,
          count: bmap[b].spus.reduce((t, sp) => t + sp.skus.length, 0) + bmap[b].singles.length,
          spus: bmap[b].spus, singles: bmap[b].singles
        }));
        return { cat, count, showBrands: true, brands, spus, singles: [] };
      }
      // 其余分类：单一伪品牌组，wxml 不渲染品牌行
      return { cat, count, showBrands: false, brands: [{ brand: '', key: cat + '|', count, spus, singles: map[cat].singles }] };
    });
  },

  // v3.18.5 展开/收起一个分类（默认收起）
  toggleCat(e) {
    const cat = e.currentTarget.dataset.cat;
    this.setData({ openCats: { ...this.data.openCats, [cat]: !this.data.openCats[cat] } });
  },

  // v3.18.5 展开/收起一个品牌组（key = 分类|品牌）
  toggleBrand(e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ openBrands: { ...this.data.openBrands, [key]: !this.data.openBrands[key] } });
  },

  // v2.4 展开/收起某个 SPU 的规格列表
  toggleSpu(e) {
    const id = e.currentTarget.dataset.id;
    this.setData({ openSpus: { ...this.data.openSpus, [id]: !this.data.openSpus[id] } });
  },

  // v3.18.9 缺货商品点击 → 直接跳库存页并自动打开该商品的快速补货弹窗（来货补完就能立刻卖）
  goRestock(g) {
    wx.setStorageSync('restockGoods', { goodsId: g._id, from: 'sales' });   // v3.18.12 标记来源，补完/取消回开单页
    wx.switchTab({ url: '/pages/inventory/inventory' });
    wx.showToast({ title: '缺货，请先补货入库', icon: 'none' });
  },

  // 加入购物车：串码商品先弹 IMEI 输入
  // v3.18.7 库存拦截提前到加购时（忙时不再等收款才报「库存不足」逐个删行）
  addGoods(e) {
    const g = e.currentTarget.dataset.g;
    // 串码商品：可用台数 = 在库+回收
    if (g.isSerial) {
      if ((g.available || 0) <= 0) return this.goRestock(g);
      this.setData({ showSerial: true, serialItem: g, imei: '' });
    } else {
      // 非串码：已入车数量 + 1 不能超过可用库存
      const avail = g.available || 0;
      const inCart = this.data.cart
        .filter(it => !it.isSerial && it.goodsId === g._id)
        .reduce((s, it) => s + it.qty, 0);
      if (avail <= 0) return this.goRestock(g);
      if (inCart >= avail) {
        return wx.showToast({ title: `库存只剩 ${avail} 件，已在购物车中`, icon: 'none' });
      }
      this.pushCart({ goodsId: g._id, name: g.displayName || g.name, price: g.salePrice, priceYuan: fen2yuan(g.salePrice), qty: 1, isSerial: false, imei: '', avail });
    }
  },

  onImeiInput(e) { this.setData({ imei: e.detail.value }); },
  cancelSerial() { this.setData({ showSerial: false }); },

  // v3.18.12 扫码录入串码：扫包装盒 IMEI 条码直接填入（免手输，忙时更快）
  async scanSerialImei() {
    try {
      const r = await new Promise((resolve, reject) => {
        wx.scanCode({ scanType: ['barCode', 'qrCode'], success: resolve, fail: reject });
      });
      const code = (r.result || '').trim();
      if (!code) return;
      this.setData({ imei: code });
    } catch (e) { /* 取消扫码不提示 */ }
  },

  confirmSerial() {
    const g = this.data.serialItem;
    const imei = this.data.imei.trim();
    if (!imei) return wx.showToast({ title: '请输入串码', icon: 'none' });
    this.pushCart({ goodsId: g._id, name: g.displayName || g.name, price: g.salePrice, priceYuan: fen2yuan(g.salePrice), qty: 1, isSerial: true, imei });
    this.setData({ showSerial: false });
  },

  // v2.7 购物车明细弹层：默认收成底部收银条，点开半屏明细
  toggleCart() { this.setData({ showCart: !this.data.showCart }); },
  closeCart() { this.setData({ showCart: false }); },
  // v3.18.10 空处理器：挡住弹层内容点击向遮罩冒泡（空字符串 catchtap 不可靠，曾导致点弹层内容被误关）
  noop() {},
  clearCart() {
    if (!this.data.cart.length) return;
    wx.showModal({
      title: '清空购物车', content: '确定清空全部已选商品？', success: (r) => {
        if (r.confirm) { this.setData({ cart: [], bargainYuan: '' }); this.calcTotal(); }
      }
    });
  },

  // v2.7 扫码加购：扫商品包装条码直接加购（串码商品需到列表选规格+录串码）
  async scanAdd() {
    try {
      const r = await new Promise((resolve, reject) => {
        wx.scanCode({ scanType: ['barCode', 'qrCode'], success: resolve, fail: reject });
      });
      const code = (r.result || '').trim();
      if (!code) return;
      const g = this.data.goods.find(x => (x.barcode || '') === code);
      if (!g) return wx.showToast({ title: '未找到条码对应的商品', icon: 'none' });
      if (g.isSerial) {
        // 串码商品不能盲扫：要先选规格并逐台录 IMEI
        return wx.showToast({ title: '串码商品请在列表中选择后录入IMEI', icon: 'none' });
      }
      // v3.18.7 扫码同样做库存拦截（与列表加购口径一致）
      const avail = g.available || 0;
      const inCart = this.data.cart
        .filter(it => !it.isSerial && it.goodsId === g._id)
        .reduce((s, it) => s + it.qty, 0);
      if (avail <= 0 || inCart >= avail) {
        return wx.showToast({ title: avail <= 0 ? `「${g.displayName || g.name}」库存不足` : `库存只剩 ${avail} 件，已在购物车中`, icon: 'none' });
      }
      const exist = this.data.cart.find(it => !it.isSerial && it.goodsId === g._id);
      if (exist) {
        exist.qty += 1;
        this.setData({ cart: this.data.cart });
        this.calcTotal();
        wx.showToast({ title: `${g.displayName || g.name} +1`, icon: 'none' });
      } else {
        this.pushCart({ goodsId: g._id, name: g.displayName || g.name, price: g.salePrice, priceYuan: fen2yuan(g.salePrice), qty: 1, isSerial: false, imei: '', avail });
      }
    } catch (e) { /* 取消扫码 */ }
  },

  // v3.18.5 同类合并入车（淘宝同款）：非串码商品按 goodsId 合并成一行累加数量；
  // 串码商品每台有独立 IMEI，必须一行一台不合并
  pushCart(item) {
    const cart = this.data.cart;
    if (!item.isSerial) {
      const exist = cart.find(it => !it.isSerial && it.goodsId === item.goodsId);
      if (exist) {
        exist.qty += item.qty;
        // 已手动改价的行，继续加购沿用改后的单价
        this.setData({ cart });
        this.calcTotal();
        return;
      }
    }
    this.setData({ cart: cart.concat(item) });
    this.calcTotal();
  },

  // v3.18.5 合并行数量 +1（串码商品不支持）；v3.18.7 不能超过可用库存
  incQty(e) {
    const i = Number(e.currentTarget.dataset.i);
    const it = this.data.cart[i];
    if (!it || it.isSerial) return;
    if (it.avail !== undefined && it.qty + 1 > it.avail) {
      return wx.showToast({ title: `库存只剩 ${it.avail} 件`, icon: 'none' });
    }
    it.qty += 1;
    this.setData({ cart: this.data.cart });
    this.calcTotal();
  },

  // v3.18.5 合并行数量 -1，减到 0 自动移除该行
  decQty(e) {
    const i = Number(e.currentTarget.dataset.i);
    const it = this.data.cart[i];
    if (!it || it.isSerial) return;
    it.qty -= 1;
    if (it.qty <= 0) this.setData({ cart: this.data.cart.filter((_, idx) => idx !== i) });
    else this.setData({ cart: this.data.cart });
    this.calcTotal();
  },

  // v3.19.16 非串码商品数量支持直接输入（仍校验库存上限）；清空/输 0 在失焦时移除该行
  onQtyInput(e) {
    const i = Number(e.currentTarget.dataset.i);
    const cart = this.data.cart;
    const it = cart[i];
    if (!it || it.isSerial) return;
    const raw = e.detail.value;
    if (raw === '') return;   // 正在清空重输，等失焦统一处理
    const n = Math.floor(Number(raw) || 0);
    if (n <= 0) return;
    if (it.avail !== undefined && n > it.avail) {
      return wx.showToast({ title: `库存只剩 ${it.avail} 件`, icon: 'none' });
    }
    it.qty = n;
    this.setData({ cart });
    this.calcTotal();
  },

  // 数量输入框失焦：0/空 = 移除该行；超库存 = 回落到库存；其他 = 规范化整数
  onQtyBlur(e) {
    const i = Number(e.currentTarget.dataset.i);
    const cart = this.data.cart;
    const it = cart[i];
    if (!it || it.isSerial) return;
    const n = Math.floor(Number(e.detail.value) || 0);
    if (n <= 0) {
      this.setData({ cart: cart.filter((_, idx) => idx !== i) });
    } else if (it.avail !== undefined && n > it.avail) {
      it.qty = it.avail;
      wx.showToast({ title: `库存只剩 ${it.avail} 件，已调整`, icon: 'none' });
      this.setData({ cart });
    } else if (it.qty !== n) {
      it.qty = n;
      this.setData({ cart });
    }
    this.calcTotal();
  },

  removeItem(e) {
    const i = e.currentTarget.dataset.i;
    this.setData({ cart: this.data.cart.filter((_, idx) => idx !== i) });
    this.calcTotal();
  },

  // 单商品议价：直接改这一行的成交价（默认带出售价）
  onPriceInput(e) {
    const i = Number(e.currentTarget.dataset.i);
    const cart = this.data.cart;
    const yuan = Number(e.detail.value);
    if (!isNaN(yuan) && yuan >= 0) cart[i].price = yuan2fen(yuan);
    cart[i].priceYuan = e.detail.value;
    this.setData({ cart });
    this.calcTotal();
  },

  // 整单打包价（多买打包，成交价由店长定）
  onBargain(e) { this.setData({ bargainYuan: e.detail.value }); this.calcTotal(); },

  calcTotal() {
    const listTotal = this.data.cart.reduce((s, it) => s + it.price * it.qty, 0);
    const bargain = Number(this.data.bargainYuan);
    const shown = (!isNaN(bargain) && bargain > 0) ? yuan2fen(bargain) : listTotal;
    // v3.18.5 同步总件数（同类合并后按件计，淘宝同款）
    const cartTotalQty = this.data.cart.reduce((s, it) => s + it.qty, 0);
    this.setData({ totalYuan: fen2yuan(shown), cartTotalQty });
  },

  async checkout() {
    if (!this.data.cart.length) return wx.showToast({ title: '购物车为空', icon: 'none' });
    const items = this.data.cart.map(it => ({
      goodsId: it.goodsId, name: it.name, price: it.price, qty: it.qty,
      isSerial: it.isSerial, imei: it.imei
    }));
    const bargain = Number(this.data.bargainYuan);
    const manualTotal = (!isNaN(bargain) && bargain > 0) ? yuan2fen(bargain) : null;
    try {
      await call('sales', { action: 'create', items, payMethods: ['现金'], manualTotal });
      wx.showToast({ title: '收款成功', icon: 'success' });
      this.setData({ cart: [], totalYuan: '0.00', bargainYuan: '', showCart: false });
      this.loadGoods();
    } catch (e) { /* toast */ }
  }
});
