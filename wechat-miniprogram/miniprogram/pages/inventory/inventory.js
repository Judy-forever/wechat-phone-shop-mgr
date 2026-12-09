const { call, fen2yuan, yuan2fen, ymdLocal, openNamedXlsx } = require('../../utils/cloud.js');

// 固定分类排序（与商品管理一致），其余分类动态追加到末尾
const CAT_ORDER = ['手机', '平板', '配件', '周边', '二手'];

// ===== v3.18.13 批量入库（v3.18.15 起导出/导入均在云端处理 xlsx，前端不再解析文件）=====

Page({
  data: {
    tab: 'list',
    view: 'dash',          // dash=仪表盘 / form=表单列表 / pie=饼状分布 / po=采购单
    viewName: '仪表盘',    // v3.18.12 下拉显示的当前视图名
    viewMenuShow: false,   // v3.18.12 视图下拉菜单开关
    // v3.19.3 采购单
    poList: [], poShown: [], poGroups: [], poFilter: '在途', poSummary: null, poBudget: null, poBudgetPct: 100,
    poLoading: false, poOpenId: '', poCanEdit: false,
    // v3.19.26 物流登记弹窗
    logiPoId: '', logiFromRcv: false, logiFreightYuan: '', logiNos: [], logiSaving: false,
    poRcvId: '', poRcvRows: [], poRcvSaving: false,
    // v3.19.37 采购退货（到货破损退回供应商）
    retPoId: '', retRows: [], retReason: '', retSaving: false,
    retListShow: false, retList: [], retGroups: [], retListLoading: false,
    exportingPO: false,   // v3.19.40 导出采购记录中
    // v3.19.41 采购多选（导出/删除）+ 日期导出弹窗 + 删除备注弹窗
    poMulti: false, poChecked: [], poCheckAll: false,   // 多选模式 / 已勾选 id / 全选态
    poCanDelete: false,                                  // 仅店长可删采购单
    exportShow: false, exportStart: '', exportEnd: '',   // 日期导出弹窗
    delShow: false, delIds: [], delReason: '', delSaving: false,  // 删除备注弹窗
    // v3.19.5 入库 Tab「采购到货入库」联动
    rcvInShow: false, rcvStage: 'pick', rcvInPo: null,
    rcvPickList: [], rcvRows: [], rcvSaving: false,
    pieData: [],           // v3.18.12 饼图数据（分类库存占比）
    pieTotal: 0,
    // 权限标记（v1.6 三角色体系）
    canPurchase: false,   // 入库
    canCheck: false,      // 盘点
    canPrice: false,      // 查看进价
    canProcurement: false,// 采购与供应商
    canAdjust: false,     // 库存数量增减
    goods: [],
    groups: [],           // 仪表盘/列表的分类分组
    shortageCount: 0,
    openCat: '',          // 仪表盘展开的分类
    openSpus: {},         // v2.4.5 分类内展开的 SPU 型号
    suppliers: [],
    pSupplierIndex: -1,
    // 入库表单
    pGoodsIndex: -1,
    // v2.6 三级联动滚轮：分类 → 同款型号(品牌/版本) → 规格 SKU
    pickerCols: [[], [], []],
    pickerIdx: [0, 0, 0],
    pQty: '',
    pImei: '',
    pCost: '',
    // v3.18.13 商品搜索式选择 + 批量入库
    pSearchKw: '',
    pSearchList: [],
    batchResult: '',
    // 盘点
    checkItems: [],
    // v3.19.36 盘点：按品类折叠 + 串码盘点
    checkGroups: [],          // 非串码盘点按品类分组 [{cat, count, open, items:[...]}]
    checkMode: 'normal',      // normal=非串码 / serial=串码盘点
    serialCheckList: [],      // 串码盘点：账面在库/回收的逐台清单 [{_id, imei, gName, category, status, checked}]
    serialCheckGroups: [],    // 串码盘点按「品类 → 品牌」两级折叠 [{cat, count, open, brands:[{brand, count, open, items}]}]
    serialScanCount: 0,       // 已核对台数
    serialCheckLoading: false,
    // v3.18.8 快速补货弹窗
    qrShow: false,
    qrGoods: null,
    qrCost: '',
    qrQty: '',
    qrImei: '',
    qrImeis: []
  },

  onShow() {
    this.load();
    if (this.data.canProcurement) this.loadSuppliers();
    // v3.19.8 建档返回后自动绑定（异步，不阻断本函数）
    this._maybeBindNewGoods();
    // v3.19.3 采购 Tab：店长/值班管理可新建与确认到货；回到页面自动刷新
    const _u = (getApp().globalData && getApp().globalData.user) || {};
    this.setData({
      poCanEdit: _u.role === 'owner' || _u.role === 'manager',
      poCanDelete: _u.role === 'owner'   // v3.19.41 删除采购单仅店长（值班管理也不行）
    });
    if (this.data.tab === 'po') this.loadPO();
    // v2.8 进货参谋「直达入库」：预填商品与建议数量（一次性读取后清除）
    const adv = wx.getStorageSync('advisorGoods');
    if (adv && adv.goodsId) {
      wx.removeStorageSync('advisorGoods');
      this.setData({ tab: 'in' });
      this._advPending = adv;   // load() 完成后回填
    }
    // v3.18.9 开单页缺货商品「去补货」：跳转过来后自动打开该商品的快速补货弹窗
    const rst = wx.getStorageSync('restockGoods');
    if (rst && rst.goodsId) {
      wx.removeStorageSync('restockGoods');
      this._restockPending = rst.goodsId;   // load() 完成后打开弹窗
      this._restockFromSales = rst.from === 'sales';   // v3.18.12 补货结束要回开单页并定位商品
      this.setData({ tab: 'list' });
    }
    // v3.19.28 指定 Tab 跳转（首页「全部库存」等）：防止停留在上次看过的采购/入库/盘点页
    const jumpTab = wx.getStorageSync('inventoryTab');
    if (jumpTab) {
      wx.removeStorageSync('inventoryTab');
      if (jumpTab !== this.data.tab) {
        this.setData({ tab: jumpTab });
        if (jumpTab === 'list') this.load();
        if (jumpTab === 'po') this.loadPO();
      }
    }
  },

  // 按角色/授权初始化权限标记
  initPerms() {
    const app = getApp();
    const canPurchase = app.can('purchase');
    const canCheck = app.can('stockcheck');
    this.setData({
      canPurchase,
      canCheck,
      canProcurement: app.can('procurement'),
      canPrice: app.canViewPrice(),
      canAdjust: canPurchase || canCheck   // 入库或盘点权限者可手动增减库存
    });
  },

  switchTab(e) {
    const tab = e.currentTarget.dataset.t;
    this.setData({ tab });
    if (tab === 'list') this.load();
    if (tab === 'check') this.startCheck();
    if (tab === 'in' && this.data.canProcurement && !this.data.suppliers.length) this.loadSuppliers();
    // v3.19.4 采购 Tab：进入即加载采购单列表
    if (tab === 'po') this.loadPO();
  },

  // ===== 视图切换：仪表盘 / 表单 / 饼状分布（v3.18.12 改下拉）=====
  switchView(e) {
    const v = e.currentTarget.dataset.v;
    this.setData({ view: v });
  },

  toggleViewMenu() { this.setData({ viewMenuShow: !this.data.viewMenuShow }); },
  closeViewMenu() { this.setData({ viewMenuShow: false }); },

  pickView(e) {
    const v = e.currentTarget.dataset.v;
    const nameMap = { dash: '仪表盘', form: '表单', pie: '饼状分布' };
    this.setData({ view: v, viewName: nameMap[v] || '仪表盘', viewMenuShow: false });
    // 饼图需等 canvas 节点渲染出来再画
    if (v === 'pie') setTimeout(() => this.drawPie(), 80);
  },

  // v3.18.12 绘制饼图：各分类库存件数占比（canvas 2d，中心挖空成环形 + 中心显示总数）
  drawPie(attempt) {
    const data = this.data.pieData || [];
    const query = wx.createSelectorQuery().in(this);
    query.select('#pieCanvas').fields({ node: true, size: true }).exec((res) => {
      const item = res && res[0];
      // 刚切到饼图时节点可能还没渲染完，重试两次
      if (!item || !item.node) {
        if ((attempt || 0) < 2) setTimeout(() => this.drawPie((attempt || 0) + 1), 150);
        return;
      }
      const canvas = item.node;
      const ctx = canvas.getContext('2d');
      // v3.18.27 getSystemInfoSync 已弃用：优先用 getWindowInfo，老基础库回退
      const dpr = (wx.getWindowInfo ? wx.getWindowInfo().pixelRatio : (wx.getSystemInfoSync().pixelRatio || 2)) || 2;
      const w = item.width, h = item.height;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);

      const cx = w / 2, cy = h / 2;
      const R = Math.min(w, h) / 2 - 6;
      const r = R * 0.62;          // 环形内半径
      const total = data.reduce((s, it) => s + it.total, 0);

      // v3.18.46 记录每段扇形角度 + 圆心/半径，供点击时反查分类（画布坐标用 CSS px）
      this._pieArcs = [];
      this._pieGeom = { cx, cy, R, r };

      if (!total) {
        // 无数据：画一个灰环
        ctx.beginPath();
        ctx.arc(cx, cy, R, 0, Math.PI * 2);
        ctx.arc(cx, cy, r, Math.PI * 2, 0, true);
        ctx.fillStyle = '#f0f0f0';
        ctx.fill();
        return;
      }

      // 从 12 点方向开始顺时针画扇形
      let start = -Math.PI / 2;
      data.forEach(it => {
        const angle = (it.total / total) * Math.PI * 2;
        this._pieArcs.push({ cat: it.cat, start, end: start + angle });
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, R, start, start + angle);
        ctx.closePath();
        ctx.fillStyle = it.color;
        ctx.fill();
        start += angle;
      });
      // 挖空中心成环形
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
    });
  },
  // ===== v3.18.46 饼图点击：扇形 / 图例 → 跳到该分类的库存明细 =====
  // 点击扇形：用点击坐标反算落在哪段角度，命中后与图例走同一跳转逻辑
  onPieTap(e) {
    const arcs = this._pieArcs || [];
    const g = this._pieGeom;
    if (!arcs.length || !g) return;
    const tp = (e.touches && e.touches[0]) || e.changedTouches && e.changedTouches[0];
    if (!tp) return;
    wx.createSelectorQuery().in(this).select('#pieCanvas').boundingClientRect(rect => {
      if (!rect) return;
      const dx = tp.clientX - rect.left - g.cx;
      const dy = tp.clientY - rect.top - g.cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      // 圆心空心区与环外空白不响应，避免误跳
      if (dist < g.r || dist > g.R + 4) return;
      let ang = Math.atan2(dy, dx);
      while (ang < -Math.PI / 2) ang += Math.PI * 2;
      const hit = arcs.find(a => ang >= a.start && ang < a.end);
      if (hit) this.goPieCat(hit.cat);
    }).exec();
  },
  tapPieLegend(e) {
    const cat = e.currentTarget.dataset.cat;
    if (cat) this.goPieCat(cat);
  },
  // 统一落到「仪表盘」视图并展开对应分类，同时滚到该分类卡片
  goPieCat(cat) {
    const gi = (this.data.groups || []).findIndex(g => g.cat === cat);
    this.setData({
      tab: 'list', view: 'dash', viewName: '仪表盘', viewMenuShow: false,
      openCat: cat, openSpus: {}
    });
    wx.showToast({ title: '已定位：' + cat + ' 库存', icon: 'none' });
    if (gi < 0) return;
    setTimeout(() => {
      wx.createSelectorQuery().in(this).select('#grp-' + gi).boundingClientRect(rect => {
        if (rect && wx.pageScrollTo) wx.pageScrollTo({ scrollTop: Math.max(0, rect.top - 100), duration: 300 });
      }).exec();
    }, 150);
  },

  toggleCat(e) {
    const c = e.currentTarget.dataset.c;
    this.setData({ openCat: this.data.openCat === c ? '' : c });
  },
  // v2.4.5 展开/收起分类内的 SPU 型号
  toggleInvSpu(e) {
    const id = e.currentTarget.dataset.id;
    this.setData({ openSpus: { ...this.data.openSpus, [id]: !this.data.openSpus[id] } });
  },

  async load() {
    this.initPerms();
    try {
      // v1.6.1 修正：call() 已解包 data，云函数返回 { list, canPrice }
      const res = await call('inventory', { action: 'list' });
      const list = res.list || [];
      const canPrice = !!res.canPrice;
      list.forEach(g => {
        g.salePriceYuan = fen2yuan(g.salePrice);
        if (canPrice) g.costPriceYuan = fen2yuan(g.costPrice);
        g.shortage = g.available <= (g.safeStock || 0);   // 缺货判断
        // v2.2 版本维度：库存/入库/盘点统一显示「名称(版本)」
        const head = g.version ? `${g.name}(${g.version})` : g.name;
        g.displayName = [head, g.spec].filter(Boolean).join(' ');
      });
      // 店员（无入库权限）不预选商品
      const keepIdx = this.data.canPurchase ? this.data.pGoodsIndex : -1;
      this.setData({
        goods: list,
        canPrice,
        pGoodsIndex: keepIdx < 0 ? (list.length ? 0 : -1) : keepIdx
      });
      this.buildGroups(list);
      // v3.18.9 开单页跳转来的补货请求：直接打开该商品的快速补货弹窗
      if (this._restockPending) {
        const rid = this._restockPending;
        this._restockPending = null;
        this.openQuickById(rid);
      }
      // v2.6 构建入库商品三级联动滚轮
      this.buildPickTree(list);
      this.syncPickerToGoods();
      // v2.8 参谋直达入库：回填商品 + 建议数量
      if (this._advPending) {
        const adv = this._advPending;
        this._advPending = null;
        const idx = list.findIndex(g => g._id === adv.goodsId);
        if (idx >= 0) {
          const g = list[idx];
          const patch = { pGoodsIndex: idx };
          if (this.data.canPrice && g.costPrice !== undefined) patch.pCost = fen2yuan(g.costPrice);
          if (adv.suggest) patch.pQty = String(adv.suggest);
          this.setData(patch);
          this.syncPickerToGoods();
        }
      }
    } catch (e) { /* toast */ }
  },

  // ===== v2.6 入库商品三级滚轮 =====
  // 树结构：分类(一级) → 同款型号(二级，SPU按名称+版本归组，散件按自身显示名) → SKU(三级)
  buildPickTree(list) {
    const catMap = {};
    list.forEach(g => {
      const cat = g.category || '未分类';
      if (!catMap[cat]) catMap[cat] = {};
      const label = g.spuId
        ? `${g.name}${g.version ? '(' + g.version + ')' : ''}`
        : (g.displayName || g.name);
      if (!catMap[cat][label]) catMap[cat][label] = [];
      catMap[cat][label].push(g);
    });
    const cats = Object.keys(catMap).sort((a, b) => {
      const ia = CAT_ORDER.indexOf(a), ib = CAT_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    this.pickTree = cats.map(cat => ({
      cat,
      labels: Object.keys(catMap[cat]),
      groups: Object.keys(catMap[cat]).map(l => catMap[cat][l])
    }));
  },

  // 已预选商品时反推滚轮位置；否则定位到第一项（仅滚轮显示，不算已选）
  syncPickerToGoods() {
    const sel = this.data.goods[this.data.pGoodsIndex];
    let idx = [0, 0, 0];
    if (sel) {
      const ci = this.pickTree.findIndex(t => t.cat === (sel.category || '未分类'));
      const cat = this.pickTree[ci] || this.pickTree[0];
      const label = sel.spuId
        ? `${sel.name}${sel.version ? '(' + sel.version + ')' : ''}`
        : (sel.displayName || sel.name);
      const gi = cat ? cat.labels.indexOf(label) : 0;
      const group = (cat && cat.groups[gi]) || [];
      const si = group.findIndex(k => k._id === sel._id);
      idx = [Math.max(ci, 0), Math.max(gi, 0), Math.max(si, 0)];
    }
    this.setData({ pickerIdx: idx });
    this.refreshPickerCols();
  },

  // 按当前选中位置刷新第 2/3 列内容
  refreshPickerCols() {
    const tree = this.pickTree || [];
    const idx = this.data.pickerIdx;
    const cat = tree[idx[0]] || { labels: [], groups: [] };
    const group = cat.groups[idx[1]] || [];
    this.setData({
      pickerCols: [
        tree.map(t => t.cat),
        cat.labels,
        group.map(g => g.spec || '默认规格')
      ]
    });
  },

  // 滚轮列变化：联动刷新下级列
  onPickCol(e) {
    const { column, value } = e.detail;
    const idx = [...this.data.pickerIdx];
    idx[column] = value;
    if (column === 0) { idx[1] = 0; idx[2] = 0; }
    if (column === 1) { idx[2] = 0; }
    this.setData({ pickerIdx: idx });
    this.refreshPickerCols();
  },

  // ===== v1.8 分类分组（仪表盘与列表共用）=====
  buildGroups(list) {
    const map = {};
    list.forEach(g => {
      const c = g.category || '未分类';
      if (!map[c]) map[c] = [];
      map[c].push(g);
    });
    // 分类排序：固定序在前，其余按出现顺序
    const cats = Object.keys(map).sort((a, b) => {
      const ia = CAT_ORDER.indexOf(a), ib = CAT_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    let shortageCount = 0;
    list.forEach(g => { if (g.shortage) shortageCount++; });

    const groups = cats.map(c => {
      const items = map[c];
      // v2.4.5 组内按 SPU 型号归二级，散件平铺
      const spuMap = {};
      const singles = [];
      items.forEach(g => {
        if (g.spuId) {
          if (!spuMap[g.spuId]) spuMap[g.spuId] = { spuId: g.spuId, name: g.name, version: g.version || '', skus: [] };
          spuMap[g.spuId].skus.push(g);
        } else {
          singles.push(g);
        }
      });
      const spus = Object.values(spuMap);
      spus.forEach(sp => {
        sp.total = sp.skus.reduce((t, k) => t + (k.available || 0), 0);
        sp.shortage = sp.skus.filter(k => k.shortage).length;
      });
      return {
        cat: c,
        types: items.length,
        total: items.reduce((s, g) => s + (g.available || 0), 0),
        shortage: items.filter(g => g.shortage).length,
        spus,
        singles
      };
    });
    this.setData({ groups, shortageCount });

    // v3.18.12 饼图数据：各分类库存件数占比（无线程库存的分类不占图例）
    const COLORS = ['#e64340', '#f0a020', '#1aad19', '#1a73e8', '#8e44ad', '#16a085', '#d35400', '#7f8c8d'];
    const pieList = groups
      .filter(g => (g.total || 0) > 0)
      .map((g, i) => ({ cat: g.cat, total: g.total, color: COLORS[i % COLORS.length] }));
    const pieTotal = pieList.reduce((s, it) => s + it.total, 0);
    pieList.forEach(it => { it.percent = pieTotal ? Math.round((it.total / pieTotal) * 1000) / 10 : 0; });
    this.setData({ pieData: pieList, pieTotal });
    if (this.data.view === 'pie') setTimeout(() => this.drawPie(), 80);
  },

  // ---------- 库存数量增减（+/−1；点数字可输入任意增减）----------
  async adjust(e) {
    const { id, d } = e.currentTarget.dataset;
    await this.doAdjust(id, Number(d));
  },

  async adjustCustom(e) {
    const { id, name } = e.currentTarget.dataset;
    const r = await new Promise(resolve => {
      wx.showModal({
        title: '库存增减：' + name,
        editable: true,
        placeholderText: '输入增减数，如 5 或 -3',
        success: res => resolve(res.confirm ? res.content : null)
      });
    });
    if (!r) return;
    const d = parseInt(r, 10);
    if (isNaN(d) || d === 0) return wx.showToast({ title: '请输入非 0 整数', icon: 'none' });
    // v3.0：任意增减必须留原因（可跳过），±1 快捷按钮不留
    const rr = await new Promise(resolve => {
      wx.showModal({
        title: '调整原因（可跳过）',
        editable: true,
        placeholderText: '如：实物多出 2 台、样品拿出柜台…',
        confirmText: '保存',
        cancelText: '跳过',
        success: res => resolve(res.confirm ? (res.content || '').trim() : '')
      });
    });
    await this.doAdjust(id, d, rr || '');
  },

  async doAdjust(goodsId, delta, reason) {
    try {
      await call('inventory', { action: 'adjust', goodsId, delta, reason: reason || '' });
      wx.showToast({ title: delta > 0 ? `+${delta} 已入库` : `${delta} 已扣减`, icon: 'success' });
      this.load();
    } catch (e) { /* toast */ }
  },

  // ---------- 供应商 ----------
  async loadSuppliers() {
    try {
      const list = await call('supplier', { action: 'list' });
      this.setData({ suppliers: list || [], pSupplierIndex: -1 });
    } catch (e) { /* toast */ }
  },
  onPickSupplier(e) { this.setData({ pSupplierIndex: Number(e.detail.value) }); },
  goSuppliers() { wx.navigateTo({ url: '/pages/suppliers/suppliers' }); },

  // ---------- 采购入库 ----------
  onPickGoods(e) {
    // v2.6 滚轮确认：value = [分类, 型号, 规格] → 定位到具体 SKU
    const [ci, gi, si] = e.detail.value;
    const cat = (this.pickTree || [])[ci];
    const g = ((cat || {}).groups[gi] || [])[si];
    if (!g) return;
    const idx = this.data.goods.findIndex(x => x._id === g._id);
    const patch = { pGoodsIndex: idx };
    // v2.4.3 默认带出商品建档进价（仅有权看进价时），每次进价不同可手动改
    if (g && this.data.canPrice && g.costPrice !== undefined) {
      patch.pCost = fen2yuan(g.costPrice);
    }
    this.setData(patch);
  },
  onQty(e) { this.setData({ pQty: e.detail.value }); },
  onImei(e) { this.setData({ pImei: e.detail.value }); },
  onCost(e) { this.setData({ pCost: e.detail.value }); },

  // ===== v3.18.13 商品搜索式选择：输入关键词出候选，点选即选中 =====
  onPSearch(e) {
    const kw = (e.detail.value || '').trim();
    this.setData({ pSearchKw: e.detail.value, pSearchList: this.filterGoods(kw) });
  },
  // 名称/规格/型号/条码/品牌模糊匹配（大小写不敏感），最多出 20 条候选
  filterGoods(kw) {
    if (!kw) return [];
    const k = kw.toLowerCase();
    return this.data.goods.filter(g =>
      [g.displayName, g.name, g.spec, g.model, g.barcode, g.brand]
        .some(f => f && String(f).toLowerCase().includes(k))
    ).slice(0, 20);
  },
  // 点选候选：定位到该商品并带出建档进价，滚轮同步（「全部列表选择」仍可用）
  tapPSearchItem(e) {
    const id = e.currentTarget.dataset.id;
    const idx = this.data.goods.findIndex(x => x._id === id);
    if (idx < 0) return;
    const g = this.data.goods[idx];
    const patch = { pGoodsIndex: idx, pSearchKw: '', pSearchList: [] };
    if (this.data.canPrice && g.costPrice !== undefined) patch.pCost = fen2yuan(g.costPrice);
    this.setData(patch);
    this.syncPickerToGoods();
  },

  // v2.0 扫码录入串码（手机包装盒 IMEI 条码，一次一台，自动去重追加）
  async scanImei() {
    try {
      const r = await new Promise((resolve, reject) => {
        wx.scanCode({ scanType: ['barCode', 'qrCode'], success: resolve, fail: reject });
      });
      const code = (r.result || '').trim();
      if (!code) return;
      const list = (this.data.pImei || '').split(/[\s,，、]+/).filter(Boolean);
      if (list.includes(code)) return wx.showToast({ title: '该串码已在列表中', icon: 'none' });
      list.push(code);
      this.setData({ pImei: list.join(' ') });
      wx.showToast({ title: `已录入第 ${list.length} 台`, icon: 'success' });
    } catch (e) { /* 取消扫码不提示 */ }
  },

  async doPurchase() {
    const g = this.data.goods[this.data.pGoodsIndex];
    if (!g) return wx.showToast({ title: '请选择商品', icon: 'none' });
    const sup = this.data.suppliers[this.data.pSupplierIndex];
    const supplier = sup ? { supplierId: sup._id, supplierName: sup.name } : {};
    try {
      if (g.isSerial) {
        const imeis = this.data.pImei.split(/[\s,，、]+/).filter(Boolean);
        if (!imeis.length) return wx.showToast({ title: '请输入串码', icon: 'none' });
        await call('inventory', { action: 'purchase', goodsId: g._id, imeis, costPrice: this.data.pCost, ...supplier });
      } else {
        const qty = Number(this.data.pQty);
        if (!qty) return wx.showToast({ title: '请输入数量', icon: 'none' });
        await call('inventory', { action: 'purchase', goodsId: g._id, qty, costPrice: this.data.pCost, ...supplier });
      }
      wx.showToast({ title: '入库成功', icon: 'success' });
      this.setData({ pQty: '', pImei: '', pCost: '' });
      this.load();
    } catch (e) { /* toast */ }
  },

  // ===== v3.18.13 批量入库：导出商品表 → Excel 填好数量/串码 → 导入一次入库 =====
  // v3.18.14 导出升级为真 Excel（xlsx 双页签：商品表 + 填写说明）：
  // 云函数生成并上传云存储 → 前端下载 → 打开预览（右上角菜单可转发/保存）
  // （v3.18.13 的 CSV 用 shareFileMessage 在开发者工具不被支持，导致"导出没反应"）
  async exportBatch() {
    try {
      wx.showLoading({ title: '生成表格…', mask: true });
      const r = await call('inventory', { action: 'exportGoodsXlsx' });
      const dl = await new Promise((resolve, reject) => {
        wx.cloud.downloadFile({ fileID: r.fileID, success: resolve, fail: reject });
      });
      wx.hideLoading();
      // v3.19.42 另存为中文语义名再打开，避免 WPS 读到随机临时文件名显示乱码
      await openNamedXlsx(dl.tempFilePath, '商品入库表_' + ymdLocal() + '.xlsx');
    } catch (e) {
      if (wx.hideLoading) wx.hideLoading();
      wx.showToast({ title: (e && e.message) || '导出失败', icon: 'none' });
    }
  },

  // v3.19.41 打开导出弹窗：可选日期范围；多选模式下也可只导出勾选的单
  exportPO() {
    const d = new Date();
    const p = n => (n < 10 ? '0' + n : '' + n);
    const today = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    const from = new Date(d.getTime() - 29 * 86400000);
    const monthAgo = from.getFullYear() + '-' + p(from.getMonth() + 1) + '-' + p(from.getDate());
    this.setData({ exportShow: true, exportStart: this.data.exportStart || monthAgo, exportEnd: this.data.exportEnd || today });
  },
  closeExport() { this.setData({ exportShow: false }); },
  noop() {},
  onExportStart(e) { this.setData({ exportStart: e.detail.value }); },
  onExportEnd(e) { this.setData({ exportEnd: e.detail.value }); },
  setExportRange(e) {
    const r = e.currentTarget.dataset.r;
    const d = new Date(), p = n => (n < 10 ? '0' + n : '' + n);
    const today = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    let start = today;
    if (r === '7') start = new Date(d.getTime() - 6 * 86400000);
    if (r === '30') start = new Date(d.getTime() - 29 * 86400000);
    if (r === '90') start = new Date(d.getTime() - 89 * 86400000);
    if (r === 'all') { this.setData({ exportStart: '', exportEnd: '' }); return; }
    start = start.getFullYear() + '-' + p(start.getMonth() + 1) + '-' + p(start.getDate());
    this.setData({ exportStart: start, exportEnd: today });
  },

  // 真正执行导出：params { ids?, startDate?, endDate? }
  async _runExport(params) {
    if (this.data.exportingPO) return;
    this.setData({ exportingPO: true });
    try {
      wx.showLoading({ title: '生成表格…', mask: true });
      const payload = Object.assign({ action: 'exportPOXlsx' }, params || {});
      const r = await call('inventory', payload);
      const dl = await new Promise((resolve, reject) => {
        wx.cloud.downloadFile({ fileID: r.fileID, success: resolve, fail: reject });
      });
      wx.hideLoading();
      // v3.19.42 文件名与导出内容关联：选中→「采购单_所选N张_日期」；日期范围→「采购单_起至止」
      let expName;
      if (params && params.ids && params.ids.length) {
        expName = '采购单_所选' + params.ids.length + '张_' + ymdLocal() + '.xlsx';
      } else if (params && (params.startDate || params.endDate)) {
        const s = params.startDate || '不限', e = params.endDate || '不限';
        expName = '采购单_' + s + '至' + e + '.xlsx';
      } else {
        expName = '采购单_全部_' + ymdLocal() + '.xlsx';
      }
      await openNamedXlsx(dl.tempFilePath, expName);
      this.setData({ exportingPO: false, exportShow: false });
      if (r && r.poRows === 0) {
        wx.showToast({ title: '所选范围没有采购记录', icon: 'none' });
      }
    } catch (e) {
      if (wx.hideLoading) wx.hideLoading();
      this.setData({ exportingPO: false });
      wx.showToast({ title: (e && e.message) || '导出失败', icon: 'none' });
    }
  },

  // 按日期范围导出（弹窗「导出」按钮）
  confirmExportByDate() {
    const { exportStart, exportEnd } = this.data;
    if (exportStart && exportEnd && exportStart > exportEnd) {
      return wx.showToast({ title: '开始日期不能晚于结束日期', icon: 'none' });
    }
    this._runExport({ startDate: exportStart, endDate: exportEnd });
  },

  // v3.19.41 多选模式与勾选
  togglePoMulti() {
    const on = !this.data.poMulti;
    this.setData({ poMulti: on, poChecked: on ? this.data.poChecked : [], poCheckAll: false });
  },
  // 统一重算勾选态：poCheckAll + 每个日期组 checked + 每张单 checked
  _syncChecks(set) {
    set = set || this.data.poChecked || [];
    const groups = (this.data.poGroups || []).map(g => Object.assign({}, g, {
      checked: g.list.length > 0 && g.list.every(x => set.indexOf(x._id) >= 0),
      list: g.list.map(x => Object.assign({}, x, { checked: set.indexOf(x._id) >= 0 }))
    }));
    const shown = (this.data.poShown || []).map(x => Object.assign({}, x, { checked: set.indexOf(x._id) >= 0 }));
    this.setData({
      poChecked: set,
      poCheckAll: shown.length > 0 && shown.every(x => set.indexOf(x._id) >= 0),
      poGroups: groups, poShown: shown
    });
  },
  tapPoCheck(e) {
    const id = e.currentTarget.dataset.id;
    const set = this.data.poChecked.slice();
    const i = set.indexOf(id);
    if (i >= 0) set.splice(i, 1); else set.push(id);
    this._syncChecks(set);
  },
  toggleCheckAll() {
    const set = this.data.poCheckAll ? [] : (this.data.poShown || []).map(x => x._id);
    this._syncChecks(set);
  },
  toggleGroupCheck(e) {
    const d = e.currentTarget.dataset.d;
    const grp = (this.data.poGroups || []).find(g => g.date === d);
    if (!grp) return;
    const ids = grp.list.map(x => x._id);
    const set = this.data.poChecked.slice();
    const allIn = ids.every(id => set.indexOf(id) >= 0);
    ids.forEach(id => {
      const i = set.indexOf(id);
      if (allIn) { if (i >= 0) set.splice(i, 1); }
      else { if (i < 0) set.push(id); }
    });
    this._syncChecks(set);
  },

  // 导出勾选的单
  exportChecked() {
    if (!this.data.poChecked.length) return wx.showToast({ title: '请先勾选采购单', icon: 'none' });
    this._runExport({ ids: this.data.poChecked });
  },

  // 打开删除备注弹窗（仅店长；入口已按权限隐藏，这里再兜底校验）
  openBatchDelete() {
    if (!this.data.poCanDelete) return wx.showToast({ title: '仅店长可删除采购单', icon: 'none' });
    if (!this.data.poChecked.length) return wx.showToast({ title: '请先勾选要删除的采购单', icon: 'none' });
    this.setData({ delShow: true, delIds: this.data.poChecked.slice(), delReason: '' });
  },
  closeDel() { this.setData({ delShow: false }); },
  onDelReason(e) { this.setData({ delReason: e.detail.value }); },
  async confirmBatchDelete() {
    if (this.data.delSaving) return;
    if (!this.data.poCanDelete) return wx.showToast({ title: '仅店长可删除采购单', icon: 'none' });
    this.setData({ delSaving: true });
    try {
      const r = await call('dashboard', {
        action: 'purchaseOrders', op: 'delete',
        ids: this.data.delIds, reason: this.data.delReason
      });
      if (r && r.code) throw new Error(r.msg || '删除失败');
      // call() 已返回云函数的 data，{ok, skipped}，不要再取一层 r.data
      const okN = (r && r.ok) || 0;
      const skipN = (r && r.skipped) || 0;
      wx.showToast({ title: okN ? ('已删除 ' + okN + ' 张' + (skipN ? '，跳过 ' + skipN : '')) : '没有可删除的单', icon: okN ? 'success' : 'none' });
      this.setData({ delShow: false, delSaving: false, poChecked: [], poCheckAll: false, poMulti: false });
      this.loadPO();
    } catch (e) {
      this.setData({ delSaving: false });
      wx.showToast({ title: (e && e.message) || '删除失败', icon: 'none' });
    }
  },

  // 跳转采购回收站（店长）
  goPoTrash() {
    if (!this.data.poCanDelete) return wx.showToast({ title: '仅店长可查看回收站', icon: 'none' });
    wx.navigateTo({ url: '/pages/po-trash/po-trash' });
  },

  // v3.18.15 导入升级为直传文件（对齐商品建档模式）：.xlsx / .csv 上传云存储 → 云函数解析入库
  // （不再需要"另存为 CSV"，直接选导出的 Excel 填好就能导）
  async importBatch() {
    const ok = await new Promise(resolve => {
      wx.showModal({
        title: '批量导入入库',
        content: '选择导出的入库表（填好「入库数量」或「入库串码」的 .xlsx 文件，也支持另存的 .csv），导入将直接入库，确认继续？',
        success: res => resolve(res.confirm)
      });
    });
    if (!ok) return;
    let pick;
    try {
      pick = await new Promise((resolve, reject) => {
        wx.chooseMessageFile({ count: 1, type: 'file', success: resolve, fail: reject });
      });
    } catch (e) { return; }   // 用户取消选文件
    const f = pick.tempFiles && pick.tempFiles[0];
    if (!f) return;
    if (!/\.(xlsx|csv)$/i.test(f.name || '')) return wx.showToast({ title: '请选择 .xlsx 或 .csv 文件', icon: 'none' });
    const ext = /\.csv$/i.test(f.name) ? '.csv' : '.xlsx';
    try {
      wx.showLoading({ title: '导入中…', mask: true });
      const up = await new Promise((resolve, reject) => {
        wx.cloud.uploadFile({
          cloudPath: `excel-import/inventory-${Date.now()}${ext}`,
          filePath: f.path, success: resolve, fail: reject
        });
      });
      const sup = this.data.suppliers[this.data.pSupplierIndex];
      // call() 成功返回 data = { ok, bad, fail }
      const res = await call('inventory', {
        action: 'batchImportFile', fileID: up.fileID, name: f.name,
        supplierId: sup ? sup._id : '', supplierName: sup ? sup.name : ''
      });
      wx.hideLoading();
      const failList = res.fail || [];
      let msg = `✅ 成功入库 ${res.ok || 0} 行，无效跳过 ${res.bad || 0} 行`;
      if (failList.length) {
        msg += `，失败 ${failList.length} 行：${failList.slice(0, 2).map(x => x.msg).join('；')}${failList.length > 2 ? '…' : ''}`;
      }
      this.setData({ batchResult: msg, pQty: '', pImei: '', pCost: '' });
      wx.showModal({ title: '批量入库完成', content: msg, showCancel: false });
      this.load();
    } catch (e) {
      if (wx.hideLoading) wx.hideLoading();
      const m = (e && e.message) || '';
      // 与商品建档一致的提示：xlsx 依赖缺失时引导云端安装依赖
      wx.showModal({
        title: '导入失败',
        content: m.includes('xlsx') || m.includes('模块') || m.includes('Cannot find')
          ? 'inventory 云函数缺少 xlsx 依赖：请在微信开发者工具云开发控制台，右键 inventory 云函数 →「上传并部署：云端安装依赖」，完成后重试'
          : (m || '导入失败，请检查文件格式'),
        showCancel: false
      });
    }
  },

  // ---------- 盘点 ----------
  // v3.19.36 进入盘点：非串码按品类折叠 + 拉取串码盘点清单
  startCheck() {
    const items = this.data.goods.filter(g => !g.isSerial).map(g => ({
      goodsId: g._id, name: g.displayName || g.name, category: g.category || '未分类',
      book: g.available, actual: ''
    }));
    // 按品类分组，默认全部收起（界面清爽，按需展开）
    const map = {};
    items.forEach(it => { (map[it.category] = map[it.category] || []).push(it); });
    const cats = Object.keys(map).sort((a, b) => {
      const ia = CAT_ORDER.indexOf(a), ib = CAT_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    const checkGroups = cats.map(c => ({ cat: c, count: map[c].length, open: false, items: map[c] }));
    this.setData({ checkItems: items, checkGroups, checkMode: 'normal', serialScanCount: 0 });
    this.loadSerialCheck();
  },

  // v3.19.36 拉取账面在库/回收的串码，作为串码盘点基线（逐台核对）
  async loadSerialCheck() {
    this.setData({ serialCheckLoading: true });
    try {
      const list = await call('inventory', { action: 'serials', status: '' });
      const inStock = (list || []).filter(s => s.status === '在库' || s.status === '回收')
        .map(s => ({
          _id: s._id, imei: s.imei, gName: s.gName || '',
          category: (s.category || '未分类'), brand: (s.brand || '未标品牌'),
          status: s.status, checked: false
        }));
      // v3.19.40 按「品类 → 品牌」两级折叠：先大类名，再按品牌细分，均默认收起
      const catMap = {};
      inStock.forEach(s => {
        const c = catMap[s.category] = catMap[s.category] || {};
        (c[s.brand] = c[s.brand] || []).push(s);
      });
      const cats = Object.keys(catMap).sort((a, b) => {
        const ia = CAT_ORDER.indexOf(a), ib = CAT_ORDER.indexOf(b);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });
      const serialCheckGroups = cats.map(c => {
        const brandKeys = Object.keys(catMap[c]).sort((a, b) => a.localeCompare(b, 'zh'));
        const brands = brandKeys.map(b => ({
          brand: b, count: catMap[c][b].length, open: false, items: catMap[c][b]
        }));
        const total = brands.reduce((s, b) => s + b.count, 0);
        return { cat: c, count: total, open: false, brands };
      });
      this.setData({ serialCheckList: inStock, serialCheckGroups, serialCheckLoading: false, serialScanCount: 0 });
    } catch (e) { this.setData({ serialCheckList: [], serialCheckGroups: [], serialCheckLoading: false }); }
  },

  // 切换盘点模式：非串码 / 串码
  setCheckMode(e) {
    this.setData({ checkMode: e.currentTarget.dataset.m });
  },
  // 折叠品类（非串码）
  toggleCheckCat(e) {
    const c = e.currentTarget.dataset.c;
    const groups = this.data.checkGroups.map(g => g.cat === c ? { ...g, open: !g.open } : g);
    this.setData({ checkGroups: groups });
  },
  // 折叠品类（串码，一级）
  toggleSerialCheckCat(e) {
    const c = e.currentTarget.dataset.c;
    const groups = this.data.serialCheckGroups.map(g => g.cat === c ? { ...g, open: !g.open } : g);
    this.setData({ serialCheckGroups: groups });
  },
  // 折叠品牌（串码，二级）
  toggleSerialBrand(e) {
    const c = e.currentTarget.dataset.c, b = e.currentTarget.dataset.b;
    const groups = this.data.serialCheckGroups.map(g => {
      if (g.cat !== c) return g;
      return { ...g, brands: g.brands.map(x => x.brand === b ? { ...x, open: !x.open } : x) };
    });
    this.setData({ serialCheckGroups: groups });
  },

  onActualInput(e) {
    // 通过 goodsId 定位（分组后 index 变化），写回 checkItems 与 checkGroups 两处保持同步
    const goodsId = e.currentTarget.dataset.id;
    const val = e.detail.value;
    const items = this.data.checkItems.map(it => it.goodsId === goodsId ? { ...it, actual: val } : it);
    const groups = this.data.checkGroups.map(g => ({
      ...g,
      items: g.items.map(it => it.goodsId === goodsId ? { ...it, actual: val } : it)
    }));
    this.setData({ checkItems: items, checkGroups: groups });
  },

  // ===== v3.19.36 串码盘点：逐台扫码/点选核对在库串码 =====
  // 扫码核对：扫到账面在库清单里的串码 → 标记 checked
  scanSerialCheck() {
    wx.scanCode({
      scanType: ['barCode', 'qrCode'],
      success: res => {
        const code = (res.result || '').trim();
        if (code) this._markSerialChecked(code);
      }
    });
  },
  // 手动点选核对（清单里逐台点「已盘」）
  tapSerialChecked(e) {
    const id = e.currentTarget.dataset.id;
    const hit = this.data.serialCheckList.find(s => s._id === id);
    if (!hit) return;
    this._markSerialChecked(hit.imei);
  },
  _markSerialChecked(imei) {
    const list = this.data.serialCheckList;
    const hit = list.find(s => s.imei === imei);
    if (!hit) {
      // 扫到不在账面在库清单里的码：提示但不计入（可能是已售/未建档）
      wx.showToast({ title: '该码不在本次盘点清单', icon: 'none' });
      return;
    }
    if (hit.checked) {
      wx.showToast({ title: '这台已核对过', icon: 'none' });
      return;
    }
    const newList = list.map(s => s.imei === imei ? { ...s, checked: true } : s);
    // v3.19.40 两级结构：品类 → 品牌 → 串码，逐层定位标记
    const groups = this.data.serialCheckGroups.map(g => ({
      ...g,
      brands: (g.brands || []).map(b => ({
        ...b,
        items: b.items.map(s => s.imei === imei ? { ...s, checked: true } : s)
      }))
    }));
    this.setData({
      serialCheckList: newList, serialCheckGroups: groups,
      serialScanCount: newList.filter(s => s.checked).length
    });
    wx.showToast({ title: '已核对 ' + this.data.serialScanCount + '/' + newList.length, icon: 'success' });
  },
  // 提交串码盘点：缺失的串码留痕到 stockchecks（不直接改状态，待人工复核处理）
  async submitSerialCheck() {
    const all = this.data.serialCheckList;
    if (!all.length) return wx.showToast({ title: '无串码盘点清单', icon: 'none' });
    const missing = all.filter(s => !s.checked);
    const checkedCount = all.length - missing.length;
    const ok = await new Promise(resolve => {
      wx.showModal({
        title: '串码盘点结果',
        content: `账面 ${all.length} 台，已核对 ${checkedCount} 台，缺失 ${missing.length} 台。\n\n缺失的串码会记入盘点单留痕（不会自动改动串码状态），请事后逐台复核处理。确认提交？`,
        confirmText: '确认提交', cancelText: '再核对',
        success: r => resolve(r.confirm)
      });
    });
    if (!ok) return;
    try {
      await call('inventory', {
        action: 'serialCheck',
        total: all.length,
        checked: checkedCount,
        missing: missing.map(s => ({ imei: s.imei, gName: s.gName, category: s.category, status: s.status }))
      });
      wx.showToast({ title: '串码盘点已提交', icon: 'success' });
      this.setData({ tab: 'list' });
      this.load();
    } catch (e) { /* toast */ }
  },

  async doStockcheck() {
    let reason = '';   // v3.0 盘点盈亏原因（无差异时不弹，留空）
    const raw = this.data.checkItems;
    if (!raw.length) return wx.showToast({ title: '无盘点明细', icon: 'none' });

    // 只盘点「已填写实盘数」的商品，未填的不参与（避免空值被误当 0 盘点）
    const filled = raw.filter(it => it.actual !== '' && it.actual !== undefined && it.actual !== null);

    // 差异警告：有差异先二次确认，差异较大时强提醒
    const changed = filled.filter(it => Number(it.actual) !== it.book);
    if (changed.length > 0) {
      const bookTotal = filled.reduce((s, it) => s + (it.book || 0), 0) || 1;
      const diffQty = changed.reduce((s, it) => s + Math.abs(Number(it.actual) - it.book), 0);
      const rate = diffQty / bookTotal;
      const big = diffQty >= 5 || rate >= 0.2;
      const ok = await new Promise(resolve => {
        wx.showModal({
          title: big ? '⚠️ 盘点差异较大' : '盘点差异确认',
          content: `${changed.length} 种商品与账面不符，共差 ${diffQty} 件（差异率 ${(rate * 100).toFixed(0)}%）。${big ? '差异偏大，请复核后再提交！' : '确认提交盘点？'}`,
          confirmText: big ? '仍要提交' : '确认',
          cancelText: '再检查下',
          success: r => resolve(r.confirm)
        });
      });
      if (!ok) return;
      // v3.0：差异确认后记录盈亏原因（可跳过），盘亏后好追溯到当事人
      const rr = await new Promise(resolve => {
        wx.showModal({
          title: '记录盈亏原因',
          editable: true,
          placeholderText: '如：屏幕碎了报废、样机留柜台、找错钱…',
          confirmText: '保存',
          cancelText: '跳过',
          success: res => resolve(res.confirm ? (res.content || '').trim() : '')
        });
      });
      reason = rr || '';
    }

    const items = filled
      .map(it => ({ goodsId: it.goodsId, actual: Number(it.actual) }))
      .filter(it => !isNaN(it.actual) && it.actual >= 0);

    try {
      await call('inventory', { action: 'stockcheck', items, reason });
      wx.showToast({ title: '盘点完成', icon: 'success' });
      this.setData({ tab: 'list' });
      this.load();
    } catch (e) { /* toast */ }
  },

  // ===== v3.18.8 快速补货：点「需补货」红标直接弹窗补货 =====
  // 串码商品不做加减——一台一个 IMEI，加减没有意义；改为逐台录入/扫码，
  // 来货时扫一台进一台，扫完点「入库」一次性建档，比加减更准也不会漏台
  openQuick(e) {
    if (!this.data.canPurchase) return wx.showToast({ title: '无入库权限，请联系店长授权', icon: 'none' });
    this.openQuickById(e.currentTarget.dataset.id);
  },

  // v3.18.9 按商品 id 打开快速补货弹窗（「需补货」标点击 + 开单页跳转共用）
  openQuickById(goodsId) {
    const g = this.data.goods.find(x => x._id === goodsId);
    if (!g) return;
    this.setData({
      qrShow: true, qrGoods: g,
      qrCost: this.data.canPrice && g.costPrice !== undefined ? fen2yuan(g.costPrice) : '',
      qrQty: '', qrImei: '', qrImeis: []
    });
  },
  closeQuick() {
    const back = this._restockFromSales;
    const gid = this.data.qrGoods ? this.data.qrGoods._id : '';
    this.setData({ qrShow: false, qrGoods: null });   // 关闭即清空商品引用，避免下次打开残留
    if (back && gid) this.backToSales(gid);           // v3.18.12 从开单页来的：取消也回开单页并定位
  },

  // v3.18.12 补货结束回开单页，并让开单页展开并滚动到该商品
  backToSales(goodsId) {
    this._restockFromSales = false;
    wx.setStorageSync('locateGoods', { goodsId });
    wx.switchTab({ url: '/pages/sales/sales' });
  },
  // v3.18.10 空处理器：挡住弹窗内容点击向遮罩冒泡（空字符串 catchtap 在部分基础库不生效，
  // 曾导致点输入框时事件冒泡到遮罩直接把弹窗关掉）
  noop() {},
  onQrCost(e) { this.setData({ qrCost: e.detail.value }); },
  onQrQty(e) { this.setData({ qrQty: e.detail.value }); },
  onQrImei(e) { this.setData({ qrImei: e.detail.value }); },

  // 输入框回车或点「记一台」：把当前串码加入已录列表
  qrAddOne() {
    const code = (this.data.qrImei || '').trim();
    if (!code) return;
    if (this.data.qrImeis.includes(code)) {
      return wx.showToast({ title: '该串码已在列表中', icon: 'none' });
    }
    this.setData({ qrImeis: this.data.qrImeis.concat(code), qrImei: '' });
    wx.showToast({ title: `已录第 ${this.data.qrImeis.length} 台`, icon: 'success' });
  },

  // 扫码录入：扫一台进一台，可连续扫
  async qrScan() {
    try {
      const r = await new Promise((resolve, reject) => {
        wx.scanCode({ scanType: ['barCode', 'qrCode'], success: resolve, fail: reject });
      });
      const code = (r.result || '').trim();
      if (!code) return;
      if (this.data.qrImeis.includes(code)) {
        return wx.showToast({ title: '该串码已扫过', icon: 'none' });
      }
      this.setData({ qrImeis: this.data.qrImeis.concat(code) });
      wx.showToast({ title: `已录第 ${this.data.qrImeis.length} 台`, icon: 'success' });
    } catch (e) { /* 取消扫码不提示 */ }
  },

  removeQrImei(e) {
    const i = Number(e.currentTarget.dataset.i);
    this.setData({ qrImeis: this.data.qrImeis.filter((_, idx) => idx !== i) });
  },

  async qrConfirm() {
    const g = this.data.qrGoods;
    if (!g) return;
    // v3.18.12 从开单页跳来的补货：入库成功后回开单页并定位该商品
    const back = this._restockFromSales;
    const gid = g._id;
    try {
      if (g.isSerial) {
        if (!this.data.qrImeis.length) return wx.showToast({ title: '请先录入串码', icon: 'none' });
        await call('inventory', { action: 'purchase', goodsId: g._id, imeis: this.data.qrImeis, costPrice: this.data.qrCost });
        wx.showToast({ title: `已入库 ${this.data.qrImeis.length} 台`, icon: 'success' });
      } else {
        const qty = Number(this.data.qrQty);
        if (!qty || qty <= 0) return wx.showToast({ title: '请输入补货数量', icon: 'none' });
        await call('inventory', { action: 'purchase', goodsId: g._id, qty, costPrice: this.data.qrCost });
        wx.showToast({ title: `已入库 ${qty} 件`, icon: 'success' });
      }
      this.setData({ qrShow: false, qrGoods: null });
      if (back) { this.backToSales(gid); return; }
      this.load();
    } catch (e) { /* toast */ }
  },

  goGoods() {
    const app = getApp();
    if (app.globalData.user.role === 'owner' || app.globalData.user.role === 'manager') {
      wx.navigateTo({ url: '/pages/goods/goods' });
    } else {
      wx.showToast({ title: '商品管理仅店长/值班管理可用', icon: 'none' });
    }
  },

  // ===== v3.19.3 采购单管理 =====
  async loadPO() {
    this.setData({ poLoading: true });
    try {
      const d = await call('dashboard', { action: 'purchaseOrders', op: 'list' });
      (d.list || []).forEach(x => {
        x.amountYuan = fen2yuan(x.amount);
        x.transit = x.status !== '已到货';   // 在途 / 部分到货 都算未收完
        x.pendingTotal = x.pendingTotal || 0; // 已到货但还没入库的数量（v3.19.6）
        // v3.19.17 运费展示与快递单号（旧单为空则不显示）
        x.freightYuan = x.freightFen ? fen2yuan(x.freightFen) : '';
        x.trackingNos = Array.isArray(x.trackingNos) ? x.trackingNos : [];
        // v3.19.26 物流是否已登记（可填「无」和 0 但必须显式登记过）；旧单有单号或运费>0 视为已登记
        x.logisticsSet = !!x.logisticsSet;
        x.logiDone = x.logisticsSet || x.trackingNos.length > 0 || Number(x.freightFen) > 0;
        (x.items || []).forEach(it => {
          it.unitCostYuan = fen2yuan(it.unitCost);
          it.receivedQty = it.receivedQty || 0;
          it.inboundQty = it.inboundQty || 0;
          it.remaining = it.qty - it.receivedQty;      // 待收
          it.pending = Math.max(0, (it.pending || 0)); // 待入库
          // v3.19.37 退货：历史采购单没存 isSerial，按商品档案兜底补正（否则串码会被当配件退货）
          const gd = (this.data.goods || []).find(g => it.goodsId && g._id === it.goodsId);
          if (gd) it.isSerial = !!gd.isSerial;
          it.returnedQty = it.returnedQty || 0;
          it.canReturn = Math.max(0, it.inboundQty - it.returnedQty); // 可退=已入库-已退
        });
        x.returnableTotal = (x.items || []).reduce((s, it) => s + (it.canReturn || 0), 0);
      });
      const b = d.budget || {};
      this.setData({
        poLoading: false,
        poList: d.list || [],
        poSummary: Object.assign({ transitCount: 0, transitAmount: 0, arrivedCount: 0 }, d.summary, {
          transitAmountYuan: fen2yuan((d.summary && d.summary.transitAmount) || 0)
        }),
        poBudget: b,
        poBudgetPct: b.enabled && b.budgetFen > 0
          ? Math.max(0, Math.round((1 - (b.spentFen || 0) / b.budgetFen) * 100))
          : 100
      });
    } catch (e) {
      this.setData({ poLoading: false });
    }
    this.applyPoFilter();
  },

  applyPoFilter() {
    const f = this.data.poFilter;
    // 「在途」= 未收完（在途 + 部分到货）
    const shown = f === '全部' ? this.data.poList
      : this.data.poList.filter(x => f === '在途' ? x.status !== '已到货' : x.status === f);
    // v3.19.39 多条记录按时间折叠：按创建日期分组、日期倒序（新的在前），默认全部收起。
    // 分组折叠后长列表不再一屏铺开；组头显示日期+单数，点开才看当天明细。
    const byDate = {};
    shown.forEach(x => {
      const d = x.createTime || '未标日期';
      (byDate[d] = byDate[d] || []).push(x);
    });
    const dateKeys = Object.keys(byDate).sort((a, b) => b.localeCompare(a));
    // 保留已展开状态（切换筛选时用户正在看的日期组不意外收起）
    const oldOpen = {};
    (this.data.poGroups || []).forEach(g => { if (g.open) oldOpen[g.date] = true; });
    const groups = dateKeys.map(d => ({
      date: d, count: byDate[d].length, list: byDate[d],
      open: oldOpen[d] === true
    }));
    this.setData({ poShown: shown, poGroups: groups });
    // v3.19.41 重建后回填勾选态
    if (this.data.poChecked && this.data.poChecked.length) this._syncChecks(this.data.poChecked);
  },

  pickPoFilter(e) {
    this.setData({ poFilter: e.currentTarget.dataset.f });
    this.applyPoFilter();
  },

  // v3.19.39 日期分组展开/收起
  togglePoGroup(e) {
    const d = e.currentTarget.dataset.d;
    const groups = (this.data.poGroups || []).map(g =>
      g.date === d ? Object.assign({}, g, { open: !g.open }) : g);
    this.setData({ poGroups: groups });
  },

  togglePo(e) {
    const id = e.currentTarget.dataset.id;
    // v3.19.41 多选模式下点卡片 = 勾选，而不是展开详情
    if (this.data.poMulti) return this.tapPoCheck(e);
    this.setData({ poOpenId: this.data.poOpenId === id ? '' : id });
  },

  // v3.19.17 点快递单号复制（收货时粘贴到物流 App 查询方便核对包裹）
  copyTrack(e) {
    const no = e.currentTarget.dataset.no;
    if (!no) return;
    wx.setClipboardData({ data: no });
  },

  // ===== v3.19.5 部分到货登记：每行填本次到货数量 =====
  openRcv(e) {
    const id = e.currentTarget.dataset.id;
    const po = this.data.poList.find(x => x._id === id);
    if (!po || !po.transit) return;
    // v3.19.26 强制先登记物流（可填「无」和 0，但不能没登记）：登记成功后自动回到到货登记
    if (!po.logiDone) {
      wx.showToast({ title: '请先登记快递单号与运费', icon: 'none' });
      this.openLogi(e, true);
      return;
    }
    this._openRcvDialog(id);
  },
  _openRcvDialog(id) {
    const po = this.data.poList.find(x => x._id === id);
    if (!po) return;
    this.setData({
      poRcvId: id,
      poRcvRows: po.items.map((it, idx) => ({
        idx, name: it.name, spec: it.spec || '',
        qty: it.qty, receivedQty: it.receivedQty, remaining: it.remaining,
        input: String(it.remaining)   // 默认本次收全部剩余
      }))
    });
  },

  // ===== v3.19.26 物流登记弹窗（快递单号 + 运费，确认到货的前置条件） =====
  openLogi(e, fromRcv) {
    const id = e && e.currentTarget ? e.currentTarget.dataset.id : e;
    const po = this.data.poList.find(x => x._id === id);
    if (!po) return;
    this.setData({
      logiPoId: id,
      logiFromRcv: !!fromRcv,
      logiFreightYuan: Number(po.freightFen) > 0 ? fen2yuan(po.freightFen) : (po.logisticsSet ? '0' : ''),
      logiNos: (po.trackingNos || []).map(no => ({ no }))
    });
  },
  closeLogi() { this.setData({ logiPoId: '', logiFromRcv: false }); },
  onLogiFreight(e) { this.setData({ logiFreightYuan: e.detail.value }); },
  addLogiNo() {
    if (this.data.logiNos.length >= 20) return wx.showToast({ title: '最多 20 个快递单号', icon: 'none' });
    this.setData({ logiNos: this.data.logiNos.concat([{ no: '' }]) });
  },
  delLogiNo(e) {
    const i = Number(e.currentTarget.dataset.idx);
    this.setData({ logiNos: this.data.logiNos.filter((_, k) => k !== i) });
  },
  onLogiNoInput(e) {
    const i = Number(e.currentTarget.dataset.idx);
    this.setData({ [`logiNos[${i}].no`]: e.detail.value });
  },
  scanLogiNo(e) {
    const i = Number(e.currentTarget.dataset.idx);
    wx.scanCode({
      scanType: ['barCode', 'qrCode'],
      success: res => { this.setData({ [`logiNos[${i}].no`]: (res.result || '').trim() }); },
      fail: () => {}
    });
  },
  scanLogiAdd() {
    if (this.data.logiNos.length >= 20) return wx.showToast({ title: '最多 20 个快递单号', icon: 'none' });
    wx.scanCode({
      scanType: ['barCode', 'qrCode'],
      success: res => {
        const code = (res.result || '').trim();
        if (!code) return;
        this.setData({ logiNos: this.data.logiNos.concat([{ no: code }]) });
      },
      fail: () => {}
    });
  },
  async saveLogi() {
    if (this.data.logiSaving) return;
    const nos = this.data.logiNos.map(t => String(t.no || '').trim()).filter(Boolean);
    // 必须显式登记：运费必填（可为 0），没有快递单号就运费填 0 + 单号留空
    if (String(this.data.logiFreightYuan || '').trim() === '' && !nos.length) {
      return wx.showToast({ title: '请填运费（可填 0）；没有快递就填 0 运费后确认', icon: 'none' });
    }
    this.setData({ logiSaving: true });
    try {
      const res = await call('dashboard', {
        action: 'purchaseOrders', op: 'logistics',
        id: this.data.logiPoId,
        freightFen: Math.round(Number(this.data.logiFreightYuan) * 100) || 0,
        trackingNos: nos
      });
      // 更新本地列表
      const i = this.data.poList.findIndex(x => x._id === this.data.logiPoId);
      if (i >= 0) {
        const po = this.data.poList[i];
        po.freightFen = res.freightFen;
        po.trackingNos = res.trackingNos;
        po.logisticsSet = true;
        po.logiDone = true;
        po.freightYuan = po.freightFen ? fen2yuan(po.freightFen) : '';
      }
      const fromRcv = this.data.logiFromRcv;
      const rid = this.data.logiPoId;
      this.setData({ poList: this.data.poList, logiPoId: '', logiFromRcv: false, logiSaving: false });
      this.applyPoFilter();
      wx.showToast({ title: '物流已登记', icon: 'success' });
      // 从「登记到货」拦截进来的：登记成功后自动继续到货登记
      if (fromRcv) setTimeout(() => this._openRcvDialog(rid), 500);
    } catch (e) { this.setData({ logiSaving: false }); }
  },
  closeRcv() { this.setData({ poRcvId: '' }); },
  onRcvQty(e) {
    const i = Number(e.currentTarget.dataset.idx);
    const key = 'poRcvRows[' + i + '].input';
    this.setData({ [key]: e.detail.value });
  },
  async submitRcv() {
    if (this.data.poRcvSaving) return;
    const receipts = this.data.poRcvRows
      .map(r => ({ idx: r.idx, qty: Math.round(Number(r.input)) || 0 }))
      .filter(r => r.qty > 0);
    if (!receipts.length) return wx.showToast({ title: '本次到货数量都是 0', icon: 'none' });
    this.setData({ poRcvSaving: true });
    try {
      const res = await call('dashboard', { action: 'purchaseOrders', op: 'receive', id: this.data.poRcvId, receipts });
      this.setData({ poRcvId: '', poRcvSaving: false });
      wx.showToast({ title: res && res.fullyReceived ? '已全部到货' : '已登记部分到货', icon: 'success' });
      this.loadPO();
    } catch (e) { this.setData({ poRcvSaving: false }); }
  },

  // ===== v3.19.37 采购退货（到货破损退回供应商，联动采购单进度 + 库存 + 退货单）=====
  openReturn(e) {
    const id = e.currentTarget.dataset.id;
    const po = this.data.poList.find(x => x._id === id);
    if (!po) return;
    const rows = (po.items || []).map((it, idx) => ({
      idx, name: it.name, spec: it.spec || '', goodsId: it.goodsId || '',
      isSerial: !!it.isSerial, canReturn: it.canReturn || 0,
      qty: '', imeis: ''
    })).filter(r => r.canReturn > 0);
    if (!rows.length) return wx.showToast({ title: '该单暂无已入库可退的货', icon: 'none' });
    this.setData({ retPoId: id, retRows: rows, retReason: '', retSaving: false });
  },
  closeReturn() { this.setData({ retPoId: '' }); },
  onRetQty(e) {
    const i = Number(e.currentTarget.dataset.idx);
    this.setData({ ['retRows[' + i + '].qty']: e.detail.value });
  },
  onRetImeis(e) {
    const i = Number(e.currentTarget.dataset.idx);
    this.setData({ ['retRows[' + i + '].imeis']: e.detail.value });
  },
  scanRetImei(e) {
    const i = Number(e.currentTarget.dataset.idx);
    wx.scanCode({
      scanType: ['barCode', 'qrCode'],
      success: res => {
        const code = (res.result || '').trim();
        if (!code) return;
        const row = this.data.retRows[i];
        const list = (row.imeis || '').split(/[\s,，、]+/).filter(Boolean);
        if (list.indexOf(code) >= 0) return wx.showToast({ title: '该串码已录入，勿重复扫', icon: 'none' });
        if (list.length >= row.canReturn) return wx.showToast({ title: '已录满可退台数 ' + row.canReturn, icon: 'none' });
        this.setData({ ['retRows[' + i + '].imeis']: (row.imeis ? row.imeis + ' ' : '') + code });
      },
      fail: () => {}
    });
  },
  onRetReason(e) { this.setData({ retReason: e.detail.value }); },
  async submitReturn() {
    if (this.data.retSaving) return;
    const returns = [];
    (this.data.retRows || []).forEach(r => {
      if (r.isSerial) {
        const imeis = (r.imeis || '').split(/[\s,，、]+/).map(s => s.trim()).filter(Boolean);
        if (imeis.length) returns.push({ idx: r.idx, imeis });
      } else {
        const qty = Math.round(Number(r.qty) || 0);
        if (qty > 0) returns.push({ idx: r.idx, qty });
      }
    });
    if (!returns.length) return wx.showToast({ title: '请填写退货数量或扫描串码', icon: 'none' });
    this.setData({ retSaving: true });
    try {
      const res = await call('dashboard', {
        action: 'purchaseOrders', op: 'return',
        id: this.data.retPoId, returns, reason: this.data.retReason
      });
      this.setData({ retPoId: '', retSaving: false });
      wx.showToast({ title: '已退 ' + ((res && res.qty) || 0) + ' 件，退货单已生成', icon: 'success' });
      this.loadPO();   // 采购单退货进度刷新
      this.load();     // 库存已回滚，刷新列表
      if (this.data.retListShow) this.loadRetList();
    } catch (e) { this.setData({ retSaving: false }); }
  },
  // 退货记录：采购 Tab 入口
  openRetList() {
    this.setData({ retListShow: true });
    this.loadRetList();
  },
  closeRetList() { this.setData({ retListShow: false }); },
  async loadRetList() {
    this.setData({ retListLoading: true });
    try {
      const d = await call('dashboard', { action: 'purchaseOrders', op: 'returnList' });
      const list = (d.list || []).map(r => {
        r.items = (r.items || []).map(it => Object.assign({}, it, {
          amountYuan: fen2yuan(it.amount || 0),
          imeisText: (Array.isArray(it.imeis) ? it.imeis : []).join(' ')
        }));
        return r;
      });
      // v3.19.40 多条记录按时间折叠：退货记录按日期分组、日期倒序，默认收起
      const byDate = {};
      list.forEach(r => { const d = r.createTime || '未标日期'; (byDate[d] = byDate[d] || []).push(r); });
      const keys = Object.keys(byDate).sort((a, b) => b.localeCompare(a));
      const retGroups = keys.map(d => ({ date: d, count: byDate[d].length, list: byDate[d], open: false }));
      this.setData({ retList: list, retGroups, retListLoading: false });
    } catch (e) { this.setData({ retListLoading: false }); }
  },
  // v3.19.40 退货记录日期分组展开/收起
  toggleRetGroup(e) {
    const d = e.currentTarget.dataset.d;
    const retGroups = (this.data.retGroups || []).map(g =>
      g.date === d ? Object.assign({}, g, { open: !g.open }) : g);
    this.setData({ retGroups });
  },

  // v3.19.4 新建采购单独立成页
  goPoNew() {
    wx.navigateTo({ url: '/pages/purchase-new/purchase-new' });
  },

  // ===== v3.19.5 入库 Tab「采购到货入库」联动 =====
  async openRcvIn() {
    await this.loadPO();   // v3.19.27 每次打开都刷新进度，防止旧快照导致待入库数不准
    // v3.19.6 修复：只要还有「待入库」数量就显示（包括已到货但没入库的单）
    this.setData({ rcvInShow: true, rcvStage: 'pick', rcvPickList: this.data.poList.filter(x => x.pendingTotal > 0) });
  },
  closeRcvIn() { this.setData({ rcvInShow: false, rcvInPo: null, rcvRows: [] }); },
  pickRcvPo(e) {
    const id = e.currentTarget.dataset.id;
    const po = this.data.poList.find(x => x._id === id);
    if (!po) return;
    // 匹配商品档案：优先 goodsId（建档采购单带档案 ID）；无 goodsId 时多重兜底——
    // 精确名称 / 名称+规格拼接（采购单存的是展示名「充电宝 10000 type-c」，档案名可能是「充电宝」+规格）逐级对齐
    const dispName = g => [g.version ? g.name + '(' + g.version + ')' : g.name, g.spec].filter(Boolean).join(' ');
    const rows = po.items.map((it, idx) => {
      const g = this.data.goods.find(x =>
        (it.goodsId && x._id === it.goodsId) ||
        (!it.goodsId && (x.name === it.name ||
          dispName(x) === it.name ||
          x.name + (x.spec ? ' ' + x.spec : '') === it.name)));
      const remaining = Math.max(0, it.pending || 0); // v3.19.6：待入库数（已到货未入库的部分）
      return {
        idx, name: it.name, spec: it.spec || '', remaining,
        unitCostYuan: fen2yuan(it.unitCost),
        isSerial: g ? !!g.isSerial : false,
        goodsId: g ? g._id : '',
        matched: !!g,
        qty: String(remaining),
        imeis: '',
        done: remaining <= 0,
        justIn: 0,
        searchKw: '', searchList: []   // v3.19.7 未匹配行搜索选已建档商品
      };
    });
    this.setData({ rcvInPo: po, rcvRows: rows, rcvStage: 'form' });
  },
  onRcvRow(e) {
    const i = Number(e.currentTarget.dataset.idx);
    const fld = e.currentTarget.dataset.fld;
    this.setData({ ['rcvRows[' + i + '].' + fld]: e.detail.value });
  },
  // ===== v3.19.7 未匹配行：搜索选择已建档商品（与入库页同口径） =====
  onRcvSearch(e) {
    const i = Number(e.currentTarget.dataset.idx);
    const kw = (e.detail.value || '').trim();
    this.setData({ ['rcvRows[' + i + '].searchKw']: e.detail.value, ['rcvRows[' + i + '].searchList']: this.filterGoods(kw) });
  },
  tapRcvSearchItem(e) {
    const i = Number(e.currentTarget.dataset.rowIdx);
    const g = (this.data.goods || []).find(x => x._id === e.currentTarget.dataset.id);
    if (!g) return;
    this.setData({
      ['rcvRows[' + i + '].goodsId']: g._id,
      ['rcvRows[' + i + '].isSerial']: !!g.isSerial,
      ['rcvRows[' + i + '].matched']: true,
      ['rcvRows[' + i + '].searchKw']: '',
      ['rcvRows[' + i + '].searchList']: []
    });
    wx.showToast({ title: '已绑定档案', icon: 'success' });
  },
  goGoodsAdd() {
    // v3.19.8 跳建档带采购名+进价预填；返回后自动绑定新档案（弹层保持打开）
    const i = this.data.rcvRows.findIndex(r => !r.matched);
    if (i >= 0) this._rcvBindRow = i;
    const row = i >= 0 ? this.data.rcvRows[i] : null;
    const q = row ? '?prefillName=' + encodeURIComponent(row.name) + '&prefillCost=' + encodeURIComponent(row.unitCostYuan || '') : '';
    wx.navigateTo({ url: '/pages/goods/goods' + q });
  },
  // v3.19.8 建档返回后自动绑定新档案到待绑定行
  async _maybeBindNewGoods() {
    const g = getApp().globalData.lastCreatedGoods;
    if (!g || this._rcvBindRow === undefined || !this.data.rcvInShow) return;
    const i = this._rcvBindRow;
    this._rcvBindRow = undefined;
    delete getApp().globalData.lastCreatedGoods;
    await this.load();   // 刷新商品列表
    const hit = (this.data.goods || []).find(x => (g._id && x._id === g._id) || (!g._id && (x.name === g.name || (x.displayName || '').indexOf(g.name) === 0)));
    if (!hit || !this.data.rcvRows[i]) return;
    this.setData({
      ['rcvRows[' + i + '].goodsId']: hit._id,
      ['rcvRows[' + i + '].isSerial']: !!hit.isSerial,
      ['rcvRows[' + i + '].matched']: true,
      ['rcvRows[' + i + '].name']: hit.displayName || hit.name
    });
    wx.showToast({ title: '已自动绑定新建档商品', icon: 'success' });
  },
  // 串码扫码：追加到该行串码框（v3.19.29 行内查重，同一码不重复追加）
  rcvScan(e) {
    const i = Number(e.currentTarget.dataset.idx);
    wx.scanCode({
      scanType: ['barCode', 'qrCode'],
      success: res => {
        const code = (res.result || '').trim();
        if (!code) return;
        const cur = this.data.rcvRows[i].imeis || '';
        const list = cur.split(/[\s,，、]+/).filter(Boolean);
        if (list.includes(code)) return wx.showToast({ title: '该串码已在本行，勿重复扫', icon: 'none' });
        this.setData({ ['rcvRows[' + i + '].imeis']: (cur ? cur + ' ' : '') + code });
      },
      fail: () => {}
    });
  },
  // 单行入库 + 同步采购单进度
  async rcvRowSubmit(e) {
    const i = Number(e.currentTarget.dataset.idx);
    await this._rcvInOne(this.data.rcvRows[i], i);
  },
  async _rcvInOne(row, i) {
    if (row.done) return true;
    if (!row.goodsId) return wx.showToast({ title: '「' + row.name + '」没匹配到商品档案，请先在商品管理建档或用普通入库', icon: 'none' }), false;
    // v3.19.29 行级预校验：本次入库量不得超过行剩余待入库数（配合 v3.19.27 的实时 remaining）
    const reqQty = row.isSerial
      ? (row.imeis || '').split(/[\s,，、]+/).map(s => s.trim()).filter(Boolean).length
      : (Math.round(Number(row.qty)) || 0);
    if (row.isSerial && !reqQty) { wx.showToast({ title: '请输入或扫描串码', icon: 'none' }); return false; }
    if (reqQty <= 0) { wx.showToast({ title: '请填写入库数量', icon: 'none' }); return false; }
    if (reqQty > row.remaining) { wx.showToast({ title: '本次 ' + reqQty + ' 台/件超过待入库的 ' + row.remaining + '，请核对后重试', icon: 'none' }); return false; }

    // 顺序调整（v3.19.29，防超入多台）：先记采购进度（云端强校验防超量）→ 再实际入库 →
    // 入库失败自动回滚进度。旧顺序「先入库后记账」在记账拒绝时库存已加，出现多台。
    try {
      await call('dashboard', { action: 'purchaseOrders', op: 'inbound', id: this.data.rcvInPo._id, receipts: [{ idx: row.idx, qty: reqQty }] });
    } catch (e) { return false; }   // 进度校验失败（如超量）：库存未动，到此为止
    let ok = false;
    try {
      if (row.isSerial) {
        const imeis = (row.imeis || '').split(/[\s,，、]+/).map(s => s.trim()).filter(Boolean);
        await call('inventory', {
          action: 'purchase', goodsId: row.goodsId, imeis,
          costPrice: row.unitCostYuan,
          supplierName: this.data.rcvInPo.supplierName === '未指定供应商' ? '' : this.data.rcvInPo.supplierName
        });
        ok = true;
      } else {
        await call('inventory', {
          action: 'purchase', goodsId: row.goodsId, qty: reqQty,
          costPrice: row.unitCostYuan,
          supplierName: this.data.rcvInPo.supplierName === '未指定供应商' ? '' : this.data.rcvInPo.supplierName
        });
        ok = true;
      }
    } catch (e) {
      // 实际入库失败（如串码重复建档）：回滚刚才记的进度，保持进度与库存一致
      try {
        await call('dashboard', { action: 'purchaseOrders', op: 'inboundUndo', id: this.data.rcvInPo._id, receipts: [{ idx: row.idx, qty: reqQty }] });
      } catch (e2) { /* 回滚失败时以云端校验为准，下次入库仍会被拦 */ }
      return false;
    }
    const inQty = reqQty;

    // v3.19.27/29 入库成功：立即更新弹层内的待入库数与完成态
    const newRemaining = Math.max(0, (row.remaining || 0) - inQty);
    const upd = {
      ['rcvRows[' + i + '].remaining']: newRemaining,
      ['rcvRows[' + i + '].qty']: String(newRemaining),          // 输入框默认改为剩余数，方便连续入库
      ['rcvRows[' + i + '].justIn']: inQty,
      ['rcvRows[' + i + '].done']: newRemaining <= 0
    };
    if (row.isSerial) upd['rcvRows[' + i + '].imeis'] = '';       // 已入库串码清空，防重复提交
    // 同步选择列表与当前单头部的 pendingTotal
    const pi = this.data.rcvPickList.findIndex(x => x._id === this.data.rcvInPo._id);
    if (pi >= 0) {
      const it = this.data.rcvPickList[pi].items && this.data.rcvPickList[pi].items[row.idx];
      if (it) {
        it.inboundQty = (it.inboundQty || 0) + inQty;
        it.pending = Math.max(0, Math.min(it.receivedQty || 0, it.qty) - it.inboundQty);
        upd['rcvPickList[' + pi + '].items[' + row.idx + ']'] = it;
      }
      const newPending = Math.max(0, (this.data.rcvPickList[pi].pendingTotal || 0) - inQty);
      upd['rcvPickList[' + pi + '].pendingTotal'] = newPending;
      if (newPending <= 0) this.data.rcvPickList.splice(pi, 1);  // 入库完的单从待入库列表移除
    }
    if (this.data.rcvInPo.items && this.data.rcvInPo.items[row.idx]) {
      const it2 = this.data.rcvInPo.items[row.idx];
      it2.inboundQty = (it2.inboundQty || 0) + inQty;
      it2.pending = Math.max(0, Math.min(it2.receivedQty || 0, it2.qty) - it2.inboundQty);
      upd['rcvInPo.items[' + row.idx + ']'] = it2;
    }
    this.setData(upd);
    wx.showToast({ title: '已入库 ' + inQty + ' 台/件', icon: 'success' });
    this.load();      // 刷新库存
    this.loadPO();    // 刷新采购单进度（背后列表口径同步）
    return true;
  },
  // 整单非串码全部入库（串码行需逐台录码，不自动）
  async rcvAll() {
    if (this.data.rcvSaving) return;
    const rows = this.data.rcvRows;
    const pending = rows.filter(r => !r.done && !r.isSerial);
    if (!pending.length) return wx.showToast({ title: '没有可自动入库的非串码行', icon: 'none' });
    this.setData({ rcvSaving: true });
    let okCount = 0;
    for (const r of pending) {
      const i = rows.indexOf(r);
      const ok = await this._rcvInOne(r, i);
      if (ok) okCount++;
    }
    this.setData({ rcvSaving: false });
    if (okCount < pending.length) wx.showToast({ title: '部分行未入库，请查看提示', icon: 'none' });
  }
});
