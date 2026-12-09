// 云函数 staff：员工与权限管理 + 成员变动留痕 + 店铺注册审核流（v3.12）+ 工作交接资料双版本（v3.13.4）
// 角色模型：owner(店长) / manager(值班管理) / staff(店员)
// staff 可被店长授权：purchase(入库) / stockcheck(盘点) / procurement(采购与供应商) / stockstat(库存状态)
// v3.12 注册审核流：
//   店长 createShop 取店名 → 生成 6 位店铺邀请码（可重置）；店长建店仅现有 owner 可调（方案B 数据隔离后才放开任意注册建店）
//   店员 applyShop 输码申请加入 / 被移除成员重新申请 → status='pending' 待审核
//   店长 approveStaff / rejectStaff 审核通过或拒绝，全部留痕 staff_logs
// v3.13 店长也分配工号；v3.13.4 详细资料双版本（员工自填版 + 店长修改版，可恢复）
// 集合：users / staff_logs / shops
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

const ROLE_TEXT = { owner: '店长', manager: '值班管理', staff: '店员' };
const TYPE_TEXT = { join: '加入', leave: '主动退出', remove: '被移除', role: '角色调整', apply: '申请加入', reject: '审核未通过' };

// 时间格式化（东八区 MM-DD HH:mm）
function fmtTime(d) {
  if (!d) return '';
  const t = new Date(new Date(d).getTime() + 8 * 3600 * 1000);
  const p = n => (n < 10 ? '0' + n : '' + n);
  return (t.getMonth() + 1) + '-' + p(t.getDate()) + ' ' + p(t.getHours()) + ':' + p(t.getMinutes());
}

async function getUser() {
  const { OPENID } = cloud.getWXContext();
  const u = await db.collection('users').where({ openid: OPENID }).get();
  return { OPENID, user: u.data[0] || null };
}

// 写变动记录（双端删除标记默认 false）
async function addLog(type, target, opName, detail) {
  await db.collection('staff_logs').add({ data: {
    shopId: target.shopId || null,
    type,
    userId: target._id || '',
    userName: target.name || '未命名',
    opName: opName || '',
    detail: detail || '',
    time: new Date(),
    deletedByOwner: false,
    deletedByStaff: false
  }});
}

// 6 位数字邀请码
function genCode() {
  let c = '';
  for (let i = 0; i < 6; i++) c += Math.floor(Math.random() * 10);
  return c;
}

exports.main = async (event) => {
  const { action } = event;
  const { user } = await getUser();

  // ---- 本人操作（不需要店长身份）----
  if (action === 'myLogs') return myLogs(user);
  if (action === 'delLog') return delLog(event, user);
  if (action === 'delLogs') return delLogs(event, user);
  if (action === 'leave') return leave(user);
  if (action === 'applyShop') return applyShop(event, user);   // 输码申请加入 / 被移除后重新申请

  // ---- 店长操作 ----
  if (!user || user.role !== 'owner') return { code: 403, msg: '仅店长可管理员工权限' };
  if (action === 'list') return list(user);                    // v3.12 返回 {members, pending, shop, ownerStaffNo}
  if (action === 'logs') return ownerLogs();
  if (action === 'setStaff') return setStaff(event, user);
  if (action === 'removeStaff') return removeStaff(event, user);
  if (action === 'createShop') return createShop(event, user); // 取店名建店，拿邀请码
  if (action === 'resetJoinCode') return resetJoinCode(user);
  if (action === 'approveStaff') return approveStaff(event, user);
  if (action === 'rejectStaff') return rejectStaff(event, user);
  if (action === 'updateProfile') return updateProfile(event, user);  // v3.13.4 店长修改成员详细资料（店长版本）
  if (action === 'getStaff') return getStaff(event, user);            // v3.13.4 单成员资料（员工版+店长版）
  return { code: 1, msg: '未知操作' };
};

// ======== 店铺与审核流 ========

// 店长建店（取名可重复，唯一性靠 _id）；重复调用返回已有店铺
async function createShop(event, owner) {
  const name = String(event.name || '').trim().slice(0, 30);
  if (!name) return { code: 1, msg: '请输入店铺名称' };

  // 兼容：owner 已绑定店铺 → 直接返回邀请码
  if (owner.shopId) {
    const old = await db.collection('shops').doc(owner.shopId).get().catch(() => null);
    if (old && old.data) return { code: 0, data: { shopId: old.data._id, name: old.data.name, joinCode: old.data.joinCode } };
  }

  const joinCode = genCode();
  const r = await db.collection('shops').add({ data: {
    name,
    ownerOpenid: owner.openid,
    joinCode,          // 邀请码可重置（resetJoinCode）
    createTime: new Date()
  }});
  await db.collection('users').doc(owner._id).update({ data: { shopId: r._id, shopName: name } });
  return { code: 0, data: { shopId: r._id, name, joinCode } };
}

// 店长重置邀请码（防泄露）
async function resetJoinCode(owner) {
  if (!owner.shopId) return { code: 1, msg: '请先创建店铺' };
  const joinCode = genCode();
  await db.collection('shops').doc(owner.shopId).update({ data: { joinCode } });
  return { code: 0, data: { joinCode } };
}

// 店员申请加入：
//  · 已绑定店铺（退出/被移除的）→ 直接重新申请，status='pending' 待店长审核
//  · 未绑定店铺（首次登录/未注册）→ 需要 6 位邀请码，匹配店铺后绑定并待审核
async function applyShop(event, user) {
  if (!user) return { code: 1, msg: '请先登录' };
  if (user.role === 'owner') return { code: 1, msg: '店长无需申请加入' };
  if (user.status === 'active' && user.shopId) return { code: 1, msg: '你已是店铺成员' };

  let shopId = user.shopId;
  let shopName = user.shopName || '';

  if (!shopId) {
    const code = String(event.code || '').trim();
    if (!/^\d{6}$/.test(code)) return { code: 1, msg: '请输入 6 位数字邀请码' };
    const s = await db.collection('shops').where({ joinCode: code }).get();
    if (!s.data.length) return { code: 1, msg: '邀请码不存在，请向店长确认' };
    shopId = s.data[0]._id;
    shopName = s.data[0].name;
  }

  // v3.12.1 注册时填写的昵称/头像一并保存（微信一键填入能力）
  const upd = { shopId, shopName, status: 'pending', role: 'staff', permissions: [], removedTime: null };
  const applyName = String(event.name || '').trim().slice(0, 20);
  if (applyName) upd.name = applyName;
  if (event.avatarUrl) upd.avatarUrl = event.avatarUrl;
  await db.collection('users').doc(user._id).update({ data: upd });
  await addLog('apply', { ...user, shopId, shopName }, user.name || '未命名', shopName ? '申请加入「' + shopName + '」' : '');
  return { code: 0, data: { ok: true, shopName } };
}

// 店长审核通过：恢复成员身份（店员、无权限，需重新授权）
async function approveStaff(event, owner) {
  const { userId } = event;
  const target = await db.collection('users').doc(userId).get().catch(() => null);
  if (!target || !target.data) return { code: 1, msg: '用户不存在' };
  const t = target.data;
  if (t.status !== 'pending') return { code: 1, msg: '该用户不在待审核状态' };

  // v3.12.1 分配唯一工号（店员编号，改名不影响；重新加入者保留原工号）
  let staffNo = t.staffNo;
  if (!staffNo) {
    const cnt = await db.collection('users').where({ shopId: t.shopId || null, status: 'active' }).count();
    staffNo = String((cnt.total || 0) + 1).padStart(3, '0');
  }
  await db.collection('users').doc(userId).update({ data: {
    status: 'active', role: 'staff', permissions: [], staffNo
  }});
  await addLog('join', t, owner.name || '店长', '审核通过加入' + (t.shopName ? '「' + t.shopName + '」' : '') + '，工号 ' + staffNo);
  return { code: 0, data: { ok: true } };
}

// 店长审核拒绝：解绑店铺回到未注册状态（可重新输码申请）
async function rejectStaff(event, owner) {
  const { userId } = event;
  const target = await db.collection('users').doc(userId).get().catch(() => null);
  if (!target || !target.data) return { code: 1, msg: '用户不存在' };
  const t = target.data;
  if (t.status !== 'pending') return { code: 1, msg: '该用户不在待审核状态' };

  await db.collection('users').doc(userId).update({ data: {
    status: 'unregistered', shopId: null, shopName: '', role: 'staff', permissions: []
  }});
  await addLog('reject', t, owner.name || '店长', '申请未通过');
  return { code: 0, data: { ok: true } };
}

// ======== 员工与权限 ========

// 员工列表：v3.12 返回 { members, pending, shop }
async function list(owner) {
  const res = await db.collection('users')
    .field({ openid: false })
    .orderBy('createTime', 'asc')
    .limit(100)
    .get();

  // 兼容：owner 已建店按店过滤；未建店（老数据）显示全部非店长用户
  const byShop = u => owner.shopId ? (u.shopId === owner.shopId) : true;

  const members = res.data
    .filter(u => u.role !== 'owner' && u.status !== 'removed' && u.status !== 'pending' && byShop(u))
    .map(u => ({ ...u, permissions: u.permissions || [] }));
  const pending = res.data
    .filter(u => u.status === 'pending' && byShop(u))
    .map(u => ({ ...u, permissions: u.permissions || [] }));

  // v3.13 店长也分配工号（店内成员统一编号）；老成员没有工号的按现有最大号递增补齐（只补一次）
  let maxNo = 0;
  members.forEach(m => { const n = parseInt(m.staffNo, 10); if (n > maxNo) maxNo = n; });
  let ownerStaffNo = owner.staffNo || null;
  if (owner.shopId && !owner.staffNo) {
    maxNo += 1;
    ownerStaffNo = String(maxNo).padStart(3, '0');
    await db.collection('users').doc(owner._id).update({ data: { staffNo: ownerStaffNo } });
  } else if (owner.staffNo) {
    const n = parseInt(owner.staffNo, 10);
    if (n > maxNo) maxNo = n;
  }
  for (const m of members) {
    if (!m.staffNo) {
      maxNo += 1;
      const no = String(maxNo).padStart(3, '0');
      await db.collection('users').doc(m._id).update({ data: { staffNo: no } });
      m.staffNo = no;
    }
  }

  let shop = null;
  if (owner.shopId) {
    const s = await db.collection('shops').doc(owner.shopId).get().catch(() => null);
    if (s && s.data) shop = { shopId: s.data._id, name: s.data.name, joinCode: s.data.joinCode };
  }
  return { code: 0, data: { members, pending, shop, ownerStaffNo } };
}

// 设置角色与授权（角色调整留痕）
async function setStaff(event, owner) {
  const { userId, role, permissions = [] } = event;
  if (!userId) return { code: 1, msg: '缺少用户 ID' };
  if (!['manager', 'staff'].includes(role)) return { code: 1, msg: '角色不合法' };

  // v3.14.0 新增 announce（发布店铺公告）
  const validPerms = ['purchase', 'stockcheck', 'procurement', 'stockstat', 'announce']
    .filter(p => permissions.includes(p));

  const target = await db.collection('users').doc(userId).get();
  if (!target.data) return { code: 1, msg: '用户不存在' };
  const t = target.data;
  if (t.role === 'owner') return { code: 1, msg: '不能修改店长的权限' };
  if (t.status !== 'active') return { code: 1, msg: '该成员不在正常状态，不能修改' };

  await db.collection('users').doc(userId)
    .update({ data: { role, permissions: validPerms } });

  if (t.role !== role) {
    await addLog('role', t, owner.name || '店长', ROLE_TEXT[t.role] + ' → ' + ROLE_TEXT[role]);
  }
  return { code: 0, data: { ok: true } };
}

// v3.13.4 店长修改成员详细资料：保存为店长版本（owner* 字段），不影响员工自填版（phone/birthday/address）
// resetOwner=true 时清除店长修改版，恢复员工自填内容
async function updateProfile(event, owner) {
  const { userId } = event;
  if (!userId) return { code: 1, msg: '缺少用户 ID' };
  const target = await db.collection('users').doc(userId).get().catch(() => null);
  if (!target || !target.data) return { code: 1, msg: '用户不存在' };
  const t = target.data;
  if (t.role === 'owner') return { code: 1, msg: '店长资料请在「我的」页自行修改' };
  if (t.status !== 'active') return { code: 1, msg: '该成员不在正常状态' };

  if (event.resetOwner) {
    await db.collection('users').doc(userId).update({ data: {
      ownerPhone: '', ownerBirthday: '', ownerAddress: '', ownerNote: ''
    }});
    return { code: 0, data: { ok: true, reset: true } };
  }

  const patch = {};
  if (event.phone !== undefined) {
    const v = String(event.phone).trim();
    if (v && !/^[\d\-+ ]{5,20}$/.test(v)) return { code: 1, msg: '手机号格式不正确' };
    patch.ownerPhone = v;
  }
  if (event.birthday !== undefined) {
    const v = String(event.birthday).trim();
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return { code: 1, msg: '生日格式不正确' };
    patch.ownerBirthday = v;
  }
  if (event.address !== undefined) patch.ownerAddress = String(event.address).trim().slice(0, 100);
  if (event.note !== undefined) patch.ownerNote = String(event.note).trim().slice(0, 100);
  if (!Object.keys(patch).length) return { code: 1, msg: '无更新内容' };

  await db.collection('users').doc(userId).update({ data: patch });
  return { code: 0, data: { ok: true } };
}

// v3.13.4 获取单个成员资料（含员工自填版与店长修改版）
async function getStaff(event, owner) {
  const { userId } = event;
  if (!userId) return { code: 1, msg: '缺少用户 ID' };
  const target = await db.collection('users').doc(userId).get().catch(() => null);
  if (!target || !target.data) return { code: 1, msg: '用户不存在' };
  const t = target.data;
  return { code: 0, data: {
    _id: t._id, name: t.name || '未命名', role: t.role, staffNo: t.staffNo || '',
    avatarUrl: t.avatarUrl || '',
    // 员工自填版
    phone: t.phone || '', birthday: t.birthday || '', address: t.address || '', note: t.note || '',
    // 店长修改版
    ownerPhone: t.ownerPhone || '', ownerBirthday: t.ownerBirthday || '',
    ownerAddress: t.ownerAddress || '', ownerNote: t.ownerNote || '',
    ownerEdited: !!(t.ownerPhone || t.ownerBirthday || t.ownerAddress || t.ownerNote)
  }};
}

// 店长移除成员（历史业绩保留；被移除者可重新申请，需审核）
async function removeStaff(event, owner) {
  const { userId } = event;
  if (!userId) return { code: 1, msg: '缺少用户 ID' };
  const target = await db.collection('users').doc(userId).get();
  if (!target.data) return { code: 1, msg: '用户不存在' };
  const t = target.data;
  if (t.role === 'owner') return { code: 1, msg: '不能移除店长' };
  if (t.status !== 'active') return { code: 1, msg: '该成员不在正常状态' };

  await db.collection('users').doc(userId).update({ data: {
    status: 'removed', role: 'staff', permissions: [], removedTime: new Date()
  }});
  await addLog('remove', t, owner.name || '店长');
  return { code: 0, data: { ok: true } };
}

// 店员主动退出店铺（店长不能退出）
async function leave(user) {
  if (!user) return { code: 1, msg: '请先登录' };
  if (user.role === 'owner') return { code: 1, msg: '店长不能退出店铺' };
  if (user.status === 'removed') return { code: 1, msg: '你已退出店铺' };

  await db.collection('users').doc(user._id).update({ data: {
    status: 'removed', role: 'staff', permissions: [], removedTime: new Date()
  }});
  await addLog('leave', user, user.name || '未命名');
  return { code: 0, data: { ok: true } };
}

// ======== 留痕记录 ========

async function queryLogs(isOwnerSide) {
  const where = isOwnerSide ? { deletedByOwner: false } : { deletedByStaff: false };
  const res = await db.collection('staff_logs')
    .where(where)
    .orderBy('time', 'desc')
    .limit(50)
    .get();
  return res.data.map(l => {
    // 东八区日期（YYYY-MM-DD），供前端按日期折叠分组
    const dt = new Date(new Date(l.time).getTime() + 8 * 3600 * 1000);
    const p2 = n => (n < 10 ? '0' + n : '' + n);
    const dateStr = dt.getFullYear() + '-' + p2(dt.getMonth() + 1) + '-' + p2(dt.getDate());
    return {
    _id: l._id,
    type: l.type,
    typeText: TYPE_TEXT[l.type] || l.type,
    dateStr,
    userName: l.userName || '',
    opName: l.opName || '',
    detail: l.detail || '',
    timeStr: fmtTime(l.time)
    };
  });
}

async function ownerLogs() { return { code: 0, data: await queryLogs(true) }; }
async function myLogs(user) {
  if (!user) return { code: 1, msg: '请先登录' };
  return { code: 0, data: await queryLogs(false) };
}

// 批量删除记录（标记自己这一侧不可见）
async function delLogs(event, user) {
  if (!user) return { code: 1, msg: '请先登录' };
  const ids = Array.isArray(event.logIds) ? event.logIds : [];
  if (!ids.length) return { code: 1, msg: '未选择记录' };
  const side = user.role === 'owner' ? 'Owner' : 'Staff';
  for (const id of ids) {
    await db.collection('staff_logs').doc(id)
      .update({ data: { ['deletedBy' + side]: true } }).catch(() => {});
  }
  return { code: 0, data: { ok: true, count: ids.length } };
}

// 删除记录：只标记自己这一侧不可见（事件本身保留）
async function delLog(event, user) {
  if (!user) return { code: 1, msg: '请先登录' };
  const { logId } = event;
  if (!logId) return { code: 1, msg: '缺少记录 ID' };
  const side = user.role === 'owner' ? 'Owner' : 'Staff';
  await db.collection('staff_logs').doc(logId)
    .update({ data: { ['deletedBy' + side]: true } });
  return { code: 0, data: { ok: true } };
}
