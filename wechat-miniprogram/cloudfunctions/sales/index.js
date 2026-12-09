// 云函数 sales：销售开单（串码校验 + 事务扣库存 + 幂等 + 资金流水）、订单列表、退款回冲
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { action } = event;
  if (action === 'create') return create(event, OPENID);
  if (action === 'list') return list();
  if (action === 'refund') return refund(event);
  return { code: 1, msg: '未知操作' };
};

// 唯一业务单号（幂等键）
function genOrderNo(prefix) {
  return prefix + Date.now() + String(Math.floor(Math.random() * 10000)).padStart(4, '0');
}

async function create(event, openid) {
  const { items = [], payMethods = [], manualTotal } = event; // manualTotal: 整单打包价（分，议价）
  if (!items.length) return { code: 1, msg: '购物车为空' };

  const orderNo = genOrderNo('S');
  const transaction = await db.startTransaction();
  try {
    // 1) 校验串码在库 / 非串码库存充足，并取成本
    for (const it of items) {
      if (it.isSerial) {
        // 「回收」状态的二手机也可直接开单售卖（回收价即成本，售价成交时议价定）
        const s = await transaction.collection('serials')
          .where({ imei: it.imei, status: _.in(['在库', '回收']) }).get();
        if (!s.data.length) throw new Error('串码不在库或已售: ' + it.imei);
        it.costPrice = s.data[0].costPrice || 0;
      } else {
        const g = await transaction.collection('goods').doc(it.goodsId).get();
        const stock = g.data.stock || 0;
        if (stock < it.qty) throw new Error('库存不足: ' + (g.data.name || it.goodsId));
        it.costPrice = g.data.costPrice || 0;
      }
    }

    // 2) 扣库存 / 改串码状态
    for (const it of items) {
      if (it.isSerial) {
        await transaction.collection('serials').where({ imei: it.imei })
          .update({ data: { status: '已售', soldTime: db.serverDate() } });
      } else {
        await transaction.collection('goods').doc(it.goodsId)
          .update({ data: { stock: _.inc(-it.qty) } });
      }
    }

    // 3) 金额与毛利（分）：支持整单打包议价——实收金额优先，毛利 = 实收 - 总成本
    const listAmount = items.reduce((s, it) => s + it.price * it.qty, 0);
    const amount = manualTotal ? Math.round(Number(manualTotal)) : listAmount;
    if (!(amount >= 0)) throw new Error('收款金额非法');
    const totalCost = items.reduce((s, it) => s + it.costPrice * it.qty, 0);
    const profit = amount - totalCost;

    // 4) 销售单（幂等键 orderNo；议价时留原价合计便于追溯）
    await transaction.collection('sales').add({ data: {
      orderNo, items, totalAmount: amount, listAmount: manualTotal ? listAmount : null,
      bargain: !!manualTotal, totalCost, profit, payMethods,
      createBy: openid, createTime: db.serverDate(), refundStatus: 'none'
    }});

    // 5) 资金流水（对账基础）
    await transaction.collection('ledgers').add({ data: {
      bizType: 'sale', orderNo, amount, direction: 'in',
      reconciled: false, createTime: db.serverDate()
    }});

    await transaction.commit();
    return { code: 0, data: { orderNo, amount, profit } };
  } catch (e) {
    await transaction.rollback();
    return { code: 1, msg: e.message || '开单失败' };
  }
}

async function list() {
  const res = await db.collection('sales')
    .orderBy('createTime', 'desc').limit(50).get();
  return { code: 0, data: res.data };
}

async function refund(event) {
  const { saleId, refundAmount, serialIds = [] } = event;
  if (!saleId) return { code: 1, msg: '缺少订单' };
  const amount = Number(refundAmount);
  if (!(amount > 0)) return { code: 1, msg: '退款金额非法' };

  const transaction = await db.startTransaction();
  try {
    const sale = await transaction.collection('sales').doc(saleId).get();
    if (!sale.data) throw new Error('订单不存在');
    const refunded = sale.data.refunded || 0;
    if (refunded + amount > sale.data.totalAmount) throw new Error('退款超原单金额');

    // 串码回冲：已售 -> 在库
    for (const imei of serialIds) {
      await transaction.collection('serials').where({ imei, status: '已售' })
        .update({ data: { status: '在库' } });
    }

    // 退款流水 + 更新订单退款状态
    await transaction.collection('refunds').add({ data: {
      saleId, orderNo: sale.data.orderNo, amount,
      serialIds, reason: event.reason || '', createTime: db.serverDate()
    }});
    await transaction.collection('sales').doc(saleId).update({ data: {
      refunded: refunded + amount,
      refundStatus: (refunded + amount >= sale.data.totalAmount) ? 'full' : 'partial'
    }});

    // 资金流水（负向 = 出）
    await transaction.collection('ledgers').add({ data: {
      bizType: 'refund', orderNo: sale.data.orderNo, amount, direction: 'out',
      reconciled: false, createTime: db.serverDate()
    }});

    await transaction.commit();
    return { code: 0, data: { ok: true } };
  } catch (e) {
    await transaction.rollback();
    return { code: 1, msg: e.message || '退款失败' };
  }
}
