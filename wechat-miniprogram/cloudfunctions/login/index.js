// 云函数 login：微信授权登录（v3.12 注册审核流状态机）
// 返回 data 分支：
//   { needSetup: true }                首次登录/未注册 → 前端跳注册页（输店铺邀请码）
//   { removed: true, name }            已退出/被移除 → 状态页（可申请重新加入，需店长审核）
//   { pending: true, name, shopName }  申请中 → 等待店长审核页
//   正常用户 { _id, role, ... }        进小程序
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async () => {
  const { OPENID } = cloud.getWXContext();
  const users = db.collection('users');
  const res = await users.where({ openid: OPENID }).get();

  let user;
  if (res.data.length === 0) {
    // 首次登录：未注册状态，由前端注册页引导输入店铺邀请码
    const doc = {
      openid: OPENID,
      role: 'staff',
      name: '店员',
      avatarUrl: '',
      shopId: null,
      shopName: '',
      status: 'unregistered',   // unregistered → pending → active / removed
      permissions: [],
      createTime: db.serverDate()
    };
    const r = await users.add({ data: doc });
    user = { _id: r._id, ...doc };
  } else {
    user = res.data[0];
  }

  const status = user.status || 'active';

  // v3.13.1 店长建店后若无工号，登录时自动分配（店内最大号+1）
  if (user.role === 'owner' && user.shopId && !user.staffNo) {
    const all = await users.where({ shopId: user.shopId }).field({ staffNo: true }).limit(200).get();
    let max = 0;
    all.data.forEach(x => { const n = parseInt(x.staffNo, 10); if (n > max) max = n; });
    const no = String(max + 1).padStart(3, '0');
    await users.doc(user._id).update({ data: { staffNo: no } });
    user.staffNo = no;
  }

  // 兼容老数据：已登录过但没有 status/shopId 的用户视为正常成员
  const isLegacy = !user.status && !('shopId' in user);
  if (status === 'removed' && !isLegacy) {
    return { code: 0, data: { removed: true, name: user.name || '', shopId: user.shopId || null } };
  }
  if (status === 'pending' && !isLegacy) {
    return { code: 0, data: { pending: true, name: user.name || '', shopName: user.shopName || '' } };
  }
  if (status === 'unregistered') {
    return { code: 0, data: { needSetup: true } };
  }

  return {
    code: 0,
    data: {
      _id: user._id,
      openid: OPENID,
      role: user.role,
      name: user.name,
      permissions: user.permissions || [],
      avatarUrl: user.avatarUrl || '',
      status: isLegacy ? 'active' : status,
      shopId: user.shopId || null,
      shopName: user.shopName || '',
      staffNo: user.staffNo || '',        // v3.13.1 工号（此前漏返回，前端不显示）
      phone: user.phone || '',            // v3.13.1 详细资料字段
      birthday: user.birthday || '',
      address: user.address || ''
    }
  };
};
