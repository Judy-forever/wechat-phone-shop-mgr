// 云函数 repair：维修接单 + 工单状态流转 + 完工结算（配件成本 + 人工费 + 维修人业绩）
// 状态机：待维修 -> 维修中 -> 待取件 -> 已完成 / 已取消（任意未完结状态可取消，可计费用）
// v1.8：① 预约取件改为「日期 + 时间」精确选择（promiseAt 时间戳，可算超期）；
//      ② 记录收件时间（receiveTime）；③ 超期未取预警（overdue）；④ 取消工单（含费用结算）；
//      ⑤ 删除已取消工单（仅店长）；⑥ 取消时串码自动回到「在库」
// v3.18.21：① 记录接单人（acceptorOpenid/acceptorName），业绩归属接单人；
//           ② 权限收紧：只有接单人和老板可操作工单（流转/完工/取消），其他员工只读
// v3.18.22：完工配件的 partsDetail.name 带规格（名称(版本) 规格），工单详情不再只显示大类
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const FLOW = {
  '待维修': ['维修中', '已取消'],
  '维修中': ['待取件', '已取消'],
  '待取件': ['已完成', '已取消'],
  '已完成': [],
  '已取消': []
};

async function getViewer() {
  const { OPENID } = cloud.getWXContext();
  const u = await db.collection('users').where({ openid: OPENID }).get();
  const user = u.data[0] || {};
  const role = user.role || 'staff';
  return { OPENID, role, canPrice: role === 'owner' || role === 'manager' };
}

// 剔除成本/毛利（店员不可见）
const stripMoney = r => {
  const c = { ...r };
  delete c.partsCost;
  delete c.profit;
  if (Array.isArray(c.parts)) c.parts = c.parts.map(p => { const x = { ...p }; delete x.cost; return x; });
  return c;
};

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { action } = event;
  if (action === 'create') return create(event, OPENID);
  if (action === 'update') return update(event, OPENID);
  if (action === 'list') return list();
  if (action === 'remove') return remove(event);
  return { code: 1, msg: '未知操作' };
};

async function create(event, openid) {
  const { imei, model, fault, estimatePrice, customerPhone, promiseAt, promiseText } = event;
  if (!imei && !model) return { code: 1, msg: '缺少机型或串码' };

  // v3.18.21 接单人：谁创建工单就归谁，业绩也算在接单人身上
  const u = await db.collection('users').where({ openid }).get();
  const acceptorName = (u.data[0] && u.data[0].name) || '员工';

  // 串码若在库，置「维修中」
  if (imei) {
    await db.collection('serials').where({ imei, status: '在库' })
      .update({ data: { status: '维修中' } });
  }

  const now = new Date();
  const r = await db.collection('repairs').add({ data: {
    orderNo: 'W' + Date.now(), imei: imei || '', model: model || '',
    fault: fault || '', estimatePrice: Math.round(Number(estimatePrice || 0) * 100),
    promiseAt: Number(promiseAt) > 0 ? Number(promiseAt) : null, // 预约取件时间（ms 时间戳，用于超期预警）
    promiseText: promiseText || '',                               // 时间选择器不便表达时的备注
    receiveTime: now,                                             // 收件时间（= 接单时间）
    status: '待维修', customerPhone: customerPhone || '',
    acceptorOpenid: openid,                                       // v3.18.21 接单人 openid
    acceptorName,                                                 // v3.18.21 接单人姓名
    parts: [], laborFee: 0, partsFee: 0, totalFee: 0,
    createTime: db.serverDate()
  }});
  return { code: 0, data: { _id: r._id } };
}

async function update(event, openid) {
  const { id, nextStatus, laborFee, parts = [], cancelFee, cancelReason } = event;
  const doc = await db.collection('repairs').doc(id).get();
  if (!doc.data) return { code: 1, msg: '工单不存在' };

  // v3.18.21 权限收紧：只有接单人和老板可操作（流转/完工/取消），其他员工只读
  // 兼容说明：旧工单无 acceptorOpenid 字段，同样仅老板可操作，避免店员误动他人的单
  const viewer = await getViewer();
  const isAcceptor = doc.data.acceptorOpenid && doc.data.acceptorOpenid === openid;
  if (viewer.role !== 'owner' && !isAcceptor) {
    return { code: 403, msg: '只有接单人和老板可以操作该工单' };
  }

  const cur = doc.data.status;
  const allowed = FLOW[cur] || [];
  if (!allowed.includes(nextStatus)) {
    return { code: 1, msg: `状态不能从「${cur}」流转到「${nextStatus}」` };
  }

  const transaction = await db.startTransaction();
  try {
    const patch = { status: nextStatus };

    if (nextStatus === '已取消') {
      // 取消工单：可计费用（如已更换配件费/检测费），串码回到「在库」
      const fee = Math.round(Number(cancelFee || 0));
      patch.cancelFee = fee;
      patch.cancelReason = cancelReason || '';
      patch.canceledBy = openid;
      patch.cancelTime = db.serverDate();
      patch.totalFee = fee;
      if (fee > 0) {
        await transaction.collection('ledgers').add({ data: {
          bizType: 'repair_cancel', orderNo: doc.data.orderNo,
          amount: fee, direction: 'in', reconciled: false, createTime: db.serverDate()
        }});
      }
      // 该单若挂了在库串码，取消后自动恢复「在库」可售
      if (doc.data.imei) {
        const s = await transaction.collection('serials')
          .where({ imei: doc.data.imei, status: '维修中' }).get();
        if (s.data.length) {
          await transaction.collection('serials').doc(s.data[0]._id)
            .update({ data: { status: '在库' } });
        }
      }
    }

    if (nextStatus === '已完成') {
      // 完工结算：故障配件出库计成本 + 人工费 + 维修业绩归属
      let partsFee = 0, partsCost = 0;
      const partsDetail = [];
      for (const p of parts) {
        const g = await transaction.collection('goods').doc(p.goodsId).get();
        if (!g.data) throw new Error('配件不存在');
        if (g.data.isSerial) throw new Error('维修配件不支持串码商品: ' + g.data.name);
        const qty = Math.max(Number(p.qty) || 1, 1);
        if ((g.data.stock || 0) < qty) throw new Error('配件库存不足: ' + g.data.name);
        const price = p.price != null ? Math.round(Number(p.price)) : (g.data.salePrice || 0);
        partsFee += price * qty;
        partsCost += (g.data.costPrice || 0) * qty;
        const head = g.data.version ? `${g.data.name}(${g.data.version})` : g.data.name;
        const partName = [head, g.data.spec].filter(Boolean).join(' ');  // v3.18.22 配件名带规格
        partsDetail.push({ goodsId: p.goodsId, name: partName, qty, price, cost: g.data.costPrice || 0 });
        await transaction.collection('goods').doc(p.goodsId)
          .update({ data: { stock: _.inc(-qty) } });
      }
      const labor = Math.round(Number(laborFee || 0));
      const totalFee = partsFee + labor;
      patch.parts = partsDetail;
      patch.laborFee = labor;
      patch.partsFee = partsFee;
      patch.partsCost = partsCost;
      patch.totalFee = totalFee;
      patch.profit = totalFee - partsCost;   // 维修毛利 = 配件售价合计 + 人工费 - 配件成本
      // v3.18.21 维修业绩归属：开单算在接单人身上（老板代点完工时也归接单人）
      patch.repairer = doc.data.acceptorOpenid || openid;
      patch.repairerName = doc.data.acceptorName || '';
      patch.doneTime = db.serverDate();

      // 完工收费记收入（配件 + 人工）
      await transaction.collection('ledgers').add({ data: {
        bizType: 'repair', orderNo: doc.data.orderNo, amount: totalFee, direction: 'in',
        reconciled: false, createTime: db.serverDate()
      }});
    }

    await transaction.collection('repairs').doc(id).update({ data: patch });
    await transaction.commit();
    return { code: 0, data: { ok: true } };
  } catch (e) {
    await transaction.rollback();
    return { code: 1, msg: e.message || '更新失败' };
  }
}

async function list() {
  const viewer = await getViewer();
  const res = await db.collection('repairs')
    .orderBy('createTime', 'desc').limit(50).get();
  const now = Date.now();
  const data = res.data.map(r => {
    // 超期预警：有预约时间、未完结（待维修/维修中/待取件）、已过预约时刻
    const active = ['待维修', '维修中', '待取件'].includes(r.status);
    r.overdue = !!(active && r.promiseAt && r.promiseAt < now);
    r.overdueHours = r.overdue ? Math.round((now - r.promiseAt) / 3600000) : 0;
    return r;
  }).map(r => viewer.canPrice ? r : stripMoney(r));
  return { code: 0, data };
}

// 删除工单：仅店长，且只允许删除「已取消」的工单（避免误删有收入记录的单）
async function remove(event) {
  const viewer = await getViewer();
  if (viewer.role !== 'owner') return { code: 403, msg: '删除工单仅店长可操作' };
  const { id } = event;
  const doc = await db.collection('repairs').doc(id).get();
  if (!doc.data) return { code: 1, msg: '工单不存在' };
  if (doc.data.status !== '已取消') {
    return { code: 1, msg: '只能删除「已取消」的工单，未完结请先取消' };
  }
  await db.collection('repairs').doc(id).remove();
  return { code: 0, data: { ok: true } };
}
