// 云函数 profile：更新当前用户的昵称/头像/详细资料（v3.12.4 新增手机号、生日、地址）
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { name, avatarUrl, phone, birthday, address } = event;

  const patch = {};
  if (name !== undefined) patch.name = String(name).slice(0, 30);
  if (avatarUrl !== undefined) patch.avatarUrl = avatarUrl;

  // v3.12.4 详细资料（本人自填，白名单字段 + 简单校验）
  if (phone !== undefined) {
    const p = String(phone).trim();
    if (p && !/^[\d\-+ ]{5,20}$/.test(p)) return { code: 1, msg: '手机号格式不正确' };
    patch.phone = p;
  }
  if (birthday !== undefined) {
    const b = String(birthday).trim();
    if (b && !/^\d{4}-\d{2}-\d{2}$/.test(b)) return { code: 1, msg: '生日格式不正确' };
    patch.birthday = b;
  }
  if (address !== undefined) patch.address = String(address).trim().slice(0, 100);

  if (Object.keys(patch).length === 0) return { code: 1, msg: '无更新内容' };

  const res = await db.collection('users').where({ openid: OPENID }).update({ data: patch });
  return { code: 0, data: { updated: res.stats.updated } };
};
