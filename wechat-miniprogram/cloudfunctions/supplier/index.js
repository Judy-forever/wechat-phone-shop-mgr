// 云函数 supplier：供应商档案管理
// 权限：店长 / 值班管理，或被授权 procurement 的店员
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

async function getViewer() {
  const { OPENID } = cloud.getWXContext();
  const u = await db.collection('users').where({ openid: OPENID }).get();
  const user = u.data[0] || {};
  const role = user.role || 'staff';
  const perms = user.permissions || [];
  const allowed = role === 'owner' || role === 'manager' || perms.includes('procurement');
  return { allowed };
}

exports.main = async (event) => {
  const { allowed } = await getViewer();
  if (!allowed) return { code: 403, msg: '无供应商管理权限' };

  const { action } = event;
  if (action === 'list') return list();
  if (action === 'add') return add(event);
  if (action === 'update') return update(event);
  if (action === 'del') return del(event);
  return { code: 1, msg: '未知操作' };
};

async function list() {
  const res = await db.collection('suppliers').orderBy('createTime', 'desc').limit(100).get();
  return { code: 0, data: res.data };
}

async function add(event) {
  const { name, contact, phone, address, note } = event;
  if (!name) return { code: 1, msg: '供应商名称为空' };
  const r = await db.collection('suppliers').add({ data: {
    name, contact: contact || '', phone: phone || '',
    address: address || '', note: note || '',
    createTime: db.serverDate()
  }});
  return { code: 0, data: { _id: r._id } };
}

async function update(event) {
  const { _id, name, contact, phone, address, note } = event;
  if (!_id || !name) return { code: 1, msg: '参数不全' };
  await db.collection('suppliers').doc(_id).update({ data: {
    name, contact: contact || '', phone: phone || '',
    address: address || '', note: note || ''
  }});
  return { code: 0, data: { ok: true } };
}

async function del(event) {
  const { _id } = event;
  if (!_id) return { code: 1, msg: '缺少 ID' };
  await db.collection('suppliers').doc(_id).remove();
  return { code: 0, data: { ok: true } };
}
