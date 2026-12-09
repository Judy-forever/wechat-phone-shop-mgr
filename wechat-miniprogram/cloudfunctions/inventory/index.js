// 云函数 inventory：库存查询、采购入库（串码查重）、盘点（盘盈盘亏）
// v1.6 权限体系：owner 全权；manager 默认有入库/盘点；staff 需店长授权（permissions 数组）
// 进价可见性：店长/值班管理/被授权库存类权限者；纯店员端数据不含 costPrice 字段
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 取当前用户角色与授权
async function getViewer() {
  const { OPENID } = cloud.getWXContext();
  const u = await db.collection('users').where({ openid: OPENID }).get();
  const user = u.data[0] || {};
  const role = user.role || 'staff';
  const perms = user.permissions || [];
  const canPrice = role === 'owner' || role === 'manager' ||
    perms.some(p => ['purchase', 'stockcheck', 'procurement'].includes(p));
  return {
    OPENID, role, perms, canPrice,
    canPurchase: role === 'owner' || role === 'manager' || perms.includes('purchase'),
    canCheck: role === 'owner' || role === 'manager' || perms.includes('stockcheck')
  };
}

// 剔除成本字段（店员不可见进价）
const stripCost = g => { const c = { ...g }; delete c.costPrice; return c; };

exports.main = async (event) => {
  const { action } = event;
  if (action === 'list') return list();
  if (action === 'purchase') return purchase(event);
  if (action === 'batchPurchase') return batchPurchase(event);
  if (action === 'exportGoodsXlsx') return exportGoodsXlsx();
  if (action === 'exportPOXlsx') return exportPOXlsx(event);   // v3.19.40 导出采购单+退货单 Excel（v3.19.41 支持日期范围/指定单）
  if (action === 'batchImportFile') return batchImportFile(event);
  if (action === 'stockcheck') return stockcheck(event);
  if (action === 'serialCheck') return serialCheck(event);   // v3.19.36 串码盘点留痕
  if (action === 'serials') return serials(event);
  if (action === 'adjust') return adjust(event);
  return { code: 1, msg: '未知操作' };
};

// 库存列表：非串码用 stock 字段；串码实时统计「在库」台数
async function list() {
  const viewer = await getViewer();
  const goods = await db.collection('goods').limit(100).get();
  // 可用台数 = 在库 + 回收（回收的二手机可直接二次销售）
  const serials = await db.collection('serials').where({ status: _.in(['在库', '回收']) }).limit(1000).get();

  const serialCount = {};
  serials.data.forEach(s => { serialCount[s.goodsId] = (serialCount[s.goodsId] || 0) + 1; });

  const list = goods.data.map(g => ({
    ...(viewer.canPrice ? g : stripCost(g)),
    available: g.isSerial ? (serialCount[g._id] || 0) : (g.stock || 0)
  }));
  // 返回结构：data = { list, canPrice }（前端 call() 已解包 data）
  return { code: 0, data: { list, canPrice: viewer.canPrice } };
}

// 采购入库：串码逐台建档查重；非串码按数量累加（移动加权平均成本）
async function purchase(event) {
  const viewer = await getViewer();
  if (!viewer.canPurchase) return { code: 403, msg: '无入库权限，请联系店长授权' };

  const { goodsId, qty = 0, imeis = [], costPrice, supplierId, supplierName } = event;
  const goods = await db.collection('goods').doc(goodsId).get();
  if (!goods.data) return { code: 1, msg: '商品不存在' };

  const costFen = Math.round(Number(costPrice || 0) * 100);
  const transaction = await db.startTransaction();
  try {
    if (goods.data.isSerial) {
      // 串码逐台建档，查重拦截；每台独立成本
      for (const imei of imeis) {
        const dup = await transaction.collection('serials').where({ imei }).get();
        if (dup.data.length) throw new Error('串码重复入库: ' + imei);
        await transaction.collection('serials').add({ data: {
          goodsId, imei, status: '在库', costPrice: costFen,
          history: [{ status: '在库', time: new Date() }],
          createTime: db.serverDate()
        }});
      }
    } else {
      // 非串码：移动加权平均成本，避免不同进价直接覆盖导致历史毛利失真
      const oldStock = goods.data.stock || 0;
      const oldCost = goods.data.costPrice || 0;
      const newStock = oldStock + qty;
      const newCost = newStock > 0
        ? Math.round((oldStock * oldCost + qty * costFen) / newStock)
        : costFen;
      await transaction.collection('goods').doc(goodsId)
        .update({ data: { stock: newStock, costPrice: newCost } });
    }

    // 采购流水（含供应商，记录本次实际进价，便于追溯）
    await transaction.collection('purchases').add({ data: {
      orderNo: 'P' + Date.now(), goodsId,
      qty: goods.data.isSerial ? imeis.length : qty,
      imeis, unitCost: costFen,
      totalCost: costFen * (goods.data.isSerial ? imeis.length : qty),
      supplierId: supplierId || '',
      supplierName: supplierName || '',
      createBy: viewer.OPENID,
      createTime: db.serverDate()
    }});

    await transaction.commit();
    return { code: 0, data: { ok: true } };
  } catch (e) {
    await transaction.rollback();
    return { code: 1, msg: e.message || '入库失败' };
  }
}

// v3.18.13 批量入库：Excel/CSV 导入后逐条入库，逐行返回成败（单行失败不影响其他行）
async function batchPurchase(event) {
  const viewer = await getViewer();
  if (!viewer.canPurchase) return { code: 403, msg: '无入库权限，请联系店长授权' };
  const { items = [], supplierId, supplierName } = event;
  if (!items.length) return { code: 1, msg: '没有可入库的数据' };

  const okList = [], failList = [];
  for (const it of items) {
    if (!it || !it.goodsId) continue;
    const r = await purchase({
      goodsId: it.goodsId,
      qty: it.qty || 0,
      imeis: it.imeis || [],
      costPrice: it.costPrice,
      supplierId, supplierName
    });
    if (r.code === 0) okList.push(it.goodsId);
    else failList.push({ goodsId: it.goodsId, msg: r.msg || '入库失败' });
  }
  return { code: 0, data: { ok: okList.length, fail: failList } };
}

// ===== v3.18.14 生成真 Excel（xlsx）：纯 Node 无依赖实现 =====
// xlsx 本质是 zip 包内的 XML；这里用 store（不压缩）方式打包，Excel/WPS 完全兼容
function crc32(buf) {
  if (!crc32.table) {
    crc32.table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      crc32.table[n] = c >>> 0;
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) crc = crc32.table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// 打包 zip（文件名 UTF-8，store 方式）
function zipFiles(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);         // version needed
    head.writeUInt16LE(0x0800, 6);     // UTF-8 文件名标志
    head.writeUInt16LE(0, 8);          // store 不压缩
    head.writeUInt16LE(0, 10); head.writeUInt16LE(0, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    head.writeUInt16LE(0, 28);
    chunks.push(head, nameBuf, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30); cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34); cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cen, nameBuf]));
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, cd, eocd]);
}

const xmlEsc = s => String(s === undefined || s === null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// 列号转单元格引用：colRef(行, 0)=A行
function colRef(row, col) {
  let s = '';
  col++;
  while (col > 0) { const m = (col - 1) % 26; s = String.fromCharCode(65 + m) + s; col = Math.floor((col - 1) / 26); }
  return s + row;
}

// sheets: [{ name, rows: [[单元格...]] }]；数字写数值，其余 inlineStr 字符串
function buildXlsx(sheets) {
  const sheetXmls = sheets.map((sh, si) => {
    const rowsXml = sh.rows.map((row, ri) => {
      const cells = row.map((cell, ci) => {
        const ref = colRef(ri + 1, ci);
        if (typeof cell === 'number' && isFinite(cell)) return `<c r="${ref}"><v>${cell}</v></c>`;
        if (cell === '' || cell === undefined || cell === null) return '';
        return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(cell)}</t></is></c>`;
      }).join('');
      return `<row r="${ri + 1}">${cells}</row>`;
    }).join('');
    return {
      name: 'xl/worksheets/sheet' + (si + 1) + '.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`
    };
  });
  const files = [
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>` },
    ...sheetXmls
  ];
  return zipFiles(files);
}

// 导出商品入库表：xlsx 双页签（商品表 + 填写说明），上传云存储返回 fileID
async function exportGoodsXlsx() {
  const viewer = await getViewer();
  if (!viewer.canPurchase) return { code: 403, msg: '无入库权限，请联系店长授权' };
  const goods = await db.collection('goods').limit(100).get();
  const serials = await db.collection('serials').where({ status: _.in(['在库', '回收']) }).limit(1000).get();
  const cnt = {};
  serials.data.forEach(s => { cnt[s.goodsId] = (cnt[s.goodsId] || 0) + 1; });

  const header = ['商品ID', '分类', '商品', '规格', '类型', '当前库存', '进价(元)', '入库数量', '入库串码'];
  const rows = [header];
  goods.data.forEach(g => {
    const head = g.version ? `${g.name}(${g.version})` : g.name;
    rows.push([
      g._id, g.category || '',
      [head, g.spec].filter(Boolean).join(' '),
      g.spec || '',
      g.isSerial ? '串码' : '配件',
      g.isSerial ? (cnt[g._id] || 0) : (g.stock || 0),
      viewer.canPrice && g.costPrice ? Number((g.costPrice / 100).toFixed(2)) : '',
      '', ''   // 入库数量 / 入库串码 由商家填写
    ]);
  });

  // 第二个页签：填写说明（用户要求导出后带说明）
  const tips = [
    ['【填写说明】'],
    [''],
    ['1. 只填两列：配件填「入库数量」；手机等串码商品填「入库串码」（多台用空格分隔，一台一个 IMEI）。'],
    ['2. 来货价与建档价不同时，可修改「进价(元)」列；留空则按商品建档进价。'],
    ['3. 不要修改「商品ID」列，不要增删行列、不要合并单元格。'],
    ['4. 填好后直接保存，保持 .xlsx 格式即可（无需另存 CSV）。'],
    ['5. 通过微信「文件传输助手」把该文件发到手机。'],
    ['6. 回到小程序库存页 → 入库 → 点「导入入库」，选择该 .xlsx 文件（也支持 .csv）。'],
    ['7. 导入会直接入库并弹窗汇总结果；串码重复等失败的行会单独列出，不影响其他行。'],
    [''],
    ['提示：只有本说明之前第一个页签「商品表」是导入数据；说明页无需导入。']
  ];
  const buf = buildXlsx([
    { name: '商品表', rows },
    { name: '填写说明', rows: tips }
  ]);
  // ⚠️ v3.18.15 修正：uploadFile 返回的是对象，必须取 up.fileID（上次直接传对象导致
  // 前端报 "parameter.fileID should be string instead of object"）
  const up = await cloud.uploadFile({
    cloudPath: `exports/goods-import-${Date.now()}.xlsx`,
    fileContent: buf
  });
  return { code: 0, data: { fileID: up.fileID } };
}

// v3.19.40 导出采购单 + 采购退货单为 Excel（双页签），供后续 Excel 查看/核对。
// 采购单是一张单多行商品，导出按「一行 = 一个商品行」摊平，便于筛选排序；金额统一转成元。
async function exportPOXlsx(event) {
  const viewer = await getViewer();
  if (!viewer.canPurchase && viewer.role !== 'owner' && viewer.role !== 'manager') {
    return { code: 403, msg: '无权限导出采购数据，请联系店长' };
  }
  const fmtDay = d => {
    if (!d) return '';
    const t = d instanceof Date ? d : new Date(d);
    if (isNaN(t.getTime())) return '';
    const p = n => (n < 10 ? '0' + n : '' + n);
    return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate());
  };
  const yuan = fen => (Number(fen) || 0) / 100;

  // v3.19.41 导出过滤：ids=指定采购单（多选导出优先）；否则按 startDate~endDate 建单日期范围
  const ev = event || {};
  const onlyIds = Array.isArray(ev.ids) && ev.ids.length ? ev.ids.map(String) : null;
  const startDate = String(ev.startDate || '');
  const endDate = String(ev.endDate || '');

  let posRes = await db.collection('purchases')
    .where({ status: _.in(['在途', '部分到货', '已到货']) })
    .orderBy('createTime', 'desc').limit(1000).get().catch(() => ({ data: [] }));
  let posData = (posRes.data || []).filter(p => !p.deleted);  // 排除已软删除
  if (onlyIds) {
    posData = posData.filter(p => onlyIds.indexOf(String(p._id)) >= 0);
  } else if (startDate || endDate) {
    posData = posData.filter(p => {
      const d = fmtDay(p.createTime);
      if (startDate && d < startDate) return false;
      if (endDate && d > endDate) return false;
      return true;
    });
  }
  const pos = { data: posData };
  let retData = (await db.collection('purchase_returns')
    .orderBy('createTime', 'desc').limit(1000).get().catch(() => ({ data: [] }))).data || [];
  if (onlyIds) {
    // 多选导出：退货单归属的采购单在勾选内才导出
    const poOrderNos = {};
    posData.forEach(p => { if (p.orderNo) poOrderNos[p.orderNo] = true; });
    retData = retData.filter(r => poOrderNos[r.poOrderNo]);
  } else if (startDate || endDate) {
    retData = retData.filter(r => {
      const d = fmtDay(r.createTime);
      if (startDate && d < startDate) return false;
      if (endDate && d > endDate) return false;
      return true;
    });
  }
  const rets = { data: retData };

  // 页签1：采购单明细（一行一个商品）
  const h1 = ['采购单号', '状态', '供应商', '商品', '规格', '采购数', '已到货', '已入库', '已退货',
    '单价(元)', '行金额(元)', '预计到货', '建单日期', '运费(元)', '快递单号', '来源', '备注'];
  const rows1 = [h1];
  (pos.data || []).forEach(po => {
    const items = Array.isArray(po.items) && po.items.length ? po.items : [{
      name: po.name || '', spec: po.spec || '', qty: po.qty || 0, unitCost: po.unitCost || 0
    }];
    items.forEach(it => {
      const qty = Number(it.qty) || 0;
      const uc = Number(it.unitCost) || 0;
      rows1.push([
        po.orderNo || '', po.status || '', po.supplierName || '',
        it.name || '', it.spec || '', qty,
        Number(it.receivedQty) || 0, Number(it.inboundQty) || 0, Number(it.returnedQty) || 0,
        Number(yuan(uc).toFixed(2)), Number(yuan(uc * qty).toFixed(2)),
        fmtDay(po.etaDate), fmtDay(po.createTime),
        Number(yuan(po.freightFen).toFixed(2)),
        (Array.isArray(po.trackingNos) ? po.trackingNos : []).join(' '),
        po.source === 'advisorSmart' ? '智能建议' : '手动',
        po.note || ''
      ]);
    });
  });

  // 页签2：采购退货单明细（一行一个退货商品行）
  const h2 = ['退货单号', '原采购单号', '供应商', '商品', '规格', '类型', '退货数', '串码',
    '单价(元)', '金额(元)', '原因', '退货日期'];
  const rows2 = [h2];
  (rets.data || []).forEach(r => {
    (Array.isArray(r.items) ? r.items : []).forEach(it => {
      rows2.push([
        r.orderNo || '', r.poOrderNo || '', r.supplierName || '',
        it.name || '', it.spec || '', it.isSerial ? '串码' : '配件',
        Number(it.qty) || 0, (Array.isArray(it.imeis) ? it.imeis : []).join(' '),
        Number(yuan(it.unitCost).toFixed(2)), Number(yuan(it.amount).toFixed(2)),
        r.reason || '', fmtDay(r.createTime)
      ]);
    });
  });

  const buf = buildXlsx([
    { name: '采购单明细', rows: rows1 },
    { name: '退货记录', rows: rows2 }
  ]);
  const up = await cloud.uploadFile({
    cloudPath: `exports/purchase-${Date.now()}.xlsx`,
    fileContent: buf
  });
  return { code: 0, data: { fileID: up.fileID, poRows: rows1.length - 1, retRows: rows2.length - 1 } };
}

// 极简 CSV 解析（云端导入 .csv 用）
function csvParseText(text) {
  text = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(f => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(f => f !== '')) rows.push(row);
  return rows;
}

// v3.18.15 直传文件批量导入：前端上传 .xlsx / .csv → 云函数解析 → 逐行入库（对齐 goods excelImport 模式）
async function batchImportFile(event) {
  const viewer = await getViewer();
  if (!viewer.canPurchase) return { code: 403, msg: '无入库权限，请联系店长授权' };
  const { fileID, name = '', supplierId, supplierName } = event;
  if (!fileID) return { code: 1, msg: '缺少文件' };

  // 下载并解析：xlsx 用 xlsx 库（与商品建档一致），csv 自解析
  let rows;
  try {
    const dl = await cloud.downloadFile({ fileID });
    const buf = dl.fileContent;
    if (/\.xlsx$/i.test(name)) {
      const XLSX = require('xlsx');
      const wb = XLSX.read(buf, { type: 'buffer' });
      rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' });
    } else {
      rows = csvParseText(buf.toString('utf8'));
    }
  } catch (e) {
    return { code: 1, msg: '文件解析失败，请使用导出的入库表格式（.xlsx 或 .csv）' };
  }
  if (!rows || rows.length < 2) return { code: 1, msg: '表格没有数据行' };

  const head = rows[0].map(h => String(h).trim());
  const col = name2 => head.findIndex(h => h.includes(name2));
  const cId = col('商品ID'), cName = col('商品'), cSpec = col('规格'),
        cQty = col('入库数量'), cImei = col('入库串码'), cCost = col('进价');
  if (cId < 0 && cName < 0) return { code: 1, msg: '缺少「商品ID」或「商品」列' };

  // 商品全量列表（ID 精确匹配，失败退回名称+规格匹配）
  const goodsList = await db.collection('goods').limit(100).get();
  let ok = 0, bad = 0;
  const failList = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i].map(v => String(v === undefined || v === null ? '' : v).trim());
    const get = ci => (ci >= 0 && ci < row.length) ? row[ci] : '';
    let g = get(cId) ? goodsList.data.find(x => x._id === get(cId)) : null;
    if (!g && cName >= 0) {
      const nm = get(cName), sp = cSpec >= 0 ? get(cSpec) : '';
      g = goodsList.data.find(x => [x.name, x.version ? `${x.name}(${x.version})` : '', x.spec].filter(Boolean).join(' ') === (sp ? nm + ' ' + sp : nm))
        || goodsList.data.find(x => x.name === nm);
    }
    if (!g) { bad++; continue; }
    const imeis = get(cImei).split(/[\s,，、;；]+/).filter(Boolean);
    const qty = Number(get(cQty)) || 0;
    // 进价留空：按建档进价
    const cost = get(cCost) || (g.costPrice ? (g.costPrice / 100).toFixed(2) : '');
    let r;
    if (g.isSerial) {
      if (!imeis.length) { bad++; continue; }
      r = await purchase({ goodsId: g._id, imeis, costPrice: cost, supplierId, supplierName });
    } else {
      if (qty <= 0) { bad++; continue; }
      r = await purchase({ goodsId: g._id, qty, costPrice: cost, supplierId, supplierName });
    }
    if (r.code === 0) ok++;
    else failList.push({ msg: `第${i + 1}行 ${g.name}: ${r.msg || '入库失败'}` });
  }
  return { code: 0, data: { ok, bad, fail: failList } };
}

// 盘点：非串码商品录实盘数量，生成盘盈盘亏
async function stockcheck(event) {
  const viewer = await getViewer();
  if (!viewer.canCheck) return { code: 403, msg: '无盘点权限，请联系店长授权' };

  const { items = [], reason = '' } = event; // [{ goodsId, actual }]；v3.0 盘亏/盘盈原因留痕
  if (!items.length) return { code: 1, msg: '盘点明细为空' };

  const transaction = await db.startTransaction();
  try {
    let diffAmount = 0;
    const diffs = [];
    for (const it of items) {
      const g = await transaction.collection('goods').doc(it.goodsId).get();
      const book = g.data.stock || 0;
      const diff = it.actual - book;
      if (diff !== 0) {
        await transaction.collection('goods').doc(it.goodsId)
          .update({ data: { stock: it.actual } });
        const unitCost = g.data.costPrice || 0; // 盘点当时的加权平均成本（分）
        const amount = diff * unitCost;
        diffAmount += amount;
        // 明细含分类/单价/金额，供首页货损看板展示
        diffs.push({ goodsId: it.goodsId, name: g.data.name, category: g.data.category || '',
          unitCost, book, actual: it.actual, diff, amount });
      }
    }
    // 差异留痕（含逐项明细与盘点人，便于事后复核）
    await transaction.collection('stockchecks').add({ data: {
      orderNo: 'C' + Date.now(), items, diffs, diffAmount,
      reason: String(reason || '').slice(0, 200),  // v3.0 盘点盈亏原因（可空）
      reasonLog: reason ? [{ reason: String(reason || '').slice(0, 200), opOpenid: viewer.OPENID, time: new Date() }] : [],
      createBy: viewer.OPENID,
      createTime: db.serverDate()
    }});
    await transaction.commit();
    return { code: 0, data: { diffAmount, diffs } };
  } catch (e) {
    await transaction.rollback();
    return { code: 1, msg: e.message || '盘点失败' };
  }
}

// v3.19.36 串码盘点：只把「账面在库/回收但实盘缺失」的串码留痕到 stockchecks，
// 不直接改动 serials 状态（盘亏原因需人工逐台复核：可能已售未记、借出、样机等）
async function serialCheck(event) {
  const viewer = await getViewer();
  if (!viewer.canCheck) return { code: 403, msg: '无盘点权限，请联系店长授权' };
  const { total = 0, checked = 0, missing = [] } = event;
  const miss = Array.isArray(missing) ? missing.slice(0, 500) : [];
  if (!total) return { code: 1, msg: '盘点明细为空' };
  await db.collection('stockchecks').add({ data: {
    orderNo: 'SC' + Date.now(),
    kind: 'serial',                       // 区分非串码盘点
    total, checked, missingCount: miss.length,
    missing: miss.map(m => ({
      imei: String(m.imei || ''), gName: String(m.gName || ''),
      category: String(m.category || ''), status: String(m.status || '')
    })),
    reason: '串码盘点缺失待复核（未自动改动串码状态）',
    createBy: viewer.OPENID,
    createTime: db.serverDate()
  }});
  return { code: 0, data: { recorded: miss.length } };
}

// 库存数量调整（+/−，非串码商品）：出入库之外的手动修正，留痕到 stockchecks（不计货损）
async function adjust(event) {
  const viewer = await getViewer();
  if (!viewer.canPurchase && !viewer.canCheck) {
    return { code: 403, msg: '无库存调整权限，请联系店长授权' };
  }
  const { goodsId, delta, reason = '' } = event;
  const d = Math.round(Number(delta) || 0);
  if (!d) return { code: 1, msg: '调整数量不能为 0' };

  const g = await db.collection('goods').doc(goodsId).get();
  if (!g.data) return { code: 1, msg: '商品不存在' };
  if (g.data.isSerial) return { code: 1, msg: '串码商品请通过入库/盘点管理，不支持数量增减' };

  const newStock = (g.data.stock || 0) + d;
  if (newStock < 0) return { code: 1, msg: '库存不足，不能减为负数' };

  const transaction = await db.startTransaction();
  try {
    await transaction.collection('goods').doc(goodsId)
      .update({ data: { stock: newStock } });
    // 留痕（type=manual_adjust，不含 diffAmount，货损看板不会误统计）
    await transaction.collection('stockchecks').add({ data: {
      orderNo: 'A' + Date.now(), type: 'manual_adjust',
      items: [{ goodsId, name: g.data.name, delta: d, after: newStock }],
      reason: String(reason || '').slice(0, 200),  // v3.0 调整原因（可空）
      reasonLog: reason ? [{ reason: String(reason || '').slice(0, 200), opOpenid: viewer.OPENID, time: new Date() }] : [],
      createBy: viewer.OPENID, createTime: db.serverDate()
    }});
    await transaction.commit();
    return { code: 0, data: { stock: newStock } };
  } catch (e) {
    await transaction.rollback();
    return { code: 1, msg: e.message || '调整失败' };
  }
}

// 串码查询（按状态/关键字）
async function serials(event) {
  const viewer = await getViewer();
  const { status = '', keyword = '' } = event;
  const where = {};
  if (status) where.status = status;
  let query = db.collection('serials');
  if (keyword) where.imei = db.RegExp({ regexp: keyword, options: 'i' });
  const res = await query.where(where).orderBy('createTime', 'desc').limit(100).get();
  // v3.18.17 关联商品信息（品牌/名称/售价），供串码列表 ⓘ 详情展示
  const goodsList = await db.collection('goods').limit(100).get();
  const gmap = {};
  goodsList.data.forEach(g => { gmap[g._id] = g; });
  const data = res.data.map(s => {
    const g = gmap[s.goodsId] || {};
    s.gName = [g.name, g.version ? `(${g.version})` : '', g.spec].filter(Boolean).join(' ');
    s.gBrand = g.brand || '';
    s.gSale = g.salePrice || 0;
    // v3.19.40 串码盘点按「品类 → 品牌」两级折叠，补回归类字段（此前只有 gName 导致全落「未分类」）
    s.category = g.category || '未分类';
    s.brand = g.brand || g.name || '未标品牌';
    return viewer.canPrice ? s : stripCost(s);
  });
  return { code: 0, data };
}
