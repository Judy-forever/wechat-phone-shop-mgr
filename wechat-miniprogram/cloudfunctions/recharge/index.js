// 云函数 recharge：话费/流量充值登记（纯留痕，现金核对用）
// 业务事实：话费直充到后台，店内不具备营收——无成本/售价/毛利概念，
// 不计入销售额与资金流水，只记录「面额 vs 实收现金」便于现金核对
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

exports.main = async (event) => {
  const { action } = event;
  if (action === 'create') return create(event);
  if (action === 'list') return list();
  return { code: 1, msg: '未知操作' };
};

async function create(event) {
  const { phone, carrier, faceValue, cashReceived, note } = event;
  if (!phone) return { code: 1, msg: '号码为空' };
  const orderNo = 'H' + Date.now();

  await db.collection('recharges').add({ data: {
    orderNo, phone, carrier: carrier || '',
    faceValue: faceValue || '',                        // 充值面额（展示用）
    cashReceived: Math.round(Number(cashReceived || 0) * 100), // 实收现金（分），现金核对依据
    note: note || '',
    status: '已直充后台',
    createTime: db.serverDate()
  }});
  return { code: 0, data: { ok: true } };
}

// 最近登记 + 今日汇总（现金核对：应收现金 = 实收合计）
async function list() {
  const res = await db.collection('recharges')
    .orderBy('createTime', 'desc').limit(50).get();

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const tRes = await db.collection('recharges')
    .where({ createTime: _.gte(today) }).get();

  const summary = {
    count: tRes.data.length,
    faceTotal: tRes.data.reduce((s, x) => s + (Number(x.faceValue) || 0) * 100, 0),
    cashTotal: tRes.data.reduce((s, x) => s + (x.cashReceived || 0), 0)
  };
  return { code: 0, data: { list: res.data, summary } };
}
