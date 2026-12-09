// 云函数 goods：商品档案增查（串码/非串码）
// v1.6 权限：查看所有角色可（店员端剔除进价）；新建商品仅店长/值班管理
const cloud = require('wx-server-sdk');
const XLSX = require('xlsx');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

async function getViewer() {
  const { OPENID } = cloud.getWXContext();
  const u = await db.collection('users').where({ openid: OPENID }).get();
  const user = u.data[0] || {};
  const role = user.role || 'staff';
  const perms = user.permissions || [];
  const canPrice = role === 'owner' || role === 'manager' ||
    perms.some(p => ['purchase', 'stockcheck', 'procurement'].includes(p));
  return { role, perms, canPrice };
}

const stripCost = g => { const c = { ...g }; delete c.costPrice; return c; };

exports.main = async (event) => {
  const { action } = event;
  if (action === 'list') return list(event);
  if (action === 'create') return create(event);
  if (action === 'createSpu') return createSpu(event);
  if (action === 'addSkus') return addSkus(event);    // v3.5 增补规格
  if (action === 'excelImport') return excelImport(event);  // v3.7 Excel 批量建档
  if (action === 'excelExport') return excelExport(event);  // v3.8 导出商品表（v3.8.1 可选）
  if (action === 'excelTemplate') return excelTemplate();   // v3.7 下载导入模板
  if (action === 'copySpu') return copySpu(event);    // v3.5 复制整款
  if (action === 'update') return update(event);
  if (action === 'batchCreate') return batchCreate(event);
  if (action === 'batchUpdate') return batchUpdate(event);
  if (action === 'batchRemove') return batchRemove(event);
  if (action === 'mergeSameName') return mergeSameName(event);  // v3.19.9 一键合并同名散件到 SPU
  return { code: 1, msg: '未知操作' };
};

async function list(event) {
  const viewer = await getViewer();
  const { keyword = '', category = '' } = event;
  const where = {};
  if (category) where.category = category;
  let query = db.collection('goods');
  if (keyword) {
    // v3.18.6 关键词正则转义（用户输入 + . ( 等符号不再报错）；新增品牌/规格匹配，统一大小写不敏感（options:'i'）
    const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const kw = esc(keyword.trim());
    query = query.where(_.or([
      { name: db.RegExp({ regexp: kw, options: 'i' }) },
      { brand: db.RegExp({ regexp: kw, options: 'i' }) },   // v3.18.6 按品牌名搜索（如输入 oppo / OPPO 都能命中）
      { model: db.RegExp({ regexp: kw, options: 'i' }) },
      { spec: db.RegExp({ regexp: kw, options: 'i' }) },    // 规格文字也纳入搜索
      { barcode: keyword }
    ]));
  }
  const res = await query.orderBy('createTime', 'desc').limit(100).get();

  // v2.4.4 串码商品实时可用台数（在库+回收），开单页「可用」不再显示 0
  const $ = db.command.aggregate;
  const serialIds = res.data.filter(g => g.isSerial).map(g => g._id);
  const tally = {};
  if (serialIds.length) {
    const agg = await db.collection('serials').aggregate()
      .match({ goodsId: _.in(serialIds), status: _.in(['在库', '回收']) })
      .group({ _id: '$goodsId', total: $.sum(1) })
      .end();
    agg.list.forEach(r => { tally[r._id] = r.total; });
  }

  // displayName：名称(版本) 规格，开单/入库/盘点统一用它展示
  const data = res.data.map(g => {
    const head = g.version ? `${g.name}(${g.version})` : g.name;
    const d = { ...g,
      displayName: [head, g.spec].filter(Boolean).join(' '),
      available: g.isSerial ? (tally[g._id] || 0) : (g.stock || 0)
    };
    return viewer.canPrice ? d : stripCost(d);
  });
  return { code: 0, data, canPrice: viewer.canPrice };
}

async function create(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可新建商品' };
  }
  const { name, brand, model, spec, version, isSerial, costPrice, salePrice, category, barcode } = event;
  if (!name) return { code: 1, msg: '商品名称为空' };
  // 金额以分存储
  const doc = {
    name, brand: brand || '', model: model || '', spec: spec || '',
    version: version || '',
    isSerial: !!isSerial, category: category || '配件',
    costPrice: Math.round(Number(costPrice || 0) * 100),
    salePrice: Math.round(Number(salePrice || 0) * 100),
    barcode: barcode || '',
    stock: 0,           // 非串码商品数量；串码商品实时按 serials 统计
    status: 'on',
    createTime: db.serverDate()
  };
  const r = await db.collection('goods').add({ data: doc });
  return { code: 0, data: { _id: r._id } };
}

// v2.4 方案B：创建 SPU + 一次生成全部 SKU
// combos: [{ spec, costPrice, salePrice }]，每个组合一条独立 SKU（独立价格/库存/串码）
// 同款 SKU 用 spuId 归组；老数据没有 spuId 自动视为「散件商品」，无需迁移
async function createSpu(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可创建商品' };
  }
  const { name, brand, model, category, isSerial, version, barcode, combos = [] } = event;
  if (!name || !String(name).trim()) return { code: 1, msg: '商品名称为空' };
  if (!combos.length) return { code: 1, msg: '没有可生成的规格组合' };
  if (combos.length > 50) return { code: 1, msg: '单次最多生成 50 个规格' };

  const spuId = 'spu' + Date.now() + Math.floor(Math.random() * 1000);
  // v3.19.34 规格组结构随档案保存（组名+值），供日后增补规格时自动沿用组名，避免每次组名不一致
  const specGroups = (Array.isArray(event.specGroups) ? event.specGroups : [])
    .map(d => ({ name: String((d && d.name) || '').trim(), values: Array.isArray(d.values) ? d.values.map(v => String(v)).filter(Boolean) : [] }))
    .filter(d => d.name);
  const base = {
    name: String(name).trim(), brand: brand || '', model: model || '',
    version: version || '', spuId, isSerial: !!isSerial,
    category: category || '配件', barcode: barcode || '',
    specGroups,
    stock: 0, status: 'on', createTime: db.serverDate()
  };
  for (const c of combos) {
    await db.collection('goods').add({ data: {
      ...base,
      spec: c.spec || '',
      costPrice: Math.round(Number(c.costPrice || 0) * 100),
      salePrice: Math.round(Number(c.salePrice || 0) * 100)
    }});
  }
  return { code: 0, data: { spuId, created: combos.length } };
}

// v3.8 导出全部商品档案（每格带当前值，改完可直接覆盖导回）
async function excelExport(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可导出' };
  }
  // v3.8.1 传了 ids = 只导出勾选的商品（批量管理「导出所选」）；不传 = 全量
  const ids = Array.isArray(event && event.ids) ? event.ids.filter(Boolean) : [];
  const res = ids.length
    ? await db.collection('goods').where({ _id: _.in(ids) }).limit(1000).get()
    : await db.collection('goods').limit(1000).get();
  const rows = [['商品ID', '名称', '分类', '品牌', '型号', '规格', '进价(元)', '售价(元)', '条码', '版本', '是否串码']];
  res.data.forEach(g => rows.push([
    g._id, g.name || '', g.category || '', g.brand || '', g.model || '', g.spec || '',
    (g.costPrice || 0) / 100, (g.salePrice || 0) / 100, g.barcode || '', g.version || '',
    g.isSerial ? '是' : '否'
  ]));
  // v3.8.3 加「填写说明」sheet：使用者不是开发，必须说明空格语义与危险操作
  const tips = [
    ['商品数据修改说明（导出→修改→导入覆盖）'],
    [''],
    ['【怎么用】'],
    ['1. 在「商品数据」工作表里直接修改你要改的单元格，不要删列、不要调整列顺序'],
    ['2. 改完保存，把文件发到微信任意聊天（或文件管理器）'],
    ['3. 回到小程序：商品管理 → 批量录入 → 选文件导入，选中这个文件即可覆盖更新'],
    [''],
    ['【关键规则 · 空格与清空】'],
    ['4. 单元格留空 = 保持原值不动。想改哪格就填哪格，没动的格子不受影响'],
    ['5. 想「清空/删掉」某个内容（如品牌、型号、条码），在该格填一个减号 - 即可（填 无 也可以）'],
    ['6. 第 1 列「商品ID」请勿修改或删除，导入时靠它找到对应商品；没有 ID 的行会被跳过（不会新建商品）'],
    ['7. 想新建商品请用「下载模板」，不要在这张表里加行'],
    [''],
    ['【各列填写规范】'],
    ['· 名称 / 型号 / 规格 / 条码：直接填文字'],
    ['· 分类：只能是 手机 / 平板 / 配件 / 周边 / 二手（填其他会报错，该行不写入）'],
    ['· 版本：只能是 国行 / 港版 / 美版 / 日版 / 韩版 / 欧版 / 其他'],
    ['· 进价(元) / 售价(元)：只填数字，不带 ¥ 符号'],
    ['· 是否串码：填 是 或 否（串码商品入库要录 IMEI，配件类一般为 否）'],
    [''],
    ['【举例说明】'],
    ['原来是「Apple」，格子里填「Apple」→ 不变；填「Apple苹果」→ 改成新内容；填「-」→ 品牌被清空'],
    [''],
    ['【注意】'],
    ['8. 修改商品档案不会影响已有库存与串码，库存需在库存页入库/盘点调整'],
    ['9. 单次导入最多 500 行；商品较多时建议用批量管理勾选后「导出所选」，只改需要改的部分'],
    ['10. 导入前建议保留本次导出文件作为备份；改错了把备份文件原样导回即可恢复（商品ID 未变，可按原值覆盖）']
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), '商品数据');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(tips), '填写说明');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const up = await cloud.uploadFile({
    cloudPath: `templates/goods-export-${Date.now()}.xlsx`,
    fileContent: buf
  });
  return { code: 0, data: { fileID: up.fileID, count: res.data.length } };
}

// v3.7 生成 Excel 导入模板：上传云存储返回 fileID，前端打开/转发
const EXCEL_COLS = ['名称', '分类', '品牌', '型号', '规格', '进价(元)', '售价(元)', '条码', '版本', '是否串码'];
async function excelTemplate() {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可导入' };
  }
  const sample = [
    ['iPhone 13', '手机', 'Apple', 'iPhone 13', '黑色 128G', 4500, 4999, '', '国行', '是'],
    ['', '', '', '', '白色 256G', 4900, 5499, '', '', '是'],
    ['', '', '', '', '蓝色 128G', 4500, 4899, '', '', '是'],
    ['钢化膜', '配件', '', '通用', 'iPhone 12/13', 3, 15, '6901234567890', '', '否'],
    ['充电头', '配件', '', '20W', '快充头', 12, 39, '', '', '否']
  ];
  const tips = [
    ['商品批量导入模板 · 填写说明'],
    ['1. 第 1 行是表头，请勿修改列顺序；从第 2 行开始填数据'],
    ['2. 空单元格 = 沿用上一行的值（同款商品只需在第一行写名称/分类等，规格行留空即可）'],
    ['3. 名称+版本 相同的多行会自动归为同一款（一个 SPU），每行是一个规格'],
    ['4. 「分类」需与系统里已有分类名一致（手机/平板/配件/二手/周边等），不一致默认归入「配件」'],
    ['5. 「版本」可用：国行/港版/美版/日版/韩版/欧版/其他'],
    ['6. 「是否串码」填 是 的商品按台管理（入库要录 IMEI），配件类填 否'],
    ['7. 进价售价填数字（元），不需要带 ¥ 符号；条码选填'],
    ['8. 填完后把文件发到微信聊天（或文件管理器），在小程序里选「从聊天选文件」导入']
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([EXCEL_COLS, ...sample]), '导入数据');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(tips), '填写说明');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const up = await cloud.uploadFile({
    cloudPath: `templates/goods-import-${Date.now()}.xlsx`,
    fileContent: buf
  });
  return { code: 0, data: { fileID: up.fileID } };
}

// v3.7 Excel 批量建档：下载文件→解析→空格继承上行→同款归组→建 SPU/散件
async function excelImport(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可批量录入商品' };
  }
  const fileID = event.fileID;
  if (!fileID) return { code: 1, msg: '缺少文件' };
  let buf;
  try {
    const dl = await cloud.downloadFile({ fileID });
    buf = dl.fileContent;
  } catch (e) { return { code: 1, msg: '文件下载失败，请重试' }; }
  let wb;
  try { wb = XLSX.read(buf, { type: 'buffer' }); }
  catch (e) { return { code: 1, msg: '文件解析失败，请使用模板格式的 .xlsx 文件' }; }
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (!rows.length) return { code: 1, msg: '表格是空的' };

  // 表头定位：第一行含「名称」即表头行（兼容说明行在前的写法）
  const VERSIONS = ['国行', '港版', '美版', '日版', '韩版', '欧版', '其他'];
  let headIdx = rows.findIndex(r => String(r[0] || '').includes('名称'));
  if (headIdx < 0) headIdx = 0;
  // v3.7.2 分类为前端固定列表（无 categories 集合），与 goods.js data.categories 保持一致
  const cats = ['手机', '平板', '配件', '周边', '二手'];

  // ===== v3.8 覆盖更新模式：导出表的表头带「商品ID」，按 ID 逐行更新，空格=保持原值 =====
  const header = rows[headIdx].map(x => String(x || '').trim());
  // v3.9.2 入口分离：create=只建新（拒收导出表）；update=只改旧（必须是导出表）；auto=自动识别
  const mode = ['create', 'update'].includes(event.mode) ? event.mode : 'auto';
  if (mode === 'create' && header[0] === '商品ID') {
    return { code: 1, msg: '这是「导出商品表」文件，请到「批量修改」里导入' };
  }
  if (mode === 'update' && header[0] !== '商品ID') {
    return { code: 1, msg: '这是新建模板文件（缺少商品ID列），请到「批量录入」里导入' };
  }
  if (header[0] === '商品ID') {
    const updates = [];
    const upErrors = [];
    for (let i = headIdx + 1; i < rows.length; i++) {
      const r = rows[i].map(x => String(x == null ? '' : x).trim());
      if (!r[0]) continue;   // 无 ID 的行跳过（不允许通过更新模式新建）
      // v3.9 语义：空=保持原值；填 - / － / 无 = 清空该字段；其他=改为该值
      const CLEAR = ['-', '－', '—', '无', '/'];
      const isClear = v => CLEAR.includes(v);
      const patch = {};
      if (r[1]) patch.name = isClear(r[1]) ? '' : r[1];
      if (r[2]) { if (!cats.includes(r[2])) upErrors.push(`第${i + 1}行：分类「${r[2]}」不在系统分类中`); else patch.category = r[2]; }
      if (r[3] !== '') patch.brand = isClear(r[3]) ? '' : r[3];
      if (r[4]) patch.model = isClear(r[4]) ? '' : r[4];
      if (r[5]) patch.spec = isClear(r[5]) ? '' : r[5];
      if (r[6] !== '' && !isNaN(Number(r[6]))) patch.costPrice = Math.round(Number(r[6]) * 100);
      if (r[7] !== '' && !isNaN(Number(r[7]))) patch.salePrice = Math.round(Number(r[7]) * 100);
      if (r[8]) patch.barcode = isClear(r[8]) ? '' : r[8];
      if (r[9]) { if (!VERSIONS.includes(r[9])) upErrors.push(`第${i + 1}行：版本应为 国行/港版/美版/日版/韩版/欧版/其他`); else patch.version = r[9]; }
      if (r[10]) patch.isSerial = ['是', '1', 'true', 'y', 'Y'].includes(r[10]);
      if (!Object.keys(patch).length) continue;
      updates.push({ id: r[0], patch });
    }
    if (updates.length > 500) return { code: 1, msg: `单次最多更新 500 行（当前 ${updates.length} 行），请分批` };
    let updated = 0;
    const missIds = [];
    for (const u of updates) {
      const r2 = await db.collection('goods').doc(u.id).update({ data: u.patch }).catch(() => null);
      if (r2 && r2.stats && r2.stats.updated) updated++; else missIds.push(u.id);
    }
    return { code: 0, data: { updated, missCount: missIds.length, errors: upErrors.slice(0, 10) } };
  }

  // 逐行解析 + 空格继承上一行（fill-down，进货单同款只写一次）
  const items = [];
  const errors = [];
  let prev = {};
  for (let i = headIdx + 1; i < rows.length; i++) {
    const r = rows[i].map(x => String(x == null ? '' : x).trim());
    if (!r[0] && !r[4] && !r[5] && !r[6]) continue;   // 空行跳过
    const row = {
      name: r[0] || prev.name, category: r[1] || prev.category,
      brand: r[2] || prev.brand || '', model: r[3] || prev.model || '',
      spec: r[4], costPrice: Number(r[5] || 0), salePrice: Number(r[6] || 0),
      barcode: r[7] || prev.barcode || '',
      version: VERSIONS.includes(r[8]) ? r[8] : (r[8] ? '' : (prev.version || '')),
      isSerial: ['是', '1', 'true', 'y', 'Y'].includes(r[9])
    };
    if (!row.name) { errors.push(`第${i + 1}行：缺少名称`); continue; }
    if (!row.spec) { errors.push(`第${i + 1}行：缺少规格`); continue; }
    if (!row.salePrice) { errors.push(`第${i + 1}行：${row.spec} 缺少售价`); continue; }
    if (!cats.includes(row.category)) row.category = '配件';
    prev = row;
    items.push(row);
  }
  if (!items.length) return { code: 1, msg: '没有解析到有效数据行' + (errors.length ? '：' + errors.slice(0, 3).join('；') : '') };
  if (items.length > 500) return { code: 1, msg: `单次最多导入 500 行（当前 ${items.length} 行），请分批` };

  // 同款归组：名称+版本（与商品列表分组口径一致）
  const groups = {};
  const order = [];
  items.forEach(it => {
    const key = it.name + '|' + (it.version || '');
    if (!groups[key]) { groups[key] = { name: it.name, version: it.version, category: it.category, isSerial: it.isSerial, brand: it.brand, model: it.model, barcode: it.barcode, combos: [] }; order.push(key); }
    groups[key].combos.push({ spec: it.spec, costPrice: it.costPrice, salePrice: it.salePrice });
  });

  // 与库里已有同款比对：已存在的 spec 跳过
  const skipped = [];
  let createdSkus = 0, createdSpu = 0, singles = 0;   // v3.9.4 singles 真实统计散件数
  for (const key of order) {
    const g = groups[key];
    const existRes = await db.collection('goods').where({ name: g.name, version: g.version || '' }).limit(100).get();
    const existSpecs = new Set(existRes.data.map(x => (x.spec || '').trim()));
    const fresh = g.combos.filter(c => !existSpecs.has((c.spec || '').trim()));
    g.combos.filter(c => existSpecs.has((c.spec || '').trim())).forEach(c => skipped.push(`${g.name} ${c.spec}（库中已有）`));
    if (!fresh.length) continue;
    // v3.9.3 批量写入（原来逐条 add 行多会超 3s 限制）
    const mkDoc = c => ({
      name: g.name, brand: g.brand, model: g.model, version: g.version,
      category: g.category, isSerial: g.isSerial, barcode: g.barcode || '',
      spec: c.spec, costPrice: Math.round(c.costPrice * 100), salePrice: Math.round(c.salePrice * 100),
      stock: 0, status: 'on', createTime: new Date()
    });
    if (fresh.length === 1) {
      await db.collection('goods').add({ data: mkDoc(fresh[0]) });
      createdSkus++;
      singles++;   // v3.9.4 单规格散件 +1
    } else {
      const spuId = 'spu' + Date.now() + Math.floor(Math.random() * 1000);
      await db.collection('goods').add({ data: fresh.map(c => ({ ...mkDoc(c), spuId })) });
      createdSkus += fresh.length;
      createdSpu++;
    }
  }
  return { code: 0, data: { createdSpu, createdSkus, singles, skipped, errors: errors.slice(0, 10) } };
}

// v3.5 增补规格：给已有 SPU 加 SKU（新进颜色/漏建规格），已存在的 spec 自动跳过不重复建
async function addSkus(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可增补规格' };
  }
  const { spuId, combos = [] } = event;
  if (!spuId) return { code: 1, msg: '该款为旧版散件（无同款标识），请用编辑单独修改' };
  if (!combos.length) return { code: 1, msg: '没有可增补的规格' };
  if (combos.length > 50) return { code: 1, msg: '单次最多增补 50 个规格' };

  const existRes = await db.collection('goods').where({ spuId }).limit(100).get();
  if (!existRes.data.length) return { code: 1, msg: '同款商品不存在' };
  const b = existRes.data[0];
  // v3.19.34 若前端带了新的规格组结构，写回同款全部 SKU，供下次增补沿用（组名稳定）
  let specGroupsPatch;
  if (Array.isArray(event.specGroups)) {
    specGroupsPatch = event.specGroups
      .map(d => ({ name: String((d && d.name) || '').trim(), values: Array.isArray(d.values) ? d.values.map(v => String(v)).filter(Boolean) : [] }))
      .filter(d => d.name);
  }
  const existSpecs = new Set(existRes.data.map(x => (x.spec || '').trim()));
  const created = [];
  const skipped = [];
  const docs = [];
  for (const c of combos) {
    const spec = String(c.spec || '').trim();
    if (!spec) { skipped.push({ spec: '(空)', reason: '规格为空' }); continue; }
    if (existSpecs.has(spec)) { skipped.push({ spec, reason: '已存在' }); continue; }
    docs.push({
      name: b.name, brand: b.brand || '', model: b.model || '',
      version: b.version || '', spuId, isSerial: !!b.isSerial,
      category: b.category || '配件', barcode: b.barcode || '',
      spec,
      specGroups: specGroupsPatch || b.specGroups || [],
      costPrice: Math.round(Number(c.costPrice || 0) * 100),
      salePrice: Math.round(Number(c.salePrice || 0) * 100),
      stock: 0, status: 'on', createTime: new Date()
    });
    existSpecs.add(spec);
    created.push(spec);
  }
  if (docs.length) await db.collection('goods').add({ data: docs });   // v3.9.3 批量写入
  // v3.19.34 规格组结构写回同款全部 SKU（含老规格），下次增补自动沿用最新组名+值
  if (specGroupsPatch) {
    for (const g of existRes.data) {
      try { await db.collection('goods').doc(g._id).update({ data: { specGroups: specGroupsPatch } }); } catch (e) { /* 单个失败不影响主流程 */ }
    }
  }
  return { code: 0, data: { created: created.length, skipped } };
}

// v3.5 复制整款：整组 SKU（含逐规格进售价）复制为新的一卡，换名称/版本，库存从 0 开始
async function copySpu(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可复制商品' };
  }
  const { spuId, name, version } = event;
  if (!spuId) return { code: 1, msg: '该款为旧版散件（无同款标识），不支持整款复制' };
  const src = await db.collection('goods').where({ spuId }).limit(100).get();
  if (!src.data.length) return { code: 1, msg: '同款商品不存在' };
  const b = src.data[0];
  const newName = String(name || b.name || '').trim();
  if (!newName) return { code: 1, msg: '新名称不能为空' };
  const newSpuId = 'spu' + Date.now() + Math.floor(Math.random() * 1000);
  for (const g of src.data) {
    await db.collection('goods').add({ data: {
      name: newName, brand: b.brand || '', model: b.model || '',
      version: version || '', spuId: newSpuId, isSerial: !!b.isSerial,
      category: b.category || '配件', barcode: '',
      spec: g.spec || '',
      specGroups: g.specGroups || b.specGroups || [],   // v3.19.34 副本沿用规格组结构
      costPrice: g.costPrice || 0, salePrice: g.salePrice || 0,
      stock: 0, status: 'on', createTime: db.serverDate()
    }});
  }
  return { code: 0, data: { spuId: newSpuId, created: src.data.length } };
}

// v1.9 编辑商品：改名称/分类/品牌/型号/规格/进价/售价/串码属性
// 安全约束：串码属性变更需库存为空（在途数据会错乱），分类可任意修正
async function update(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可编辑商品' };
  }
  const { id, name, brand, model, spec, version, category, isSerial, costPrice, salePrice, barcode } = event;
  if (!id) return { code: 1, msg: '缺少商品 ID' };

  const cur = await db.collection('goods').doc(id).get();
  if (!cur.data) return { code: 1, msg: '商品不存在' };
  const g = cur.data;

  const patch = {};
  if (name !== undefined) {
    if (!String(name).trim()) return { code: 1, msg: '商品名称不能为空' };
    patch.name = String(name).trim();
  }
  if (brand !== undefined) patch.brand = brand;
  if (model !== undefined) patch.model = model;
  if (spec !== undefined) patch.spec = spec;
  if (version !== undefined) patch.version = version || '';
  if (category !== undefined) patch.category = category || '配件';
  if (barcode !== undefined) patch.barcode = barcode;
  if (salePrice !== undefined) patch.salePrice = Math.round(Number(salePrice || 0) * 100);
  if (costPrice !== undefined) patch.costPrice = Math.round(Number(costPrice || 0) * 100);

  // 串码属性变更校验：已有库存/串码档案时禁止切换，避免库存与档案口径错乱
  if (isSerial !== undefined && !!isSerial !== !!g.isSerial) {
    if (g.isSerial) {
      const left = await db.collection('serials')
        .where({ goodsId: id, status: _.in(['在库', '回收', '维修中']) }).count();
      if (left.total > 0) {
        return { code: 1, msg: `该商品还有 ${left.total} 台串码在流转中，不能改为非串码商品` };
      }
    } else if ((g.stock || 0) > 0) {
      return { code: 1, msg: `该商品还有 ${g.stock} 件库存，请先盘点清零再改为串码商品` };
    }
    patch.isSerial = !!isSerial;
  }

  if (!Object.keys(patch).length) return { code: 1, msg: '没有需要修改的内容' };
  await db.collection('goods').doc(id).update({ data: patch });
  return { code: 0, data: { ok: true } };
}

// ===== v2.0 批量操作 =====

// 批量新建：表格粘贴导入（名称,分类,进价,售价,规格,串码）
async function batchCreate(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可批量录入商品' };
  }
  const { items = [] } = event;
  if (!items.length) return { code: 1, msg: '没有可导入的商品' };
  if (items.length > 200) return { code: 1, msg: '单次最多导入 200 条' };

  // 查重：同名同规格视为已存在，跳过
  const exist = await db.collection('goods').limit(1000).get();
  const key = g => `${(g.name || '').trim()}|${(g.spec || '').trim()}`;
  const existKeys = new Set(exist.data.map(key));

  const created = [];
  const skipped = [];
  for (const it of items) {
    const name = String(it.name || '').trim();
    if (!name) { skipped.push({ name: '(空名称)', reason: '名称为空' }); continue; }
    const k = `${name}|${String(it.spec || '').trim()}`;
    if (existKeys.has(k)) { skipped.push({ name, reason: '同名同规格已存在' }); continue; }
    existKeys.add(k);
    const doc = {
      name, brand: it.brand || '', model: it.model || '',
      spec: it.spec || '', version: it.version || '', isSerial: !!it.isSerial,
      category: it.category || '配件',
      costPrice: Math.round(Number(it.costPrice || 0) * 100),
      salePrice: Math.round(Number(it.salePrice || 0) * 100),
      barcode: it.barcode || '',
      stock: 0, status: 'on', createTime: db.serverDate()
    };
    const r = await db.collection('goods').add({ data: doc });
    created.push(r._id);
  }
  return { code: 0, data: { created: created.length, skipped } };
}

// 批量修改：目前支持批量改分类 / 批量改售价 / 批量改进价
async function batchUpdate(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可批量修改商品' };
  }
  const { ids = [], category, salePrice, costPrice, brand } = event;
  if (!ids.length) return { code: 1, msg: '请先选择商品' };

  const patch = {};
  if (category !== undefined && category !== '') patch.category = category;
  if (brand !== undefined) patch.brand = String(brand).trim();   // v3.8 空串=清除品牌
  if (salePrice !== undefined && salePrice !== '') patch.salePrice = Math.round(Number(salePrice) * 100);
  if (costPrice !== undefined && costPrice !== '') patch.costPrice = Math.round(Number(costPrice) * 100);
  if (!Object.keys(patch).length) return { code: 1, msg: '没有要修改的字段' };

  let updated = 0;
  for (const id of ids) {
    await db.collection('goods').doc(id).update({ data: patch });
    updated++;
  }
  return { code: 0, data: { updated } };
}

// 批量删除：有库存或串码在流转的商品不允许删除，返回跳过清单
async function batchRemove(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可删除商品' };
  }
  const { ids = [] } = event;
  if (!ids.length) return { code: 1, msg: '请先选择商品' };

  const removed = [];
  const skipped = [];
  for (const id of ids) {
    const g = await db.collection('goods').doc(id).get();
    if (!g.data) { skipped.push({ name: '(不存在)', reason: '商品已删除' }); continue; }
    const serials = await db.collection('serials')
      .where({ goodsId: id, status: _.in(['在库', '回收', '维修中']) }).count();
    if (serials.total > 0) {
      skipped.push({ name: g.data.name, reason: `还有 ${serials.total} 台串码在流转中` });
      continue;
    }
    if ((g.data.stock || 0) > 0) {
      skipped.push({ name: g.data.name, reason: `还有 ${g.data.stock} 件库存` });
      continue;
    }
    await db.collection('goods').doc(id).remove();
    removed.push(g.data.name);
  }
  return { code: 0, data: { removed: removed.length, skipped } };
}

// v3.19.9 一键合并同名：把「无 spuId 的散件商品」并入「同名同分类且有 spuId 的 SPU」
// 合并 = 给散件记录写上 SPU 的 spuId；库存/串码关联 goodsId 不变，全部页面按 spuId 归组后自动合并
// 条件从严：名称完全相同 + 分类相同才合并，避免把不同类的同名散件错挂
async function mergeSameName(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '仅店长/值班管理可执行合并' };
  }
  const res = await db.collection('goods').limit(1000).get();
  const all = res.data || [];
  // 同名（+同分类）SPU 索引：取最早建的 spuId
  const spuMap = {};
  all.forEach(g => {
    if (g.spuId && g.status !== 'off') {
      const k = g.name + '|' + (g.category || '');
      if (!spuMap[k]) spuMap[k] = g.spuId;
    }
  });
  let merged = 0;
  const detail = [];
  for (const g of all) {
    if (g.spuId || g.status === 'off') continue;
    const k = g.name + '|' + (g.category || '');
    if (!spuMap[k]) continue;
    await db.collection('goods').doc(g._id).update({ data: { spuId: spuMap[k] } });
    merged++;
    detail.push(g.name + (g.spec ? '(' + g.spec + ')' : ''));
  }
  return { code: 0, data: { merged, detail: detail.slice(0, 20) } };
}
