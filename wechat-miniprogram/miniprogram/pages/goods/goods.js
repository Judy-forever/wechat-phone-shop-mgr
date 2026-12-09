const { call, fen2yuan, ymdLocal, openNamedXlsx } = require('../../utils/cloud.js');

const EMPTY = { name: '', brand: '', model: '', spec: '', version: '', category: '配件', isSerial: false, costPrice: '', salePrice: '', barcode: '' };
// v2.2 版本维度：市面常见版本，点选即用，再点一次取消
const VERSIONS = ['国行', '港版', '美版', '日版', '韩版', '欧版', '其他'];
// v2.3 规格可选：常见颜色与内存，点选即用
const COLORS = ['黑色', '白色', '蓝色', '金色', '红色', '绿色', '紫色', '粉色', '银色', '透明'];
const MEMORYS = ['64G', '128G', '256G', '512G', '1TB'];
const SERIAL_STATUS = ['', '在库', '已售', '回收', '维修中'];

Page({
  // v3.19.8 采购/入库「去建档」跳转：URL 带 prefillName/prefillCost，自动打开新建表单并预填
  onLoad(options) {
    if (options && options.prefillName) {
      this._prefill = { name: decodeURIComponent(options.prefillName), costPrice: decodeURIComponent(options.prefillCost || '') };
      setTimeout(() => this.openNew(), 300);
    }
  },

  data: {
    tab: 'goods',            // goods=商品 / serials=串码档案（仅店长）
    isOwner: false,
    keyword: '',
    mergeNames: [],          // v3.19.9 可合并的同名散件名
    specPriceShow: false, specPriceSale: '', specPriceCost: '',  // v3.19.10 管理规格-批量改价弹层
    // 商品
    form: { ...EMPTY },
    categories: ['手机', '平板', '配件', '周边', '二手'],
    versions: VERSIONS,
    colors: COLORS,
    memorys: MEMORYS,
    color: '', memory: '',        // 单个商品：当前选中的颜色/内存
    comboMode: false,             // 组合生成模式：颜色×内存 批量生成多个商品（每条独立价格）
    showSpec: false,              // v2.4.6 分类联动：手机/平板/二手才显示颜色/版本/组合生成；内存全分类可选（U盘等）
    selColorMap: {}, selMemoryMap: {},   // 多选状态（对象取值，WXML 兼容）
    comboList: [],                // 规格组合预览 + 逐规格定价 [{spec, costYuan, saleYuan}]
    // v2.5 自定义规格维度（任意维度：适配机型/长度/功率/容量…）
    dims: [],                     // [{name, values: [], valueInput: ''}]
    dimSel: {},                   // 单商品模式：{维度名: 选中值}
    dimMaps: {},                  // 组合生成模式：{维度名: {值: true}}
    newDimName: '',
    dimOnMap: {},               // 维度值选中态（WXML 兼容的扁平 map，key=维度名-值）
    list: [],
    viewList: [],            // 关键字过滤后的列表
    groups: [],              // v3.4 SPU 分组：分类 → 同款卡片（多规格）→ 规格行
    // v3.5 增补规格 / 管理规格 / 复制整款
    showAdd: false, addTarget: null,
    addColorMap: {}, addMemoryMap: {}, addCombos: [],
    addDims: [], addDimName: '',   // v3.19.13 增补规格：多规格组（同建档），值用逗号分隔、值内可含空格
    manageSpuId: '', manageMap: {}, manageSel: [],
    showCopy: false, copySrc: '', copyName: '', copyVersion: '', copyCount: 0, copySpuId: '',
    showForm: false,         // 新建/编辑表单展开
    editingId: '',
    editName: '',
    // 批量
    batchMode: false,
    selIds: [],
    selCount: 0,
    // 批量导入
    showImport: false,
    showModify: false,   // v3.9.2 批量修改弹层
    importText: '',
    importHint: '每行一条：名称,分类,进价,售价,规格,串码(是/否),版本(选填)\n例：iPhone 13 128G,手机,3800,4599,128G 黑色,是,港版\n版本可填：国行/港版/美版/日版/韩版/欧版/其他',
    // 串码档案
    serialStatus: '',
    serials: [],
    serialLoading: false
  },

  onShow() {
    const app = getApp();
    this.setData({ isOwner: app.globalData.user.role === 'owner' });
    this.load();
  },

  // ===== 搜索（商品 tab 本地过滤；串码 tab 走云端查询）=====
  onKeyword(e) {
    this.setData({ keyword: e.detail.value });
    if (this.data.tab === 'goods') this.filterGoods();
    else this.loadSerials();
  },

  filterGoods() {
    const k = (this.data.keyword || '').trim().toLowerCase();
    const list = this.data.list;
    const viewList = !k ? list : list.filter(g =>
      [g.name, g.model, g.spec, g.version, g.brand, g.barcode, g.category]
        .some(x => String(x || '').toLowerCase().includes(k)));
    this.setData({ viewList });
    this.buildGroups(viewList);
  },

  // ===== v3.4 SPU 分组：同款（spuId 或 名称+版本 相同）1 卡多规格；单条散件直接一行 =====
  // 与开单页口径一致：iPhone 14 国行 4 个规格 → 显示「1 款卡 · 4 个规格 · ¥min~max」
  buildGroups(viewList) {
    const order = this.data.categories;
    const catMap = {};
    viewList.forEach((g, i) => {
      const key = g.spuId || (g.name + '|' + (g.version || ''));
      const cat = g.category || '未分类';
      if (!catMap[cat]) catMap[cat] = {};
      if (!catMap[cat][key]) catMap[cat][key] = { key, name: g.name, skus: [] };   // v3.9.1 存纯名，版本在卡片层处理
      catMap[cat][key].skus.push({ ...g, _idx: i });   // _idx = viewList 下标，openEdit 兼容
    });
    const groups = Object.keys(catMap).sort((a, b) => {
      const ia = order.indexOf(a), ib = order.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    }).map(cat => {
      const cards = Object.values(catMap[cat]).map(c => {
        const prices = c.skus.map(s => s.salePrice || 0);
        const selInCard = c.skus.filter(x => x.checked).length;   // v3.6 批量模式按款勾选
        // v3.9.1 卡内版本统一 → 标题带(版本)；混版本（覆盖导入只改部分行会造成）→ 标题去版本，展开按版本分组
        const vers = [...new Set(c.skus.map(s => s.version || ''))];
        const mixedVers = vers.length > 1;
        const versGroups = mixedVers ? vers.map(v => ({
          version: v || '未填版本',
          count: c.skus.filter(s => (s.version || '') === v).length,
          skus: c.skus.filter(s => (s.version || '') === v)
        })) : null;
        const titleVers = (!mixedVers && vers[0]) ? '(' + vers[0] + ')' : '';
        return {
          key: c.key, name: c.skus[0].name + titleVers, skus: c.skus,
          mixedVers, versGroups,
          allSelected: c.skus.length > 0 && selInCard === c.skus.length,
          selInCard,
          spuId: c.skus[0].spuId || '',            // v3.5 增补/复制只对有 spuId 的新版同款开放
          rawName: c.skus[0].name, version: c.skus[0].version || '',
          single: c.skus.length === 1,             // 只有 1 条：直接显示普通行
          minStr: fen2yuan(Math.min(...prices)),
          maxStr: fen2yuan(Math.max(...prices)),
          open: !!(this.openCards && this.openCards[c.key])
        };
      });
      return { cat, cards, count: cards.length };
    });
    this.setData({ groups });
  },

  // 展开/收起同款卡（展开状态记在 this.openCards，重载后保留）
  toggleGroup(e) {
    const key = e.currentTarget.dataset.key;
    if (!this.openCards) this.openCards = {};
    this.openCards[key] = !this.openCards[key];
    this.buildGroups(this.data.viewList);
  },

  // v3.6.1 箭头独立热区：批量模式点卡片=勾整款，点箭头=展开；非批量两者都是展开
  onArrowTap(e) { this.toggleGroup(e); },

  // ===== v3.5 同款卡内操作：增补规格 / 管理规格 / 复制整款 =====
  findCard(key) {
    for (const grp of this.data.groups) {
      const c = grp.cards.find(x => x.key === key);
      if (c) return c;
    }
    return null;
  },

  // --- 增补规格 ---
  openAdd(e) {
    const card = this.findCard(e.currentTarget.dataset.key);
    if (!card) return;
    if (!card.spuId) return wx.showToast({ title: '旧版散件不支持增补，请单独编辑', icon: 'none' });
    if (!this.openCards) this.openCards = {};
    this.openCards[card.key] = true;
    // v3.19.34 沿用建档时的规格组结构：组名+已有值自动带出，可删可改，避免每次增补组名不一致造成混乱
    const sg = (card.skus && card.skus[0] && card.skus[0].specGroups) || [];
    const addDims = sg.map(d => {
      const values = (d.values || []).slice();
      const selMap = {};
      values.forEach(v => { selMap[v] = true; });   // 已有值默认选中，组合预览里会标「已有」自动跳过
      return { name: d.name, values, valueInput: '', selMap };
    }).filter(d => d.name);
    this.setData({ showAdd: true, addTarget: { spuId: card.spuId, name: card.name, skus: card.skus },
      addColorMap: {}, addMemoryMap: {}, addDims, addDimName: '', addCombos: [] });
    if (addDims.length) this.rebuildAddCombos();
  },
  closeAdd() { this.setData({ showAdd: false }); },

  // ===== v3.19.13 自定义规格组（同建档）：组名 + 逗号分隔值，值内可含空格 =====
  // 旧版单个输入框按空格拆分会把「type-c usb 3m」这类自带空格的规格拆碎，导致与已有规格对不上，
  // 改为按逗号拆分的多规格组模式：组与组之间自动笛卡尔积。
  onAddDimName(e) { this.setData({ addDimName: e.detail.value }); },
  addDimGroup() {
    const name = (this.data.addDimName || '').trim();
    if (!name) return wx.showToast({ title: '请输入规格组名', icon: 'none' });
    if ((this.data.addDims || []).some(d => d.name === name)) return wx.showToast({ title: '该规格组已存在', icon: 'none' });
    if (this.data.addDims.length >= 5) return wx.showToast({ title: '最多 5 个规格组', icon: 'none' });
    this.setData({
      addDims: this.data.addDims.concat([{ name, values: [], valueInput: '', selMap: {} }]),
      addDimName: ''
    });
  },
  onAddDimValInput(e) {
    const i = Number(e.currentTarget.dataset.i);
    this.setData({ [`addDims[${i}].valueInput`]: e.detail.value });
  },
  // 只按逗号（，,、）拆分，不按空格：规格值本身可含空格（如 type-c usb），保证与已有规格同步
  confirmAddDimVals(e) {
    const i = Number(e.currentTarget.dataset.i);
    const raw = this.data.addDims[i].valueInput || '';
    const vals = raw.split(/[,，、]+/).map(x => x.trim()).filter(Boolean);
    if (!vals.length) return wx.showToast({ title: '请输入规格值，多个用逗号分隔', icon: 'none' });
    const d = this.data.addDims[i];
    const merged = d.values.concat(vals.filter(v => !d.values.includes(v)));
    this.setData({ [`addDims[${i}].values`]: merged, [`addDims[${i}].valueInput`]: '' });
  },
  toggleAddDimVal(e) {
    const i = Number(e.currentTarget.dataset.i);
    const v = e.currentTarget.dataset.v;
    const d = this.data.addDims[i];
    const sel = { ...(d.selMap || {}) };
    if (sel[v]) delete sel[v]; else sel[v] = true;
    this.setData({ [`addDims[${i}].selMap`]: sel });
    this.rebuildAddCombos();
  },
  removeAddDim(e) {
    const i = Number(e.currentTarget.dataset.i);
    const addDims = this.data.addDims.filter((_, idx) => idx !== i);
    this.setData({ addDims });
    this.rebuildAddCombos();
  },

  toggleAddColor(e) {
    const v = e.currentTarget.dataset.v;
    const m = { ...this.data.addColorMap };
    if (m[v]) delete m[v]; else m[v] = true;
    this.setData({ addColorMap: m });
    this.rebuildAddCombos();
  },
  toggleAddMemory(e) {
    const v = e.currentTarget.dataset.v;
    const m = { ...this.data.addMemoryMap };
    if (m[v]) delete m[v]; else m[v] = true;
    this.setData({ addMemoryMap: m });
    this.rebuildAddCombos();
  },

  // 组合生成：颜色×内存×自定义规格组 全笛卡尔积（各组点选值 join 空格）；已有规格标 exists
  // v3.19.32 关键修复：价格只从「同内存」的已有规格继承，并标注来源；
  // 此前 fallback 到 t.skus[0]（第一个规格，往往是手机）→ 新增数据线等配件时进价被悄悄带成手机价，
  // 用户只改售价没改进价 → 成本快照虚高 → 卖出巨亏（毛利 -3 万）。现在无同内存参照则进价留空必填。
  rebuildAddCombos() {
    const cs = Object.keys(this.data.addColorMap);
    const ms = Object.keys(this.data.addMemoryMap);
    const dimGroups = (this.data.addDims || [])
      .map(d => Object.keys(d.selMap || {})).filter(a => a.length);
    const t = this.data.addTarget;
    if (!t) return;
    const existSet = {};
    t.skus.forEach(s => { existSet[(s.spec || '').trim()] = true; });
    const inherit = spec => {
      const mm = MEMORYS.find(x => spec.includes(x)) || '';
      const same = mm ? t.skus.find(s => (s.spec || '').includes(mm)) : null;
      if (same) {
        return { costYuan: same.costYuan || '', saleYuan: same.saleYuan || '', priceFrom: (same.spec || '').trim() };
      }
      // 无同内存参照：进价/售价留空，必须手动填，避免跨品类串价
      return { costYuan: '', saleYuan: '', priceFrom: '' };
    };
    if (!cs.length && !ms.length && !dimGroups.length) { this.setData({ addCombos: [] }); return; }
    let specs = [''];
    [cs, ms].concat(dimGroups).filter(g => g.length).forEach(g => {
      const out = [];
      specs.forEach(p => g.forEach(v => out.push([p, v].filter(Boolean).join(' '))));
      specs = out;
    });
    const uniq = [...new Set(specs.map(x => x.trim()).filter(Boolean))];
    // v3.19.14 按已有规格的词序重排：不管点选顺序如何，新规格词序与已有规格保持一致（如 type-c usb 3m）
    // 已有规格本身不做任何改动（自动归档易出错，只做参考+排序）
    const tpl = t.skus.map(s => (s.spec || '').trim())
      .sort((a, b) => b.split(/\s+/).length - a.split(/\s+/).length)[0] || '';
    // v3.19.35 修复：原 tpl.indexOf(v) 是子串匹配，"micro-usb".indexOf("usb")=6 会把 usb 排错位置，
    // 导致不同顺序的组合重排后撞车重复。改为按空格分词后的精确匹配。
    const tplWords = tpl.split(/\s+/).filter(Boolean);
    const posOf = v => tplWords.indexOf(v);
    // v3.19.35 对称去重：两个规格组若内容相近，A×B 与 B×A 是同一组合（如 usb+type-c 与 type-c+usb），
    // 用词集合排序后做 key，只保留一条，避免预览里出现"看起来一样"的重复行。
    const dedup = {};
    const combos = [];
    uniq.forEach(raw => {
      const spec = raw.split(' ')
        .map((v, i) => ({ v, k: posOf(v) >= 0 ? posOf(v) : 10000 + i }))
        .sort((a, b) => a.k - b.k)
        .map(x => x.v).join(' ');
      const key = spec.split(/\s+/).slice().sort().join('|');
      if (dedup[key]) return;
      dedup[key] = true;
      const p = inherit(spec);
      combos.push({ spec, exists: !!existSet[spec], costYuan: p.costYuan, saleYuan: p.saleYuan, priceFrom: p.priceFrom || '' });
    });
    this.setData({ addCombos: combos });
  },

  onAddPrice(e) {
    const { i, k } = e.currentTarget.dataset;
    this.setData({ [`addCombos[${i}].${k}`]: e.detail.value });
  },

  async saveAdd() {
    const t = this.data.addTarget;
    if (!t) return;
    const fresh = this.data.addCombos.filter(c => !c.exists);
    if (!fresh.length) return wx.showToast({ title: '没有需要新增的规格', icon: 'none' });
    const noPrice = fresh.find(c => !c.saleYuan);
    if (noPrice) return wx.showToast({ title: `请填写「${noPrice.spec}」的售价`, icon: 'none' });
    // v3.19.32 防串价：进价必填（留空会按 0 存，毛利虚高；带错会巨亏）
    const noCost = fresh.find(c => !c.costYuan);
    if (noCost) return wx.showToast({ title: `请填写「${noCost.spec}」的进价`, icon: 'none' });
    // 进价高于售价 → 亏本预警，强制用户确认（防止把手机进价带到配件上没发现）
    const loss = fresh.filter(c => Number(c.costYuan) > Number(c.saleYuan));
    if (loss.length) {
      const sample = loss[0];
      const confirmed = await new Promise(resolve => {
        wx.showModal({
          title: '进价高于售价，会亏本',
          content: `${loss.length} 个规格进价高于售价，例如「${sample.spec}」进 ¥${sample.costYuan} / 售 ¥${sample.saleYuan}。请确认进价没填错（别把别的商品进价带过来）。仍要保存吗？`,
          confirmText: '确认无误', cancelText: '返回修改',
          success: r => resolve(!!r.confirm), fail: () => resolve(false)
        });
      });
      if (!confirmed) return;
    }
    try {
      wx.showLoading({ title: '增补中' });
      const r = await call('goods', { action: 'addSkus', spuId: t.spuId, combos: fresh.map(c => ({
        spec: c.spec, costPrice: Number(c.costYuan || 0), salePrice: Number(c.saleYuan || 0)
      })),
        // v3.19.34 回写最新规格组结构（含本次新增的值），下次增补继续沿用
        specGroups: this.data.addDims.map(d => ({ name: d.name, values: (d.values || []).slice() })) });
      wx.hideLoading();
      this.setData({ showAdd: false });
      wx.showModal({
        title: '增补完成',
        content: `已新增 ${r.created} 个规格${r.skipped && r.skipped.length ? `，跳过 ${r.skipped.length} 个（已存在）` : ''}`,
        showCancel: false
      });
      this.load();
    } catch (e) { wx.hideLoading(); }
  },

  // --- 管理规格（多选删除）---
  openManage(e) {
    const card = this.findCard(e.currentTarget.dataset.key);
    if (!card) return;
    if (!card.spuId) return wx.showToast({ title: '旧版散件请用批量管理删除', icon: 'none' });
    const on = this.data.manageSpuId !== card.spuId;
    this.setData({ manageSpuId: on ? card.spuId : '', manageMap: {}, manageSel: [] });
  },

  onSpecTap(e) {
    if (this.data.manageSpuId) return this.toggleManageSel(e);
    this.openEdit(e);
  },

  toggleManageSel(e) {
    const id = e.currentTarget.dataset.id;
    const m = { ...this.data.manageMap };
    if (m[id]) delete m[id]; else m[id] = true;
    this.setData({ manageMap: m, manageSel: Object.keys(m) });
  },

  // ===== v3.19.10 管理规格：批量改价（只动价格，不动规格结构） =====
  openSpecPrice() {
    if (!this.data.manageSel.length) return wx.showToast({ title: '请先勾选要改价的规格', icon: 'none' });
    this.setData({ specPriceShow: true, specPriceSale: '', specPriceCost: '' });
  },
  closeSpecPrice() { this.setData({ specPriceShow: false }); },
  onSpecPriceInput(e) { this.setData({ [e.currentTarget.dataset.k]: e.detail.value }); },
  async doSpecPrice() {
    const ids = this.data.manageSel;
    const sale = this.data.specPriceSale, cost = this.data.specPriceCost;
    if (!sale && !cost) return wx.showToast({ title: '售价和进价至少填一个（留空不改）', icon: 'none' });
    const ok = await new Promise(r => wx.showModal({
      title: '批量改价',
      content: '将把勾选的 ' + ids.length + ' 个规格统一改为' + (sale ? ' 售价¥' + sale : '') + (cost ? ' 进价¥' + cost : '') + '。继续？',
      success: res => r(res.confirm)
    }));
    if (!ok) return;
    try {
      const patch = { action: 'batchUpdate', ids };
      if (sale) patch.salePrice = sale;
      if (cost) patch.costPrice = cost;
      const res = await call('goods', patch);
      wx.showToast({ title: '已改 ' + (res.updated || ids.length) + ' 个规格', icon: 'success' });
      this.setData({ specPriceShow: false, manageSpuId: '', manageMap: {}, manageSel: [] });
      this.load();
    } catch (e) { /* toast */ }
  },

  async doRemoveSpecs() {
    if (!this.data.manageSel.length) return wx.showToast({ title: '请勾选要删除的规格', icon: 'none' });
    const ok = await new Promise(resolve => {
      wx.showModal({
        title: '删除规格',
        content: `将删除 ${this.data.manageSel.length} 个规格档案，不可恢复。有库存或串码在流转的会自动跳过。`,
        confirmText: '删除',
        success: r => resolve(r.confirm)
      });
    });
    if (!ok) return;
    try {
      const r = await call('goods', { action: 'batchRemove', ids: this.data.manageSel });
      let msg = `已删除 ${r.removed} 个`;
      if (r.skipped && r.skipped.length) {
        msg += `，跳过 ${r.skipped.length} 个（${r.skipped.slice(0, 2).map(s => s.name + '：' + s.reason).join('；')}${r.skipped.length > 2 ? '…' : ''}）`;
      }
      wx.showModal({ title: '删除结果', content: msg, showCancel: false });
      this.setData({ manageSpuId: '', manageMap: {}, manageSel: [] });
      this.load();
    } catch (e) { /* toast */ }
  },

  // --- 复制整款 ---
  openCopy(e) {
    const card = this.findCard(e.currentTarget.dataset.key);
    if (!card) return;
    if (!card.spuId) return wx.showToast({ title: '旧版散件不支持整款复制', icon: 'none' });
    this.setData({ showCopy: true, copySrc: card.name, copyName: card.rawName,
      copyVersion: '', copyCount: card.skus.length, copySpuId: card.spuId });
  },
  closeCopy() { this.setData({ showCopy: false }); },
  onCopyName(e) { this.setData({ copyName: e.detail.value }); },
  onCopyVersion(e) {
    const v = e.currentTarget.dataset.v;
    this.setData({ copyVersion: this.data.copyVersion === v ? '' : v });
  },

  async saveCopy() {
    const name = (this.data.copyName || '').trim();
    if (!name) return wx.showToast({ title: '请输入新名称', icon: 'none' });
    try {
      wx.showLoading({ title: '复制中' });
      const r = await call('goods', { action: 'copySpu', spuId: this.data.copySpuId,
        name, version: this.data.copyVersion || '' });
      wx.hideLoading();
      this.setData({ showCopy: false });
      wx.showModal({ title: '复制完成', content: `已复制 ${r.created} 个规格，库存从 0 开始`, showCancel: false });
      this.load();
    } catch (e) { wx.hideLoading(); }
  },

  switchTab(e) {
    const tab = e.currentTarget.dataset.t;
    this.setData({ tab });
    if (tab === 'serials' && this.data.isOwner) this.loadSerials();
  },

  // ===== 商品列表 =====
  async load() {
    try {
      const list = await call('goods', { action: 'list' });
      const sel = this.data.selIds;
      list.forEach(g => {
        g.saleYuan = fen2yuan(g.salePrice);
        g.costYuan = fen2yuan(g.costPrice);
        g.checked = sel.includes(g._id);
      });
      this.setData({ list });
      this.filterGoods();
      this.detectMerge(list);   // v3.19.9 检测可合并的同名散件
    } catch (e) { /* toast */ }
  },

  // v3.19.9 检测同名同分类的散件与 SPU 并存 → 顶部提示一键合并
  detectMerge(list) {
    const spuSet = {};
    list.forEach(g => { if (g.spuId) spuSet[g.name + '|' + (g.category || '')] = true; });
    const names = [];
    const seen = {};
    list.forEach(g => {
      if (!g.spuId && spuSet[g.name + '|' + (g.category || '')] && !seen[g.name]) {
        seen[g.name] = true;
        names.push(g.name);
      }
    });
    this.setData({ mergeNames: names });
  },
  async doMerge() {
    const names = this.data.mergeNames || [];
    const ok = await new Promise(r => wx.showModal({
      title: '合并同名商品',
      content: '把散件「' + names.join('、') + '」并入同名同款的规格卡（库存与串码不受影响）。继续？',
      success: res => r(res.confirm)
    }));
    if (!ok) return;
    try {
      const res = await call('goods', { action: 'mergeSameName' });
      wx.showToast({ title: '已合并 ' + (res.merged || 0) + ' 个商品', icon: 'success' });
      this.load();
    } catch (e) { /* toast */ }
  },

  // ===== 扫码（条码/二维码）填条码 =====
  async scanBarcode() {
    try {
      const r = await new Promise((resolve, reject) => {
        wx.scanCode({ scanType: ['barCode', 'qrCode'], success: resolve, fail: reject });
      });
      const code = (r.result || '').trim();
      if (!code) return;
      const patch = { 'form.barcode': code };
      if (!this.data.form.name) patch['form.name'] = code;
      this.setData(patch);
      wx.showToast({ title: '已扫码填入', icon: 'success' });
    } catch (e) { /* 取消扫码 */ }
  },

  // ===== 新建 / 编辑 =====
  openNew() {
    this.setData({ showForm: true, editingId: '', editName: '', form: { ...EMPTY },
      color: '', memory: '', comboMode: false, selColorMap: {}, selMemoryMap: {}, comboList: [], editFromSpu: false,
      showSpec: this.specVisible(EMPTY.category) });
    // v3.19.8 采购/入库跳转来建档：自动带入采购名与进价，商户补齐其余信息
    if (this._prefill && this._prefill.name) {
      this.setData({
        'form.name': this._prefill.name,
        'form.costPrice': this._prefill.costPrice || ''
      });
      wx.showToast({ title: '已带入采购信息，请补齐并保存', icon: 'none', duration: 2500 });
    }
    wx.pageScrollTo({ scrollTop: 0, duration: 200 });
  },
  closeForm() {
    this.setData({ showForm: false, editingId: '', editName: '', form: { ...EMPTY },
      color: '', memory: '', comboMode: false, selColorMap: {}, selMemoryMap: {}, comboList: [], dims: [], dimSel: {}, dimMaps: {}, newDimName: '', editFromSpu: false });
  },

  openEdit(e) {
    if (this.data.batchMode) { this.toggleSelect(e); return; }
    const g = this.data.viewList[Number(e.currentTarget.dataset.idx)];
    if (!g) return;
    // v2.3 从 spec 解析颜色/内存回填 chips，剩余作为自定义规格
    const spec = g.spec || '';
    const color = COLORS.find(c => spec.includes(c)) || '';
    const memory = MEMORYS.find(m => spec.includes(m)) || '';
    let custom = spec;
    if (color) custom = custom.split(color).join(' ');
    if (memory) custom = custom.split(memory).join(' ');
    custom = custom.replace(/\s+/g, ' ').trim();
    this.setData({
      showForm: true,
      editingId: g._id,
      editName: g.name,
      color, memory,
      editFromSpu: !!g.spuId,   // v3.19.10 属于同款卡的单规格编辑：顶部防呆提示
      comboMode: false, selColorMap: {}, selMemoryMap: {}, comboList: [], dims: [], dimSel: {}, dimMaps: {}, newDimName: '',
      showSpec: this.specVisible(g.category || '配件'),
      form: {
        name: g.name || '', brand: g.brand || '', model: g.model || '', spec: custom, version: g.version || '',
        category: g.category || '配件', isSerial: !!g.isSerial,
        costPrice: fen2yuan(g.costPrice), salePrice: fen2yuan(g.salePrice), barcode: g.barcode || ''
      }
    });
    wx.pageScrollTo({ scrollTop: 0, duration: 200 });
  },

  onInput(e) { this.setData({ [`form.${e.currentTarget.dataset.k}`]: e.detail.value }); },
  // v2.4.6 分类联动：手机/平板/二手才需要规格维度
  specVisible(category) {
    return ['手机', '平板', '二手'].includes(category);
  },
  onCategory(e) {
    const category = this.data.categories[Number(e.detail.value)];
    const visible = this.specVisible(category);
    const patch = { 'form.category': category, showSpec: visible };
    if (!visible) {
      // 切到配件/周边：清掉不适用的规格选择（内存保留，U盘/存储卡用得上）
      patch['form.version'] = '';
      patch.color = '';
      patch.comboMode = false;
      patch.selColorMap = {};
      patch.selMemoryMap = {};
      patch.comboList = [];
    }
    this.setData(patch);
  },
  onSerial(e) { this.setData({ 'form.isSerial': e.detail.value }); },
  // v2.2 版本点选：再点一次取消
  onVersion(e) {
    const v = e.currentTarget.dataset.v;
    this.setData({ 'form.version': this.data.form.version === v ? '' : v });
  },
  // v2.3 单个商品：颜色/内存点选（再点一次取消）
  onColor(e) {
    const c = e.currentTarget.dataset.v;
    this.setData({ color: this.data.color === c ? '' : c });
  },
  onMemory(e) {
    const m = e.currentTarget.dataset.v || '';
    // 「非储存」chip（data-v 为空）= 明确无内存，清空选择
    this.setData({ memory: m ? (this.data.memory === m ? '' : m) : '' });
  },
  // v2.3 组合生成模式开关
  onComboMode(e) {
    this.setData({ comboMode: e.detail.value });
    this.syncDimOn();
    if (e.detail.value) this.rebuildCombos();
  },
  // 组合生成：颜色/内存多选（map 状态，WXML 可直接取值显示选中态）
  toggleMColor(e) {
    const c = e.currentTarget.dataset.v;
    const map = { ...this.data.selColorMap };
    if (map[c]) delete map[c]; else map[c] = true;
    this.setData({ selColorMap: map });
    this.rebuildCombos();
  },
  toggleMMemory(e) {
    const m = e.currentTarget.dataset.v;
    const map = { ...this.data.selMemoryMap };
    if (map[m]) delete map[m]; else map[m] = true;
    this.setData({ selMemoryMap: map });
    this.rebuildCombos();
  },
  // v2.5 重建规格组合：颜色×内存×自定义维度 全笛卡尔积（换选择时保留已填价格）
  rebuildCombos() {
    const f = this.data.form;
    // 单商品模式不需要组合定价列表
    if (!this.data.comboMode) {
      this.setData({ comboList: [] });
      return;
    }
    const groups = [];
    if (this.data.showSpec) {
      const colors = Object.keys(this.data.selColorMap);
      groups.push(colors.length ? colors : ['']);
    }
    // 内存全分类参与组合（U盘 32G/64G、数据线按长度等）
    const memorys = Object.keys(this.data.selMemoryMap);
    groups.push(memorys.length ? memorys : ['']);
    (this.data.dims || []).forEach(d => {
      const vals = Object.keys(this.data.dimMaps[d.name] || {});
      groups.push(vals.length ? vals : ['']);
    });
    let specs = [''];
    groups.forEach(g => {
      const out = [];
      specs.forEach(p => g.forEach(v => out.push([p, v].filter(Boolean).join(' '))));
      specs = out;
    });
    const uniq = [...new Set(specs.map(x => x.trim()).filter(Boolean))];
    const old = {};
    (this.data.comboList || []).forEach(r => { old[r.spec] = r; });
    const comboList = uniq.map(spec => {
      const o = old[spec];
      return {
        spec,
        costYuan: o ? o.costYuan : (f.costPrice || ''),
        saleYuan: o ? o.saleYuan : (f.salePrice || '')
      };
    });
    this.setData({ comboList });
  },

  // ===== v2.5 自定义规格维度 =====
  onNewDimName(e) { this.setData({ newDimName: e.detail.value }); },
  addDim() {
    const name = (this.data.newDimName || '').trim();
    if (!name) return wx.showToast({ title: '请输入维度名', icon: 'none' });
    if (this.data.dims.some(d => d.name === name)) return wx.showToast({ title: '维度已存在', icon: 'none' });
    if (this.data.dims.length >= 5) return wx.showToast({ title: '最多 5 个自定义维度', icon: 'none' });
    this.setData({
      dims: this.data.dims.concat([{ name, values: [], valueInput: '' }]),
      ['dimSel.' + name]: '',
      ['dimMaps.' + name]: {},
      newDimName: ''
    });
    this.syncDimOn();
  },
  onDimValInput(e) {
    const i = Number(e.currentTarget.dataset.i);
    this.setData({ [`dims[${i}].valueInput`]: e.detail.value });
  },
  addDimVal(e) {
    const i = Number(e.currentTarget.dataset.i);
    const raw = this.data.dims[i].valueInput || '';
    const vals = raw.split(/[,，、]/).map(x => x.trim()).filter(Boolean);
    if (!vals.length) return wx.showToast({ title: '请输入规格值', icon: 'none' });
    const dim = this.data.dims[i];
    const merged = dim.values.concat(vals.filter(v => !dim.values.includes(v)));
    this.setData({ [`dims[${i}].values`]: merged, [`dims[${i}].valueInput`]: '' });
    this.rebuildCombos();
  },
  removeDim(e) {
    const i = Number(e.currentTarget.dataset.i);
    const name = this.data.dims[i].name;
    const dims = this.data.dims.filter((_, idx) => idx !== i);
    const dimSel = { ...this.data.dimSel }; delete dimSel[name];
    const dimMaps = { ...this.data.dimMaps }; delete dimMaps[name];
    this.setData({ dims, dimSel, dimMaps });
    this.syncDimOn();
    this.rebuildCombos();
  },
  // 同步维度值选中态到 WXML 兼容的扁平 map
  syncDimOn() {
    const on = {};
    const combo = this.data.comboMode;
    (this.data.dims || []).forEach(d => {
      (d.values || []).forEach(v => {
        const active = combo
          ? !!((this.data.dimMaps[d.name] || {})[v])
          : this.data.dimSel[d.name] === v;
        if (active) on[d.name + '-' + v] = true;
      });
    });
    this.setData({ dimOnMap: on });
  },

  // 点维度值：组合生成模式=多选，否则单选
  onDimChip(e) {
    const i = Number(e.currentTarget.dataset.i);
    const v = e.currentTarget.dataset.v || '';
    const name = this.data.dims[i].name;
    if (this.data.comboMode) {
      const maps = { ...this.data.dimMaps };
      const m = { ...(maps[name] || {}) };
      if (m[v]) delete m[v]; else m[v] = true;
      maps[name] = m;
      this.setData({ dimMaps: maps });
    } else {
      const sel = { ...this.data.dimSel };
      sel[name] = sel[name] === v ? '' : v;
      this.setData({ dimSel: sel });
    }
    this.syncDimOn();
    this.rebuildCombos();
  },
  // 逐规格改价
  onComboPrice(e) {
    const i = Number(e.currentTarget.dataset.i);
    const k = e.currentTarget.dataset.k;
    const patch = {};
    patch[`comboList[${i}].${k}`] = e.detail.value;
    this.setData(patch);
  },

  // v2.5 单商品规格 = 自定义补充 + 颜色 + 内存 + 各维度选中值
  buildSpec() {
    const f = this.data.form;
    return [f.spec, this.data.color, this.data.memory]
      .concat(Object.values(this.data.dimSel || {}))
      .map(x => (x || '').trim()).filter(Boolean).join(' ');
  },

  async save() {
    const f = this.data.form;
    const name = (f.name || '').trim();
    if (!name) return wx.showToast({ title: '请输入商品名称', icon: 'none' });
    // 组合模式下售价在各规格行里逐个填，不检查表单总价
    if (!this.data.comboMode && !f.salePrice) return wx.showToast({ title: '请输入售价', icon: 'none' });

    try {
      if (this.data.editingId) {
        // 编辑：单个商品，规格 = 自定义 + 颜色 + 内存 + 自定义维度
        const spec = this.buildSpec();
        await call('goods', { action: 'update', id: this.data.editingId, ...f, spec, name });
        wx.showToast({ title: '已保存修改', icon: 'success' });
        this.closeForm();
      } else if (this.data.comboMode) {
        // v2.4 方案B：一个 SPU + 颜色×内存全部 SKU（spuId 归组，开单页分组展示）
        // v2.4.1 每个规格用「各规格定价」里单独填的进价/售价
        if (!this.data.comboList.length) {
          return wx.showToast({ title: '请至少勾选一个规格值（内存/自定义维度）', icon: 'none' });
        }
        const noPrice = this.data.comboList.find(r => !r.saleYuan);
        if (noPrice) return wx.showToast({ title: `请填写「${noPrice.spec}」的售价`, icon: 'none' });
        const combos = this.data.comboList.map(r => ({
          spec: r.spec,
          costPrice: Number(r.costYuan || 0),
          salePrice: Number(r.saleYuan || 0)
        }));
        wx.showLoading({ title: '生成中' });
        const res = await call('goods', {
          action: 'createSpu',
          name, brand: f.brand || '', model: f.model || '',
          category: f.category || '配件', isSerial: !!f.isSerial,
          version: f.version || '', barcode: f.barcode || '',
          combos,
          // v3.19.34 规格组结构随档案保存，供日后增补规格时沿用组名（组名不进 spec，仅作组织用）
          specGroups: (this.data.dims || []).map(d => ({ name: d.name, values: (d.values || []).slice() }))
        });
        wx.hideLoading();
        // v3.19.8 建档完成通知来源页（采购/入库自动绑定新档案）
        getApp().globalData.lastCreatedGoods = { _id: '', name };
        wx.showModal({
          title: 'SPU 创建完成',
          content: `「${name}」已生成 ${res.created} 个规格，每个规格独立价格，开单页点同款即可展开选规格`,
          showCancel: false
        });
        this.closeForm();
      } else {
        // 新建单个商品
        const spec = this.buildSpec();
        const r = await call('goods', { action: 'create', ...f, spec, name });
        // v3.19.8 建档完成通知来源页（采购/入库自动绑定新档案）
        getApp().globalData.lastCreatedGoods = { _id: (r && r._id) || '', name };
        wx.showToast({ title: '已创建', icon: 'success' });
        this.closeForm();
      }
      this.load();
    } catch (e) { /* toast */ }
  },

  // ===== 批量模式 =====
  toggleBatch() {
    const on = !this.data.batchMode;
    const list = this.data.list.map(g => ({ ...g, checked: false }));
    this.setData({ batchMode: on, list, selIds: [], selCount: 0, showForm: false, manageSpuId: '', manageMap: {}, manageSel: [] });
    this.filterGoods();
  },

  toggleSelect(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const g = this.data.viewList[idx];
    if (!g) return;
    const checked = !g.checked;
    // viewList 与 list 同源，按 _id 同步勾选状态
    const li = this.data.list.findIndex(x => x._id === g._id);
    const patch = {};
    if (li >= 0) patch[`list[${li}].checked`] = checked;
    patch[`viewList[${idx}].checked`] = checked;
    this.setData(patch);
    const sel = checked ? this.data.selIds.concat(g._id) : this.data.selIds.filter(x => x !== g._id);
    this.setData({ selIds: sel, selCount: sel.length });
    this.buildGroups(this.data.viewList);   // v3.6 刷新分组勾选态
  },

  selectAll() {
    const all = this.data.selIds.length === this.data.viewList.length && this.data.viewList.length > 0;
    const viewList = this.data.viewList.map(g => ({ ...g, checked: !all }));
    const selIds = all ? [] : viewList.map(g => g._id);
    const list = this.data.list.map(g => {
      const v = viewList.find(x => x._id === g._id);
      return { ...g, checked: v ? v.checked : false };
    });
    this.setData({ viewList, list, selIds, selCount: selIds.length });
    this.buildGroups(viewList);
  },

  // v3.6 按款勾选：点同款卡的勾选框 = 整款全部规格一起选/取消
  toggleSpuSelect(e) {
    const card = this.findCard(e.currentTarget.dataset.key);
    if (!card) return;
    const target = !card.allSelected;
    const ids = card.skus.map(x => x._id);
    const hit = g => ids.includes(g._id);
    const list = this.data.list.map(g => hit(g) ? { ...g, checked: target } : g);
    const viewList = this.data.viewList.map(g => hit(g) ? { ...g, checked: target } : g);
    // selIds 以全量 list 为准（搜索过滤不丢已选项）
    const selIds = list.filter(g => g.checked).map(g => g._id);
    this.setData({ list, viewList, selIds, selCount: selIds.length });
    this.buildGroups(viewList);
  },

  async batchCategory(e) {
    if (!this.data.selIds.length) return wx.showToast({ title: '请先勾选商品', icon: 'none' });
    const category = this.data.categories[Number(e.detail.value)];
    try {
      const r = await call('goods', { action: 'batchUpdate', ids: this.data.selIds, category });
      wx.showToast({ title: `已改 ${r.updated} 个`, icon: 'success' });
      this.setData({ batchMode: false, selIds: [], selCount: 0 });
      this.load();
    } catch (e) { /* toast */ }
  },

  async batchPrice() {
    if (!this.data.selIds.length) return wx.showToast({ title: '请先勾选商品', icon: 'none' });
    const r = await new Promise(resolve => {
      wx.showModal({
        title: `批量改售价（${this.data.selIds.length} 个）`,
        editable: true,
        placeholderText: '输入统一售价，如 29.9',
        success: res => resolve(res.confirm ? res.content : null)
      });
    });
    if (!r) return;
    const price = Number(r);
    if (!(price >= 0)) return wx.showToast({ title: '价格不合法', icon: 'none' });
    try {
      const res = await call('goods', { action: 'batchUpdate', ids: this.data.selIds, salePrice: price });
      wx.showToast({ title: `已改 ${res.updated} 个`, icon: 'success' });
      this.setData({ batchMode: false, selIds: [], selCount: 0 });
      this.load();
    } catch (e) { /* toast */ }
  },

  // v3.8 批量改品牌：输入即改，直接点确定（不填）= 清除品牌
  async batchBrand() {
    if (!this.data.selIds.length) return wx.showToast({ title: '请先勾选商品', icon: 'none' });
    const r = await new Promise(resolve => {
      wx.showModal({
        title: `批量改品牌（${this.data.selIds.length} 个）`,
        editable: true,
        placeholderText: '输入品牌，如 Apple；不填直接确定 = 清除品牌',
        success: res => resolve(res.confirm ? res.content : null)
      });
    });
    if (r === null) return;   // 取消
    try {
      const res = await call('goods', { action: 'batchUpdate', ids: this.data.selIds, brand: r.trim() });
      wx.showToast({ title: `已改 ${res.updated} 个`, icon: 'success' });
      this.setData({ batchMode: false, selIds: [], selCount: 0 });
      this.load();
    } catch (e) { /* toast */ }
  },

  // v3.8.1 批量管理：导出勾选的商品到 Excel（改完可覆盖导回）
  exportSelected() {
    if (!this.data.selIds.length) return wx.showToast({ title: '请先勾选商品', icon: 'none' });
    wx.showModal({
      title: '导出所选商品',
      content: `将导出 ${this.data.selIds.length} 条商品档案（含商品ID），在 Excel 里修改后用「选文件导入」可覆盖更新。`,
      confirmText: '导出',
      success: r => { if (r.confirm) this.exportGoods(this.data.selIds); }
    });
  },

  async batchRemove() {
    if (!this.data.selIds.length) return wx.showToast({ title: '请先勾选商品', icon: 'none' });
    const ok = await new Promise(resolve => {
      wx.showModal({
        title: '批量删除商品',
        content: `将删除 ${this.data.selIds.length} 个商品档案，不可恢复。有库存或串码在流转的会自动跳过。`,
        confirmText: '删除',
        success: r => resolve(r.confirm)
      });
    });
    if (!ok) return;
    try {
      const res = await call('goods', { action: 'batchRemove', ids: this.data.selIds });
      if (res.skipped && res.skipped.length) {
        wx.showModal({
          title: `已删除 ${res.removed} 个，跳过 ${res.skipped.length} 个`,
          content: res.skipped.map(s => `${s.name}：${s.reason}`).join('\n'),
          showCancel: false
        });
      } else {
        wx.showToast({ title: `已删除 ${res.removed} 个`, icon: 'success' });
      }
      this.setData({ batchMode: false, selIds: [], selCount: 0 });
      this.load();
    } catch (e) { /* toast */ }
  },

  // ===== 批量导入 =====
  openImport() { this.setData({ showImport: true, importText: '' }); },
  closeImport() { this.setData({ showImport: false }); },
  // v3.9.2 「批量修改」独立入口：导出→改→导回，只做更新
  openModify() { this.setData({ showModify: true }); },
  closeModify() { this.setData({ showModify: false }); },
  onImportText(e) { this.setData({ importText: e.detail.value }); },

  async doImport() {
    const raw = (this.data.importText || '').trim();
    if (!raw) return wx.showToast({ title: '请粘贴商品数据', icon: 'none' });
    const cats = this.data.categories;
    const items = raw.split(/\r?\n/).map(line => {
      const c = line.split(/[,，\t]/).map(x => x.trim());
      if (!c[0]) return null;
      const yes = ['是', '1', 'true', 'y', 'Y'].includes(c[5] || '');
      return {
        name: c[0], category: cats.includes(c[1]) ? c[1] : (c[1] || '配件'),
        costPrice: Number(c[2] || 0), salePrice: Number(c[3] || 0),
        spec: c[4] || '', isSerial: yes,
        version: (VERSIONS.includes(c[6]) ? c[6] : (c[6] || ''))  // 第7列版本，选填
      };
    }).filter(Boolean);
    if (!items.length) return wx.showToast({ title: '没解析到有效行', icon: 'none' });
    try {
      wx.showLoading({ title: '导入中' });
      const res = await call('goods', { action: 'batchCreate', items });
      wx.hideLoading();
      let msg = `成功导入 ${res.created} 条`;
      if (res.skipped && res.skipped.length) msg += `，跳过 ${res.skipped.length} 条（重名/空名称）`;
      wx.showModal({ title: '导入完成', content: msg, showCancel: false });
      this.setData({ showImport: false, importText: '' });
      this.load();
    } catch (e) { wx.hideLoading(); }
  },

  // ===== v3.7 Excel 导入 =====
  // 下载模板：云函数生成 xlsx 传云存储 → 下载打开（可转发到电脑/聊天）
  async downloadTemplate() {
    try {
      wx.showLoading({ title: '生成模板中' });
      const r = await call('goods', { action: 'excelTemplate' });
      const dl = await new Promise((resolve, reject) =>
        wx.cloud.downloadFile({ fileID: r.fileID, success: resolve, fail: reject }));
      wx.hideLoading();
      // v3.19.42 另存为中文语义名，避免随机临时名乱码
      await openNamedXlsx(dl.tempFilePath, '商品导入模板_' + ymdLocal() + '.xlsx');
      wx.showToast({ title: '已打开模板', icon: 'none' });
    } catch (e) {
      wx.hideLoading();
      wx.showModal({
        title: '模板获取失败',
        content: (e.message || 'goods 云函数报错') + '\n\n若反复出现，请右键 goods 云函数 →「上传并部署：云端安装依赖」（需要 xlsx 包）',
        showCancel: false
      });
    }
  },

  // v3.9.2 批量录入（新建）：只接受新建模板
  importExcelCreate() { return this._importExcel('create'); },
  // v3.9.2 批量修改（覆盖）：只接受导出商品表
  importExcelUpdate() { return this._importExcel('update'); },

  // 选 Excel 文件（从聊天记录/文件管理器）→ 传云存储 → 云函数解析
  async _importExcel(mode) {
    const pick = await new Promise(resolve => {
      wx.chooseMessageFile({
        count: 1, type: 'file', extension: ['xlsx'],
        success: r => resolve(r.tempFiles[0]), fail: () => resolve(null)
      });
    });
    if (!pick) return;
    if (!/\.xlsx$/i.test(pick.name || '')) return wx.showToast({ title: '请选择 .xlsx 文件', icon: 'none' });
    try {
      wx.showLoading({ title: '上传解析中' });
      let up;
      try {
        up = await new Promise((resolve, reject) =>
          wx.cloud.uploadFile({
            cloudPath: `excel-import/goods-${Date.now()}.xlsx`,
            filePath: pick.path, success: resolve, fail: reject
          }));
      } catch (uerr) {
        wx.hideLoading();
        return wx.showModal({ title: '文件上传失败', content: (uerr.errMsg || uerr.message || '网络异常，请重试'), showCancel: false });
      }
      let r;
      try {
        r = await call('goods', { action: 'excelImport', fileID: up.fileID, mode });
      } catch (ferr) {
        wx.hideLoading();
        // 云函数报错最常见：goods 未重新部署或部署时没装 xlsx 依赖
        wx.showModal({
          title: '解析失败',
          content: 'goods 云函数报错：' + (ferr.message || '未知错误') + '\n\n若提示模块/xlsx 相关错误，请右键 goods →「上传并部署：云端安装依赖」后重试',
          showCancel: false
        });
        return;
      }
      wx.hideLoading();
      let msg;
      if (mode === 'update') {
        msg = `已更新 ${r.updated || 0} 条商品档案`;
        if (r.missCount) msg += `\n${r.missCount} 条商品已不存在（已删除？）未更新`;
      } else {
        // v3.9.4 修复：散件数用云端真实统计（原 createdSkus-createdSpu 会把多规格款的规格数误算成散件）
        const single = r.singles != null ? r.singles : (r.createdSkus || 0) - (r.createdSpu || 0);
        msg = `导入完成：新建 ${r.createdSpu || 0} 款多规格商品、${single} 个单规格散件，共 ${r.createdSkus || 0} 条商品档案`;
        if (r.skipped && r.skipped.length) msg += `\n跳过 ${r.skipped.length} 条（库中已有）：${r.skipped.slice(0, 2).join('；')}${r.skipped.length > 2 ? '…' : ''}`;
      }
      if (r.errors && r.errors.length) msg += `\n错误行：${r.errors.slice(0, 2).join('；')}${r.errors.length > 2 ? '…' : ''}`;
      wx.showModal({ title: mode === 'update' ? '批量修改结果' : 'Excel 导入结果', content: msg, showCancel: false });
      this.setData({ showImport: false, showModify: false });
      this.load();
    } catch (e) {
    wx.hideLoading();
    wx.showModal({ title: '导入异常', content: (e.message || '未知错误') + '\n\n若反复出现，请右键 goods 云函数 →「上传并部署：云端安装依赖」', showCancel: false });
  }
  },

  // v3.8 导出商品表：云端生成带商品ID的 xlsx → 下载打开，改完可「选文件导入」覆盖
  // v3.8.1 ids 非空 = 批量管理里导出所选；空 = 全量导出
  // 注意：bindtap 直调时第一个参数是事件对象（v3.8.2 踩坑），必须归一为数组
  async exportGoods(ids) {
    if (!Array.isArray(ids)) ids = [];   // 事件对象/undefined → 全量
    try {
      wx.showLoading({ title: '导出中' });
      const r = await call('goods', { action: 'excelExport', ids });
      const dl = await new Promise((resolve, reject) =>
        wx.cloud.downloadFile({ fileID: r.fileID, success: resolve, fail: reject }));
      wx.hideLoading();
      // v3.19.42 文件名与内容关联：所选→「商品档案_所选N条_日期」，全部→「商品档案_全部_日期」
      const gName = (ids && ids.length)
        ? '商品档案_所选' + ids.length + '条_' + ymdLocal() + '.xlsx'
        : '商品档案_全部_' + ymdLocal() + '.xlsx';
      await openNamedXlsx(dl.tempFilePath, gName);
      wx.showToast({ title: `已导出 ${r.count} 条${ids && ids.length ? '（所选）' : ''}`, icon: 'none' });
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '导出失败', content: (e.message || 'goods 云函数报错') + '\n\n若反复出现，请右键 goods →「上传并部署：云端安装依赖」', showCancel: false });
    }
  },

  // ===== 串码档案（店长专用：丢机后按 IMEI 追溯）=====
  switchStatus(e) {
    this.setData({ serialStatus: e.currentTarget.dataset.s });
    this.loadSerials();
  },

  // v3.18.17 ⓘ 点击：显示该串码对应商品的详情（品牌/商品/状态/售价/进价）
  showSerialInfo(e) {
    const s = this.data.serials[Number(e.currentTarget.dataset.i)];
    if (!s) return;
    wx.showModal({ title: s.imei, content: s.infoText, showCancel: false, confirmText: '知道了' });
  },

  async loadSerials() {
    if (!this.data.isOwner) return;
    this.setData({ serialLoading: true });
    try {
      const list = await call('inventory', { action: 'serials', keyword: (this.data.keyword || '').trim(), status: this.data.serialStatus });
      list.forEach(s => {
        s.costYuan = fen2yuan(s.costPrice);
        s.saleYuan = fen2yuan(s.gSale);
        // v3.18.17 入库时间精确到分
        const t = s.createTime ? new Date(s.createTime) : null;
        const p2 = n => (n < 10 ? '0' + n : '' + n);
        s.inTime = t ? `${t.getMonth() + 1}-${t.getDate()} ${p2(t.getHours())}:${p2(t.getMinutes())}` : '';
        // ⓘ 点击展示的详情文案：品牌 / 商品 / 进售价 / 状态
        s.infoText = [
          s.gBrand ? '品牌：' + s.gBrand : '',
          s.gName ? '商品：' + s.gName : '',
          '状态：' + (s.status || ''),
          s.gSale ? '售价：¥' + s.saleYuan : '',
          s.costYuan ? '进价：¥' + s.costYuan : ''
        ].filter(Boolean).join('\n') || '暂无商品信息';
      });
      this.setData({ serials: list, serialLoading: false });
    } catch (e) { this.setData({ serialLoading: false }); }
  }
});
