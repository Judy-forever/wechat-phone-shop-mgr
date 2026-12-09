// 云函数 recycle：二手回收（参考价仅 Boss 端）+ 旧机自动入库
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { action } = event;
  if (action === 'estimate') return estimate(event, OPENID);
  if (action === 'create') return create(event);
  if (action === 'list') return list();
  return { code: 1, msg: '未知操作' };
};

async function getUserRole(openid) {
  const res = await db.collection('users').where({ openid }).get();
  return res.data.length ? res.data[0].role : 'staff';
}

// 估价：参考价仅 Boss 端返回（PRD 决策：参考价仅店主可见）
async function estimate(event, openid) {
  const { model, condition } = event;
  const role = await getUserRole(openid);
  const data = { model, condition };
  if (role === 'owner') {
    // TODO: 接入参考价数据源；当前用占位参考区间（分）
    data.referenceRange = [10000, 16000]; // 仅示例，上线前对接真实数据源
  }
  return { code: 0, data };
}

async function create(event) {
  const { model, imei, condition, recyclePrice, type, customerPhone } = event;
  if (!imei) return { code: 1, msg: '缺少串码' };
  const priceFen = Math.round(Number(recyclePrice || 0) * 100);

  const transaction = await db.startTransaction();
  try {
    // 旧机串码建档：状态=回收
    await transaction.collection('serials').add({ data: {
      goodsId: '', imei, status: '回收',
      costPrice: priceFen, history: [{ status: '回收', time: new Date() }],
      createTime: db.serverDate()
    }});

    // 自动建「二手-型号」商品档案（避免 goodsId 为空）
    const g = await transaction.collection('goods').add({ data: {
      name: '二手-' + (model || '未知机型'), brand: '', model: model || '',
      isSerial: true, category: '二手', costPrice: priceFen,
      salePrice: priceFen, stock: 0, status: 'on', createTime: db.serverDate()
    }});
    // 回填串码 goodsId
    await transaction.collection('serials').where({ imei, status: '回收' })
      .update({ data: { goodsId: g._id } });

    // 回收单
    await transaction.collection('recycles').add({ data: {
      orderNo: 'R' + Date.now(), model, imei, condition,
      recyclePrice: priceFen, type: type || 'cash', customerPhone: customerPhone || '',
      createTime: db.serverDate()
    }});

    // 现金回收 = 付款给客户（支出）；以旧换新由销售单抵扣，不计此流水
    if (type !== 'tradein') {
      await transaction.collection('ledgers').add({ data: {
        bizType: 'recycle', orderNo: 'R' + Date.now(), amount: priceFen,
        direction: 'out', reconciled: false, createTime: db.serverDate()
      }});
    }

    await transaction.commit();
    return { code: 0, data: { goodsId: g._id } };
  } catch (e) {
    await transaction.rollback();
    return { code: 1, msg: e.message || '回收失败' };
  }
}

async function list() {
  const res = await db.collection('recycles')
    .orderBy('createTime', 'desc').limit(50).get();
  return { code: 0, data: res.data };
}
