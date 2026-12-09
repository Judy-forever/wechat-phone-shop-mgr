// v3.19.3 采购单管理：列表 / 手动新建 / 确认到货
// 数据模型与 createPurchaseOrder 一致：purchases 中带 status 的记录是采购单（orderNo 'PO' 开头）；
// 'P' 开头无 status 的是入库流水，不在此列。到货不改库存，入库仍走库存表单核销。
// A5：etaDate 强制；A6/TC-18：预算占用无论开关状态照常累计。
const { getViewer, readBudget } = require('./advisor-smart.js');

function ymdStr(d) {
  if (!d) return '';
  const t = d instanceof Date ? d : new Date(d);
  if (isNaN(t.getTime())) return '';
  const p = n => (n < 10 ? '0' + n : '' + n);
  return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate());
}

// 列表
async function listPO(db, cloud, viewer) {
  const _ = db.command;
  const res = await db.collection('purchases')
    // v3.19.6 修复：补上「部分到货」状态（此前查询漏掉该状态）
    // v3.19.41 软删除：排除已移入回收站的采购单（deleted=true）
    .where(_.and([
      _.or([{ status: '在途' }, { status: '部分到货' }, { status: '已到货' }]),
      _.or([{ deleted: _.exists(false) }, { deleted: _.neq(true) }])
    ]))
    .orderBy('createTime', 'desc').limit(100).get();
  const today = ymdStr(new Date());
  const list = (res.data || []).map(r => {
    const items = Array.isArray(r.items) && r.items.length
      ? r.items
      // v3.19.37 单 SKU 智能开单没有 items 数组：补回 goodsId/isSerial，
      // 否则入库与退货都匹配不到商品档案（历史单无此字段时前端按档案兜底）
      : [{ name: r.name || '', spec: r.spec || '', goodsId: r.goodsId || '', isSerial: !!r.isSerial, qty: r.qty || 0, unitCost: r.unitCost || 0 }];
    const norm = items.map(it => {
      const qty = Number(it.qty) || 0;
      const receivedQty = Number(it.receivedQty) || 0;
      const inboundQty = Number(it.inboundQty) || 0;
      return {
        name: it.name || '', spec: it.spec || '',
        // v3.19.18 关键修复：把建档 goodsId 带回前端，到货入库按档案 ID 精确匹配（此前漏带导致明明建过档却提示未匹配）
        goodsId: it.goodsId || '',
        isSerial: !!it.isSerial,   // v3.19.37 串码退货按 IMEI 逐台退
        qty, unitCost: Number(it.unitCost) || 0,
        receivedQty, inboundQty,
        // v3.19.37 退货进度：可退数 = 已入库 - 已退
        returnedQty: Number(it.returnedQty) || 0,
        canReturn: Math.max(0, inboundQty - (Number(it.returnedQty) || 0)),
        // 待入库数 = 已到货中还没入库的部分（到货与入库是两件事，v3.19.6 拆开）
        pending: Math.max(0, Math.min(receivedQty, qty) - inboundQty)
      };
    });
    const qtyTotal = norm.reduce((s, it) => s + it.qty, 0);
    const amount = r.totalCost || norm.reduce((s, it) => s + it.unitCost * it.qty, 0);
    const eta = ymdStr(r.etaDate);
    return {
      _id: r._id, orderNo: r.orderNo || '', status: r.status || '在途',
      supplierName: r.supplierName || '未指定供应商', source: r.source || 'manual',
      items: norm, qtyTotal, amount,
      pendingTotal: norm.reduce((s, it) => s + it.pending, 0),
      eta, delayed: r.status !== '已到货' && eta && eta < today,
      note: r.note || '', reason: r.reason || '',
      // v3.19.17 运费与快递单号（旧单没有则为空）
      freightFen: Number(r.freightFen) || 0,
      trackingNos: Array.isArray(r.trackingNos) ? r.trackingNos : [],
      // v3.19.26 物流是否已登记（确认到货的前置条件；可填「无」和 0，但必须显式登记过）
      logisticsSet: !!r.logisticsSet,
      createTime: ymdStr(r.createTime)
    };
  });
  const transit = list.filter(x => x.status !== '已到货');
  const budget = await readBudget(db, viewer.shopId || '');
  return { code: 0, data: {
    list,
    summary: { transitCount: transit.length, transitAmount: transit.reduce((s, x) => s + x.amount, 0), arrivedCount: list.length - transit.length },
    budget: { enabled: !!budget.enabled, budgetFen: budget.budgetFen || 0, spentFen: budget.spentFen || 0 }
  }};
}

// 手动新建（店长/值班管理）
async function savePO(db, cloud, event, viewer) {
  if (viewer.role !== 'owner' && viewer.role !== 'manager') return { code: 403, msg: '仅店长/值班管理可新建采购单' };
  const items = (Array.isArray(event.items) ? event.items : [])
    .map(it => ({
      name: String(it.name || '').trim().slice(0, 60),
      goodsId: String(it.goodsId || ''),
      qty: Math.round(Number(it.qty) || 0),
      unitCost: Math.max(0, Math.round(Number(it.unitCost) || 0))
    }))
    .filter(it => it.name && it.qty > 0);
  if (!items.length) return { code: 1, msg: '请至少填写一行有效的商品（名称 + 数量 > 0）' };
  if (!event.etaDate) return { code: 1, msg: '预计到货日必填（A5）' }; // TC-16 同口径
  const amount = items.reduce((s, it) => s + it.unitCost * it.qty, 0);
  // v3.19.17 运费（分，不占预算口径）与快递单号列表（手动输入 + 扫码录入）
  const freightFen = Math.max(0, Math.round(Number(event.freightFen) || 0));
  const trackingNos = (Array.isArray(event.trackingNos) ? event.trackingNos : [])
    .map(x => String(x || '').trim().slice(0, 40))
    .filter(Boolean).slice(0, 20);
  await db.collection('purchases').add({ data: {
    orderNo: 'PO' + Date.now(),
    items,
    name: items[0].name + (items.length > 1 ? ' 等' + items.length + '项' : ''),
    qty: items.reduce((s, it) => s + it.qty, 0), receivedQty: 0,
    unitCost: 0, totalCost: amount,
    freightFen, trackingNos,
    // v3.19.26 新建时用户显式填过运费/单号（哪怕 0 和无）即视为已登记；否则在途时强制补登记
    logisticsSet: event.logisticsTouched === true || trackingNos.length > 0 || freightFen > 0,
    supplierId: String(event.supplierId || ''),
    supplierName: String(event.supplierName || '').slice(0, 40),
    etaDate: new Date(event.etaDate), status: '在途',
    source: 'manual', note: String(event.note || '').slice(0, 200),
    createBy: viewer.OPENID, createTime: db.serverDate()
  }});
  // 预算占用累加（无论开关状态，TC-18）
  const budget = await readBudget(db, viewer.shopId || '');
  if (budget._id && amount > 0) {
    await db.collection('order_budgets').doc(budget._id)
      .update({ data: { spentFen: (budget.spentFen || 0) + amount } });
  }
  return { code: 0, data: { ok: true, amount } };
}

// 确认到货（店长/值班管理）：支持部分到货（v3.19.5）
// event.receipts = [{ idx, qty }]；缺省 receipts 时按「全部剩余」处理（兼容旧整单确认）。
// 只登记到货数量与状态，不改库存；入库走「入库」Tab 核销。
async function receivePO(db, cloud, event, viewer) {
  if (viewer.role !== 'owner' && viewer.role !== 'manager') return { code: 403, msg: '仅店长/值班管理可登记到货' };
  if (!event.id) return { code: 1, msg: '参数不全' };
  const doc = await db.collection('purchases').doc(event.id).get().catch(() => null);
  if (!doc || !doc.data) return { code: 1, msg: '采购单不存在' };
  const po = doc.data;
  if (po.status === '已到货') return { code: 1, msg: '该采购单已全部到货，请勿重复操作' };
  // v3.19.26 强制先登记物流：快递单号与运费可以填「无」和 0，但必须显式登记过才能确认到货
  if (!po.logisticsSet) return { code: 2, msg: '请先登记快递单号与运费（可填「无」和 0），登记后才能确认到货' };

  // 归一化 items（旧单可能没有 items 数组）；v3.19.18 保留 goodsId，避免更新后丢失档案关联
  const items = (Array.isArray(po.items) && po.items.length ? po.items : [{
    name: po.name || '', spec: po.spec || '', qty: po.qty || 0, unitCost: po.unitCost || 0
  }]).map(it => ({
    name: it.name || '', spec: it.spec || '',
    goodsId: String(it.goodsId || ''),
    qty: Number(it.qty) || 0,
    unitCost: Number(it.unitCost) || 0,
    receivedQty: Number(it.receivedQty) || 0
  }));

  // 登记各本次到货数量
  const receipts = (Array.isArray(event.receipts) && event.receipts.length)
    ? event.receipts
    : items.map((_, i) => ({ idx: i, qty: null }));  // 缺省 = 每行剩余全部
  for (const rc of receipts) {
    const i = Number(rc.idx);
    if (!items[i]) return { code: 1, msg: '到货行号超出范围' };
    const q = (rc.qty === null || rc.qty === undefined) ? (items[i].qty - items[i].receivedQty) : Math.round(Number(rc.qty));
    if (q < 0) return { code: 1, msg: '到货数量不能为负' };
    if (items[i].receivedQty + q > items[i].qty) return { code: 1, msg: '「' + (items[i].name || '商品') + '」本次到货数超过未收数量' };
    items[i].receivedQty += q;
  }

  const allDone = items.every(x => x.receivedQty >= x.qty);
  const upd = {
    items,
    status: allDone ? '已到货' : '部分到货',
    receivedQty: items.reduce((s, x) => s + x.receivedQty, 0)
  };
  if (allDone) upd.receivedTime = db.serverDate();
  await db.collection('purchases').doc(event.id).update({ data: upd });
  return { code: 0, data: { ok: true, fullyReceived: allDone } };
}

// v3.19.6 登记入库进度：到货入库联动入库成功后调用
// event.receipts = [{ idx, qty }]；把每行 inboundQty 增加本次入库数。
// 若入库前没登记到货（直接入库），自动把 receivedQty 补到入库数（到货与入库合并登记）。
// 每行入库数不得超过采购数量；状态仍按到货口径流转，另记 inboundDone 表示全部入库完成。
async function inboundPO(db, cloud, event, viewer) {
  if (!event.id) return { code: 1, msg: '参数不全' };
  const doc = await db.collection('purchases').doc(event.id).get().catch(() => null);
  if (!doc || !doc.data) return { code: 1, msg: '采购单不存在' };
  const po = doc.data;
  const items = (Array.isArray(po.items) && po.items.length ? po.items : [{
    name: po.name || '', spec: po.spec || '', qty: po.qty || 0, unitCost: po.unitCost || 0
  }]).map(it => ({
    name: it.name || '', spec: it.spec || '',
    goodsId: String(it.goodsId || ''),
    qty: Number(it.qty) || 0,
    unitCost: Number(it.unitCost) || 0,
    receivedQty: Number(it.receivedQty) || 0,
    inboundQty: Number(it.inboundQty) || 0
  }));

  const receipts = (Array.isArray(event.receipts) && event.receipts.length)
    ? event.receipts
    : [{ idx: Number(event.idx || 0), qty: Math.round(Number(event.qty) || 0) }];
  for (const rc of receipts) {
    const i = Number(rc.idx);
    if (!items[i]) return { code: 1, msg: '入库行号超出范围' };
    const q = Math.round(Number(rc.qty) || 0);
    if (q <= 0) return { code: 1, msg: '入库数量必须大于 0' };
    if (items[i].inboundQty + q > items[i].qty) {
      return { code: 1, msg: '「' + (items[i].name || '商品') + '」累计入库数将超过采购数量' };
    }
    items[i].inboundQty += q;
    // 直接入库没登记到货的场景：自动补到货进度
    if (items[i].receivedQty < items[i].inboundQty) {
      items[i].receivedQty = Math.min(items[i].inboundQty, items[i].qty);
    }
  }

  const allReceived = items.every(x => x.receivedQty >= x.qty);
  const allInbound = items.every(x => x.inboundQty >= x.qty);
  const upd = {
    items,
    status: allReceived ? '已到货' : '部分到货',
    receivedQty: items.reduce((s, x) => s + x.receivedQty, 0),
    inboundQty: items.reduce((s, x) => s + x.inboundQty, 0),
    inboundDone: allInbound
  };
  if (allReceived && !po.receivedTime) upd.receivedTime = db.serverDate();
  if (allInbound) upd.inboundTime = db.serverDate();
  await db.collection('purchases').doc(event.id).update({ data: upd });
  return { code: 0, data: { ok: true, fullyInbound: allInbound } };
}

async function purchaseOrderApi(db, cloud, event) {
  const viewer = await getViewer(db, cloud);
  const op = event.op || 'list';
  if (op === 'list') return listPO(db, cloud, viewer);
  if (op === 'save') return savePO(db, cloud, event, viewer);
  if (op === 'receive') return receivePO(db, cloud, event, viewer);
  if (op === 'logistics') return updateLogistics(db, cloud, event, viewer);
  if (op === 'inbound') return inboundPO(db, cloud, event, viewer);
  if (op === 'inboundUndo') return inboundUndo(db, cloud, event, viewer);
  if (op === 'return') return returnPO(db, cloud, event, viewer);   // v3.19.37 采购退货
  if (op === 'returnList') return returnList(db, cloud, viewer);    // v3.19.37 退货单列表
  // v3.19.41 采购单软删除 + 回收站（仅店长）
  if (op === 'delete') return deletePO(db, cloud, event, viewer);
  if (op === 'deletedList') return deletedPOList(db, cloud, viewer);
  if (op === 'restore') return restorePO(db, cloud, event, viewer);
  return { code: 1, msg: '未知操作' };
}

// v3.19.29 回滚入库进度：实际入库（串码建档等）失败时调用，保证「进度」与「库存」一致
// 只回退 inboundQty 与由此补出的 receivedQty，不动库存本身（库存入库失败本来就没加）
async function inboundUndo(db, cloud, event, viewer) {
  if (viewer.role !== 'owner' && viewer.role !== 'manager') return { code: 403, msg: '仅店长/值班管理可操作' };
  if (!event.id) return { code: 1, msg: '参数不全' };
  const doc = await db.collection('purchases').doc(event.id).get().catch(() => null);
  if (!doc || !doc.data) return { code: 1, msg: '采购单不存在' };
  const po = doc.data;
  const items = (Array.isArray(po.items) && po.items.length ? po.items : []).map(it => ({
    name: it.name || '', spec: it.spec || '', goodsId: String(it.goodsId || ''),
    qty: Number(it.qty) || 0, unitCost: Number(it.unitCost) || 0,
    receivedQty: Number(it.receivedQty) || 0, inboundQty: Number(it.inboundQty) || 0
  }));
  const receipts = (Array.isArray(event.receipts) && event.receipts.length)
    ? event.receipts : [{ idx: Number(event.idx || 0), qty: Math.round(Number(event.qty) || 0) }];
  for (const rc of receipts) {
    const i = Number(rc.idx);
    if (!items[i]) return { code: 1, msg: '行号超出范围' };
    const q = Math.round(Number(rc.qty) || 0);
    if (q <= 0) continue;
    items[i].inboundQty = Math.max(0, items[i].inboundQty - q);
    // receivedQty 不回退：到货是收货事实；「直接入库补到货」场景重新入库即可对齐
  }
  const allReceived = items.every(x => x.receivedQty >= x.qty);
  await db.collection('purchases').doc(event.id).update({ data: {
    items,
    status: allReceived ? '已到货' : '部分到货',
    receivedQty: items.reduce((s, x) => s + x.receivedQty, 0),
    inboundQty: items.reduce((s, x) => s + x.inboundQty, 0),
    inboundDone: items.every(x => x.inboundQty >= x.qty)
  }});
  return { code: 0, data: { ok: true } };
}

// ===== v3.19.37 采购退货单 =====
// 采购到货后因破损/少发/质量问题退回供应商。放在采购单详情页发起，联动三方数据：
//  ① 采购单 items 累加 returnedQty（退货进度，前端可见）
//  ② 实际库存回滚：非串码减 goods.stock；串码把指定 IMEI 状态改为「退货」
//  ③ 生成独立退货单 purchase_returns（orderNo 'PR' 开头），可追溯
// 关键：三步在【同一个数据库事务】内完成 —— 要么全成功要么全回滚，
// 从根本上避免「单个商品退货了但采购单没减 / 减了进度没退库存」的账实不一致（吸取 v3.19.29 教训）。
async function returnPO(db, cloud, event, viewer) {
  if (viewer.role !== 'owner' && viewer.role !== 'manager') return { code: 403, msg: '仅店长/值班管理可退货' };
  if (!event.id) return { code: 1, msg: '参数不全' };
  const doc = await db.collection('purchases').doc(event.id).get().catch(() => null);
  if (!doc || !doc.data) return { code: 1, msg: '采购单不存在' };
  const po = doc.data;
  const _ = db.command;
  const items = (Array.isArray(po.items) && po.items.length ? po.items : [{
    name: po.name || '', spec: po.spec || '', qty: po.qty || 0, unitCost: po.unitCost || 0
  }]).map(it => ({
    name: it.name || '', spec: it.spec || '', goodsId: String(it.goodsId || ''),
    qty: Number(it.qty) || 0, unitCost: Number(it.unitCost) || 0,
    receivedQty: Number(it.receivedQty) || 0,
    inboundQty: Number(it.inboundQty) || 0,
    returnedQty: Number(it.returnedQty) || 0,
    // v3.19.37 修复：补回 isSerial；历史采购单可能没存，下面统一按商品档案纠正
    isSerial: !!it.isSerial
  }));

  // v3.19.37 关键：串码属性【以商品档案为准】，不能只信采购单快照。
  // 历史单 / 智能建议开单(createPurchaseOrder) 都没把 isSerial 写进 items，
  // 若照旧快照走，会把串码手机当配件去减 goods.stock，造成账实不一致（用户重点担心的问题）。
  const gids = Array.from(new Set(items.map(it => it.goodsId).filter(Boolean)));
  const gmap = {};
  if (gids.length) {
    const gs = await db.collection('goods').where({ _id: _.in(gids) }).limit(100).get().catch(() => ({ data: [] }));
    (gs.data || []).forEach(g => { gmap[g._id] = g; });
  }
  items.forEach(it => {
    if (it.goodsId && gmap[it.goodsId] && gmap[it.goodsId].isSerial !== undefined) {
      it.isSerial = !!gmap[it.goodsId].isSerial;
    }
  });

  // event.returns = [{ idx, qty, imeis? }]；qty 为本次退货数，串码用 imeis 数组
  const returns = Array.isArray(event.returns) ? event.returns : [];
  if (!returns.length) return { code: 1, msg: '请填写退货明细' };
  const reason = String(event.reason || '').slice(0, 200);

  // v3.19.38 修复：微信云数据库【不会】自动创建不存在的集合，首次退货必须先建 purchase_returns。
  // 云函数以管理员身份运行，db.createCollection 支持在云函数端调用；集合已存在会报错，忽略即可。
  try { await db.createCollection('purchase_returns'); } catch (e) { /* 已存在或无需创建，继续 */ }

  const transaction = await db.startTransaction();
  try {
    const retDetails = [];
    let totalCost = 0;
    for (const rc of returns) {
      const i = Number(rc.idx);
      if (!items[i]) throw new Error('退货行号超出范围');
      const it = items[i];
      // 可退上限 = 已入库 - 已退（只能退已经入库的货）
      const canReturn = it.inboundQty - it.returnedQty;
      let qty = 0, imeis = [];
      if (it.isSerial) {
        // 串码退货：按 IMEI 逐台退，数量 = 码的个数
        imeis = (Array.isArray(rc.imeis) ? rc.imeis : [])
          .map(x => String(x || '').trim()).filter(Boolean);
        qty = imeis.length;
      } else {
        qty = Math.round(Number(rc.qty) || 0);
      }
      if (qty <= 0) continue;
      if (qty > canReturn) {
        throw new Error('「' + (it.name || '商品') + '」退货 ' + qty + ' 超过可退 ' + canReturn + '（已入库 ' + it.inboundQty + ' / 已退 ' + it.returnedQty + '）');
      }

      // 回滚实际库存（与进度在同一事务内，保证一致）
      if (it.isSerial) {
        // v3.19.37 同批退货串码不允许重复，避免一台退两次把进度冲掉
        if (Array.from(new Set(imeis)).length !== imeis.length) {
          throw new Error('「' + (it.name || '商品') + '」串码有重复，请核对');
        }
        for (const imei of imeis) {
          // imei 全局唯一；历史单可能没 goodsId，此时不强制按 goodsId 过滤，避免误判
          const where = { imei };
          if (it.goodsId) where.goodsId = it.goodsId;
          const sr = await transaction.collection('serials').where(where).get();
          if (!sr.data.length) throw new Error('串码 ' + imei + ' 不存在或不属于该商品，无法退货');
          const s = sr.data[0];
          if (s.status !== '在库' && s.status !== '回收') {
            throw new Error('串码 ' + imei + ' 当前是「' + (s.status || '未知') + '」，不是可退状态（在库/回收），不能按采购退货');
          }
          await transaction.collection('serials').doc(s._id).update({ data: {
            status: '退货', returnTime: db.serverDate(),
            history: (Array.isArray(s.history) ? s.history : []).concat([{ status: '退货', time: new Date() }])
          }});
        }
      } else {
        if (!it.goodsId) throw new Error('「' + (it.name || '商品') + '」未绑定商品档案，无法自动减库存；请先用「库存-盘点」修正');
        const g = await transaction.collection('goods').doc(it.goodsId).get();
        if (!g.data) throw new Error('商品档案不存在：' + it.goodsId);
        const curStock = Number(g.data.stock) || 0;
        const curCost = Number(g.data.costPrice) || 0;
        const newStock = Math.max(0, curStock - qty);
        const patch = { stock: newStock };
        // v3.19.37 同步回退移动加权平均成本，避免退货把后续毛利率算歪；
        // 退回成本取「本行进价」与「当前均价」较小值，防止减出负成本。
        if (newStock > 0 && curStock > 0) {
          const retCost = Math.min(Number(it.unitCost) || 0, curCost);
          patch.costPrice = Math.max(0, Math.round((curStock * curCost - qty * retCost) / newStock));
        }
        await transaction.collection('goods').doc(it.goodsId).update({ data: patch });
      }
      it.returnedQty += qty;
      const cost = Number(it.unitCost) || 0;
      totalCost += cost * qty;
      retDetails.push({
        idx: i, name: it.name, spec: it.spec, goodsId: it.goodsId,
        isSerial: !!it.isSerial, qty, imeis, unitCost: cost, amount: cost * qty
      });
    }
    if (!retDetails.length) throw new Error('没有有效的退货明细');

    // ① 更新采购单退货进度
    await transaction.collection('purchases').doc(event.id).update({ data: {
      items,
      returnedQty: items.reduce((s, x) => s + (Number(x.returnedQty) || 0), 0),
      returnCount: (Number(po.returnCount) || 0) + 1
    }});
    // ③ 生成独立退货单
    await transaction.collection('purchase_returns').add({ data: {
      orderNo: 'PR' + Date.now(),
      poId: event.id, poOrderNo: po.orderNo || '',
      supplierId: po.supplierId || '', supplierName: po.supplierName || '',
      items: retDetails,
      totalCost,
      reason,
      createBy: viewer.OPENID,
      createTime: db.serverDate()
    }});
    await transaction.commit();
    return { code: 0, data: {
      ok: true,
      qty: retDetails.reduce((s, d) => s + d.qty, 0),
      amount: totalCost
    }};
  } catch (e) {
    await transaction.rollback();
    return { code: 1, msg: e.message || '退货失败' };
  }
}

// 退货单列表（最近 N 张，供采购 Tab 查看退货记录）
async function returnList(db, cloud, viewer) {
  const res = await db.collection('purchase_returns')
    .orderBy('createTime', 'desc').limit(100).get().catch(() => ({ data: [] }));
  const list = (res.data || []).map(r => ({
    _id: r._id, orderNo: r.orderNo || '', poOrderNo: r.poOrderNo || '',
    supplierName: r.supplierName || '未指定供应商',
    qty: (r.items || []).reduce((s, d) => s + (Number(d.qty) || 0), 0),
    amountYuan: ((Number(r.totalCost) || 0) / 100).toFixed(2),
    reason: r.reason || '', items: r.items || [],
    createTime: ymdStr(r.createTime)
  }));
  return { code: 0, data: { list } };
}

// v3.19.26 登记/修改采购物流（快递单号 + 运费）：确认到货的前置条件
// 快递单号可多个（扫码/手动），运费可为 0；两者都必须显式提交（填「无」也行）
async function updateLogistics(db, cloud, event, viewer) {
  if (viewer.role !== 'owner' && viewer.role !== 'manager') return { code: 403, msg: '仅店长/值班管理可登记物流' };
  if (!event.id) return { code: 1, msg: '参数不全' };
  const freightFen = Math.max(0, Math.round(Number(event.freightFen) || 0));
  const trackingNos = (Array.isArray(event.trackingNos) ? event.trackingNos : [])
    .map(x => String(x || '').trim().slice(0, 40))
    .filter(Boolean).slice(0, 20);
  await db.collection('purchases').doc(event.id).update({ data: {
    freightFen, trackingNos,
    logisticsSet: true,           // 显式提交过即算登记（内容可为「无」和 0）
    logisticsTime: db.serverDate(),
    logisticsBy: viewer.OPENID
  }});
  return { code: 0, data: { ok: true, freightFen, trackingNos } };
}

// ===== v3.19.41 采购单软删除 + 回收站（仅店长 owner）=====
// 设计：不物理删除、不动库存——已入库的库存是实际货物，删单只把它移入回收站；
// 采购单打 deleted=true 标记后从正常列表消失，店长可在回收站查看/恢复。
// 权限：删除/恢复/查看回收站仅 owner（比新建/到货更严，值班管理 manager 也不能删）。

// 批量软删除：event.ids = [采购单_id]，event.reason = 删除原因（像盘点一样留痕）
async function deletePO(db, cloud, event, viewer) {
  if (viewer.role !== 'owner') return { code: 403, msg: '仅店长可删除采购单' };
  const ids = (Array.isArray(event.ids) ? event.ids : []).map(String).filter(Boolean).slice(0, 100);
  if (!ids.length) return { code: 1, msg: '请先勾选要删除的采购单' };
  const reason = String(event.reason || '').trim().slice(0, 200) || '未填写原因';
  // 记录操作人姓名（getViewer 未带 name，单独查一次）
  const uRes = await db.collection('users').where({ openid: viewer.OPENID }).get().catch(() => ({ data: [] }));
  const operator = (uRes.data[0] || {}).name || '店长';
  const now = db.serverDate();
  let ok = 0, skipped = 0;
  for (const id of ids) {
    const doc = await db.collection('purchases').doc(id).get().catch(() => null);
    if (!doc || !doc.data || doc.data.deleted) { skipped++; continue; }
    await db.collection('purchases').doc(id).update({ data: {
      deleted: true,
      deleteReason: reason,
      deleteBy: viewer.OPENID,
      deleteByName: operator,
      deleteTime: now
    }});
    ok++;
  }
  return { code: 0, data: { ok, skipped } };
}

// 回收站列表：已软删除的采购单，仅店长可见
async function deletedPOList(db, cloud, viewer) {
  if (viewer.role !== 'owner') return { code: 403, msg: '仅店长可查看采购回收站' };
  const res = await db.collection('purchases')
    .where({ deleted: true })
    .orderBy('deleteTime', 'desc').limit(100).get().catch(() => ({ data: [] }));
  const list = (res.data || []).map(r => {
    const items = Array.isArray(r.items) && r.items.length ? r.items : [{
      name: r.name || '', spec: r.spec || '', qty: r.qty || 0, unitCost: r.unitCost || 0
    }];
    const qtyTotal = items.reduce((s, it) => s + (Number(it.qty) || 0), 0);
    const amount = r.totalCost || items.reduce((s, it) => s + (Number(it.unitCost) || 0) * (Number(it.qty) || 0), 0);
    return {
      _id: r._id, orderNo: r.orderNo || '',
      supplierName: r.supplierName || '未指定供应商',
      status: r.status || '', source: r.source || 'manual',
      qtyTotal, amount,
      note: r.note || '', eta: ymdStr(r.etaDate),
      createTime: ymdStr(r.createTime),
      deleteReason: r.deleteReason || '',
      deleteByName: r.deleteByName || '店长',
      deleteTime: ymdStr(r.deleteTime),
      itemNames: items.map(it => (it.name || '') + (it.spec ? '(' + it.spec + ')' : '')).join('、')
    };
  });
  return { code: 0, data: { list } };
}

// 从回收站恢复：event.ids = [采购单_id]，仅店长
async function restorePO(db, cloud, event, viewer) {
  if (viewer.role !== 'owner') return { code: 403, msg: '仅店长可恢复采购单' };
  const ids = (Array.isArray(event.ids) ? event.ids : []).map(String).filter(Boolean).slice(0, 100);
  if (!ids.length) return { code: 1, msg: '参数不全' };
  const _ = db.command;
  let ok = 0;
  for (const id of ids) {
    const doc = await db.collection('purchases').doc(id).get().catch(() => null);
    if (!doc || !doc.data || !doc.data.deleted) continue;
    await db.collection('purchases').doc(id).update({ data: {
      deleted: _.remove(), deleteReason: _.remove(),
      deleteBy: _.remove(), deleteByName: _.remove(), deleteTime: _.remove()
    }});
    ok++;
  }
  return { code: 0, data: { ok } };
}

module.exports = { purchaseOrderApi };
