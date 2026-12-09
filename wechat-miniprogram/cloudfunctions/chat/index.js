// 云函数 chat：店铺工作交接群聊（v3.13.0 → v3.14.0）
// v3.14.0 升级：
//   ① 消息支持四类型 text / image / file / announce（公告不进消息流，单独列表）
//   ② 新增店铺资料库（chat_files 集合），群文件常驻不随聊天清理删除
//   ③ 聊天记录保留 60 天，定时清理（timer 触发每日 03:00）
//   ④ 新增 member 接口：群成员点头像/名字看资料（手机号/地址/生日/备注，店长版优先）
// 集合：
//   chat_msgs  { shopId, fromId, fromName, fromRole, fromStaffNo, type, text, fileId, fileName, fileSize, time }
//   chat_files { shopId, name, fileId, size, ext, cat, ownerId, ownerName, time }
//   chat_announce { shopId, text, fromId, fromName, time }   ← 每店仅一条，覆盖更新
// 保留策略：KEEP_DAYS = 60（聊天消息）；资料库文件不过期
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const KEEP_DAYS = 60;
const MAX_TEXT = 500;
const MAX_FILE_MB = 10;
const MAX_SHOP_MB = 200;

// 东八区时间：今天 HH:mm / 昨天 HH:mm / MM-DD HH:mm
function fmtTime(d) {
  if (!d) return '';
  const t = new Date(new Date(d).getTime() + 8 * 3600 * 1000);
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const p = n => (n < 10 ? '0' + n : '' + n);
  const hm = p(t.getHours()) + ':' + p(t.getMinutes());
  const d0 = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  const n0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff = Math.round((n0 - d0) / 86400000);
  if (diff === 0) return hm;
  if (diff === 1) return '昨天 ' + hm;
  return (t.getMonth() + 1) + '-' + p(t.getDate()) + ' ' + hm;
}

function extOf(name) {
  const m = String(name || '').match(/\.([a-zA-Z0-9]{1,8})$/);
  return m ? m[1].toLowerCase() : '';
}

// 文件分类（资料库图标与筛选用）
function catOf(ext) {
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'].includes(ext)) return 'image';
  if (['pdf'].includes(ext)) return 'pdf';
  if (['doc', 'docx'].includes(ext)) return 'word';
  if (['xls', 'xlsx', 'csv'].includes(ext)) return 'excel';
  if (['ppt', 'pptx'].includes(ext)) return 'ppt';
  if (['zip', 'rar', '7z'].includes(ext)) return 'zip';
  if (['txt', 'md'].includes(ext)) return 'txt';
  return 'other';
}

// 是否有发公告权限：店长 / 值班管理 / 被单独授权 announce 的店员
function canAnnounce(user) {
  if (!user) return false;
  if (user.role === 'owner' || user.role === 'manager') return true;
  return (user.permissions || []).includes('announce');
}

async function getActiveUser() {
  const { OPENID } = cloud.getWXContext();
  const u = await db.collection('users').where({ openid: OPENID }).get();
  const user = u.data[0];
  return { OPENID, user };
}

exports.main = async (event, context) => {
  // 定时触发（每日清理）
  if (event && event.Type === 'Timer') return cleanupOld();

  const { action } = event;
  const { user } = await getActiveUser();
  if (!user) return { code: 1, msg: '请先登录' };
  if (!user.shopId) return { code: 403, msg: '仅店铺在职成员可使用工作交接' };
  // 待审核/已移除成员不可用；无 status 的老数据视为 active
  const status = user.status || 'active';
  if (status !== 'active' && status !== 'owner') return { code: 403, msg: '仅店铺在职成员可使用工作交接' };

  if (action === 'send') return sendText(event, user);
  if (action === 'sendImage') return sendImage(event, user);
  if (action === 'sendFile') return sendFile(event, user);
  if (action === 'list') return list(event, user);
  if (action === 'announce') return announceList(user);
  if (action === 'readAnnounce') return readAnnounce(user); // v3.18.0 确认阅读公告
  if (action === 'setAnnounce') return setAnnounce(event, user);
  if (action === 'delAnnounce') return delAnnounce(user);
  if (action === 'fileList') return fileList(user);
  if (action === 'delFile') return delFile(event, user);
  if (action === 'member') return member(event, user);
  if (action === 'fileUrl') return fileUrl(event, user);   // v3.14.1 免费版存储ACL绕行：签发临时链接
  if (action === 'fileData') return fileData(event, user); // v3.14.5 域名校验兜底：小文件走云函数直读内容
  if (action === 'avatars') return avatars(event, user);   // v3.14.8 批量取消息发送者头像（临时链接）
  if (action === 'unread') return unread(event, user);     // v3.15.0 未读计数（markRead=true 时顺带标记已读）
  if (action === 'clearMine') return clearMine(user);      // v3.15.0 清空聊天记录（仅影响本人视角）
  if (action === 'setMute') return setMute(event, user);   // v3.15.0 消息免打扰（不显示未读红点）
  if (action === 'setRemind') return setRemind(event, user); // v3.15.1 新消息提醒方式（off/vibrate/sound + 提示音）
  if (action === 'search') return search(event, user);     // v3.15.0 查找聊天记录
  if (action === 'searchFiles') return searchFiles(event, user);  // v3.16.0 按文件/图片浏览聊天记录（v3.18.3 加 kind=image）
  if (action === 'searchMember') return searchMember(event, user); // v3.18.3 某成员的消息（微信同款：群成员→看TA的聊天记录）
  if (action === 'searchDays') return searchDays(user);    // v3.16.0 按天数分组（微信式日期筛选）
  if (action === 'searchDay') return searchDay(event, user); // v3.16.0 某一天的消息
  if (action === 'detail') return detail(user);            // v3.15.0 聊天详情（成员列表+免打扰状态）

  return { code: 1, msg: '未知操作' };
};

// ======== 发消息 ========

// 基础消息体（统一 fromStaffNo 便于前端显示 #工号）
function baseMsg(user) {
  return {
    shopId: user.shopId,
    fromId: user._id,
    fromName: user.name || '未命名',
    fromRole: user.role,
    fromStaffNo: user.staffNo || '',
    time: new Date()
  };
}

async function sendText(event, user) {
  const text = String(event.text || '').trim().slice(0, MAX_TEXT);
  if (!text) return { code: 1, msg: '内容不能为空' };
  // v3.17.0 @群员：仅店长/值班管理可用；校验被@者是本店成员，存 mentionIds/mentionNames
  let mentionIds = [];
  let mentionNames = [];
  if (Array.isArray(event.mentions) && (user.role === 'owner' || user.role === 'manager')) {
    const ids = [...new Set(event.mentions.filter(x => typeof x === 'string'))].slice(0, 10);
    if (ids.length) {
      const res = await db.collection('users')
        .where({ _id: _.in(ids), shopId: user.shopId })
        .field({ _id: true, name: true }).get();
      mentionIds = res.data.map(t => t._id);
      mentionNames = res.data.map(t => t.name || '未命名');
    }
  }
  await db.collection('chat_msgs').add({ data: {
    ...baseMsg(user), type: 'text', text, mentionIds, mentionNames
  }});
  return { code: 0, data: { ok: true } };
}

// 发图片：前端先 wx.cloud.uploadFile 到 chat/{shopId}/ 再传 fileId
async function sendImage(event, user) {
  const fileId = String(event.fileId || '');
  if (!fileId) return { code: 1, msg: '缺少图片' };
  const size = Number(event.size || 0);
  if (size > MAX_FILE_MB * 1024 * 1024) return { code: 1, msg: '图片不能超过 ' + MAX_FILE_MB + 'MB' };
  const w = Number(event.w || 0);
  const h = Number(event.h || 0);
  await db.collection('chat_msgs').add({ data: {
    ...baseMsg(user), type: 'image', fileId, text: '',
    fileSize: size, w, h
  }});
  return { code: 0, data: { ok: true } };
}

// 发文件：同时写入资料库（chat_files），聊天里只放一条引用消息
async function sendFile(event, user) {
  const fileId = String(event.fileId || '');
  const name = String(event.name || '').trim().slice(0, 120);
  const size = Number(event.size || 0);
  if (!fileId || !name) return { code: 1, msg: '缺少文件信息' };
  if (size > MAX_FILE_MB * 1024 * 1024) return { code: 1, msg: '文件不能超过 ' + MAX_FILE_MB + 'MB' };

  // 店铺总容量保护（粗算，避免撑爆云存储免费额度）
  const total = await db.collection('chat_files').where({ shopId: user.shopId }).count();
  if (total.total >= 500) return { code: 1, msg: '资料库文件已达 500 个上限，请先清理旧文件' };

  const ext = extOf(name);
  const cat = catOf(ext);
  const doc = {
    shopId: user.shopId,
    name, fileId, size, ext, cat,
    ownerId: user._id,
    ownerName: user.name || '未命名',
    time: new Date()
  };
  const r = await db.collection('chat_files').add({ data: doc });
  await db.collection('chat_msgs').add({ data: {
    ...baseMsg(user), type: 'file',
    fileId, fileName: name, fileSize: size, fileExt: ext, fileCat: cat, fileDocId: r._id,
    text: ''
  }});
  return { code: 0, data: { ok: true, fileId: r._id } };
}

// 拉取最近 50 条（before 时间戳加载更早；支持 beforeId 精确游标）
async function list(event, user) {
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000);
  // v3.15.0 清空聊天记录=个人视角标记（chatClearBefore），只影响自己看得见哪之后的消息
  let since = cutoff;
  if (user.chatClearBefore && new Date(user.chatClearBefore) > cutoff) since = new Date(user.chatClearBefore);
  // v3.14.6 修复历史消息消失：v3.14.1 加的 type!=announce 过滤会漏掉无 type 字段的老消息
  // （公告本就存在独立集合 chat_announce，此过滤纯属多余，删除）
  const q = { shopId: user.shopId, time: _.gt(since) };
  if (event.before) q.time = _.gt(cutoff).and(_.lt(new Date(event.before)));
  const res = await db.collection('chat_msgs')
    .where(q).orderBy('time', 'desc').limit(50).get();
  const msgs = res.data.reverse().map(m => ({
    _id: m._id,
    fromId: m.fromId,
    fromName: m.fromName || '未命名',
    fromStaffNo: m.fromStaffNo || '',
    fromRole: m.fromRole || 'staff',
    type: m.type || 'text',
    text: m.text || '',
    fileId: m.fileId || '',
    fileName: m.fileName || '',
    fileSize: m.fileSize || 0,
    fileExt: m.fileExt || '',
    fileCat: m.fileCat || 'other',
    fileDocId: m.fileDocId || '',
    sizeText: m.fileSize ? fmtSize(m.fileSize) : '',
    mine: m.fromId === user._id,
    mentionIds: m.mentionIds || [],
    mentionNames: m.mentionNames || [],
    timeStr: fmtTime(m.time)
  }));
  return { code: 0, data: { msgs, hasMore: res.data.length >= 50 } };
}

function fmtSize(n) {
  const b = Number(n || 0);
  if (b < 1024) return b + 'B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(0) + 'KB';
  return (b / 1024 / 1024).toFixed(1) + 'MB';
}

// ======== 公告（每店一条，覆盖更新） ========

async function announceList(user) {
  const r = await db.collection('chat_announce').where({ shopId: user.shopId }).limit(1).get();
  const a = r.data[0];
  if (!a) return { code: 0, data: { text: '', fromName: '', timeStr: '', version: 0, needRead: false, canEdit: canAnnounce(user) } };
  // v3.18.0 弹窗机制：公告带版本号，用户已读版本落后于公告版本 → 进入时弹「确认阅读」
  const version = a.version || 0;
  const readV = user.chatAnnReadVersion || 0;
  return { code: 0, data: {
    text: a.text || '',
    fromName: a.fromName || '',
    timeStr: fmtTime(a.time),
    version,
    needRead: !!version && version > readV,
    canEdit: canAnnounce(user)
  }};
}

// v3.18.0 确认阅读公告：记录已读版本号，之后进入不再弹窗
async function readAnnounce(user) {
  const r = await db.collection('chat_announce').where({ shopId: user.shopId }).limit(1).get();
  const version = (r.data[0] && r.data[0].version) || 0;
  await db.collection('users').doc(user._id)
    .update({ data: { chatAnnReadVersion: version } }).catch(() => {});
  return { code: 0, data: { ok: true, version } };
}

async function setAnnounce(event, user) {
  if (!canAnnounce(user)) return { code: 403, msg: '仅店长/值班管理可发布公告' };
  const text = String(event.text || '').trim().slice(0, 300);
  if (!text) return { code: 1, msg: '公告内容不能为空' };
  const version = Date.now();
  const r = await db.collection('chat_announce').where({ shopId: user.shopId }).limit(1).get();
  const data = { text, fromId: user._id, fromName: user.name || '未命名', time: new Date(), version };
  if (r.data[0]) {
    await db.collection('chat_announce').doc(r.data[0]._id).update({ data });
  } else {
    await db.collection('chat_announce').add({ data: { shopId: user.shopId, ...data } });
  }
  // v3.18.0 消息流灰条（微信同款：谁发布了群公告），所有人可见
  await db.collection('chat_msgs').add({ data: {
    ...baseMsg(user), type: 'notice', text: '发布了群公告：' + text.slice(0, 40)
  }}).catch(() => {});
  return { code: 0, data: { ok: true, version } };
}

async function delAnnounce(user) {
  if (!canAnnounce(user)) return { code: 403, msg: '仅店长/值班管理可删除公告' };
  const r = await db.collection('chat_announce').where({ shopId: user.shopId }).limit(1).get();
  if (r.data[0]) await db.collection('chat_announce').doc(r.data[0]._id).remove();
  return { code: 0, data: { ok: true } };
}

// ======== 资料库（群文件） ========

async function fileList(user) {
  const res = await db.collection('chat_files')
    .where({ shopId: user.shopId }).orderBy('time', 'desc').limit(100).get();
  const files = res.data.map(f => ({
    _id: f._id,
    name: f.name,
    fileId: f.fileId,
    size: f.size || 0,
    sizeText: fmtSize(f.size),
    ext: f.ext || '',
    cat: f.cat || catOf(f.ext),
    ownerName: f.ownerName || '',
    mine: f.ownerId === user._id,
    canDel: user.role === 'owner' || f.ownerId === user._id,
    timeStr: fmtTime(f.time)
  }));
  return { code: 0, data: files };
}

async function delFile(event, user) {
  const id = String(event.id || '');
  if (!id) return { code: 1, msg: '缺少文件 ID' };
  const r = await db.collection('chat_files').doc(id).get().catch(() => null);
  if (!r || !r.data) return { code: 1, msg: '文件不存在' };
  const f = r.data;
  if (f.shopId !== user.shopId) return { code: 403, msg: '无权删除其他店铺文件' };
  if (user.role !== 'owner' && f.ownerId !== user._id) return { code: 403, msg: '仅上传者或店长可删除' };
  try { await cloud.deleteFile({ fileList: [f.fileId] }); } catch (e) { /* 云存储文件已被清也继续删记录 */ }
  await db.collection('chat_files').doc(id).remove();
  // v3.14.3→v3.14.4 撤回效果：保留原文件气泡灰显 + 小标签，需要 ext/cat/size 渲染图标和大小
  await db.collection('chat_msgs')
    .where({ shopId: user.shopId, fileDocId: id })
    .update({ data: {
      type: 'deleted',
      fileName: f.name || '',
      fileExt: f.ext || '',
      fileCat: f.cat || 'other',
      fileSize: f.size || 0
    } });
  return { code: 0, data: { ok: true } };
}

// ======== 成员资料（群内点击头像/名字） ========
// 仅返回同店在职成员的「联系用」字段；店长修改版优先，未填则回退员工自填版
async function member(event, user) {
  const id = String(event.userId || '');
  if (!id) return { code: 1, msg: '缺少成员 ID' };
  const r = await db.collection('users').doc(id).get().catch(() => null);
  if (!r || !r.data) return { code: 1, msg: '成员不存在' };
  const t = r.data;
  if (t.shopId !== user.shopId) return { code: 403, msg: '仅可查看本店成员资料' };
  const pick = (o, s) => (o || s || '');
  // v3.14.1 头像由服务端签发临时链接（员工端读别人上传的头像会被存储 ACL 拦截）
  let avatarSrc = '';
  if (t.avatarUrl) {
    try {
      const ar = await cloud.getTempFileURL({ fileList: [t.avatarUrl] });
      if (ar.fileList && ar.fileList[0] && ar.fileList[0].tempFileURL) avatarSrc = ar.fileList[0].tempFileURL;
    } catch (e) { /* 头像解析失败不阻塞资料卡 */ }
  }
  return { code: 0, data: {
    _id: t._id,
    name: t.name || '未命名',
    staffNo: t.staffNo || '',
    avatarUrl: t.avatarUrl || '',
    avatarSrc,
    role: t.role,
    phone: pick(t.ownerPhone, t.phone),
    address: pick(t.ownerAddress, t.address),
    birthday: pick(t.ownerBirthday, t.birthday),
    note: pick(t.ownerNote, t.note),
    edited: !!(t.ownerPhone || t.ownerAddress || t.ownerBirthday || t.ownerNote)
  }};
}

// ======== 临时下载链接（v3.14.1） ========
// 免费版云存储 ACL=「仅创建者可读写」且不可改，前端直读别人上传的文件会失败；
// 云函数以服务端身份调用 getTempFileURL 不受 ACL 限制，签发约 2 小时有效的短链
async function fileUrl(event, user) {
  const ids = (event.fileIds || [])
    .filter(x => typeof x === 'string' && x.indexOf('cloud://') === 0)
    .slice(0, 50);
  if (!ids.length) return { code: 1, msg: '缺少文件 ID' };
  const r = await cloud.getTempFileURL({ fileList: ids });
  const list = (r.fileList || []).map(f => ({
    fileID: f.fileID,
    tempFileURL: f.tempFileURL || '',
    status: f.status || 0
  }));
  return { code: 0, data: { list } };
}

// ======== 聊天设置与未读（v3.15.0） ========
// 读位置：chatLastRead（上次进入聊天页）；清空标记：chatClearBefore；免打扰：chatMute
const UNREAD_SINCE_FALLBACK = () => new Date(Date.now() - KEEP_DAYS * 86400000);

// 未读计数（别人发的、在我上次已读之后的消息）；markRead=true 时顺带把已读时间推到现在
async function unread(event, user) {
  const settings = { remind: user.chatRemind || 'vibrate', sound: user.chatSound || 'a' };
  const since = user.chatLastRead || user.chatClearBefore || UNREAD_SINCE_FALLBACK();
  // v3.17.1 未读起点：最早一条「别人发的、在我上次已读之后」的消息 id
  // （聊天页进入时定位到这里，微信式从第一条未读开始按顺序看，而不是直接跳最后一条）
  let firstUnreadId = '';
  await db.collection('chat_msgs')
    .where({ shopId: user.shopId, fromId: _.neq(user._id), time: _.gt(since) })
    .orderBy('time', 'asc').limit(1).field({ _id: true }).get()
    .then(r => { if (r.data[0]) firstUnreadId = r.data[0]._id; })
    .catch(() => {});
  if (event.markRead) {
    await db.collection('users').doc(user._id)
      .update({ data: { chatLastRead: new Date() } }).catch(() => {});
  }
  const last = await db.collection('chat_msgs').where({ shopId: user.shopId })
    .orderBy('time', 'desc').limit(1).field({ _id: true }).get();
  const lastId = last.data[0] ? last.data[0]._id : '';
  if (user.chatMute) {
    return { code: 0, data: { unread: 0, mentionUnread: 0, firstUnreadId: '', lastId, ...settings } };
  }
  const c = await db.collection('chat_msgs')
    .where({ shopId: user.shopId, fromId: _.neq(user._id), time: _.gt(since) })
    .count();
  // v3.17.0 被@的未读数（mentionIds 含本人、在我已读之后）
  const mc = await db.collection('chat_msgs')
    .where({ shopId: user.shopId, mentionIds: user._id, time: _.gt(since) })
    .count();
  return { code: 0, data: {
    unread: Math.min(c.total || 0, 99),
    mentionUnread: Math.min(mc.total || 0, 9),
    firstUnreadId,
    lastId,
    ...settings
  } };
}

// 清空聊天记录：只记个人标记，其他成员视角不受影响（与微信清空语义一致）
async function clearMine(user) {
  const now = new Date();
  await db.collection('users').doc(user._id)
    .update({ data: { chatClearBefore: now, chatLastRead: now } });
  return { code: 0, data: { ok: true } };
}

// 消息免打扰开关
async function setMute(event, user) {
  const mute = !!event.mute;
  await db.collection('users').doc(user._id).update({ data: { chatMute: mute } });
  return { code: 0, data: { mute } };
}

// 新消息提醒设置：off 关闭 / vibrate 震动 / sound 声音（提示音 a/b/c）
async function setRemind(event, user) {
  const remind = ['off', 'vibrate', 'sound'].includes(event.remind) ? event.remind : 'off';
  const sound = ['a', 'b', 'c'].includes(event.sound) ? event.sound : 'a';
  await db.collection('users').doc(user._id)
    .update({ data: { chatRemind: remind, chatSound: sound } });
  return { code: 0, data: { remind, sound } };
}

// 查找聊天记录（文本与文件名，最多 30 条）
async function search(event, user) {
  const kw = String(event.kw || '').trim().slice(0, 30);
  if (!kw) return { code: 1, msg: '请输入关键词' };
  const esc = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reg = db.RegExp({ regexp: esc, options: 'i' });
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000);
  let since = cutoff;
  if (user.chatClearBefore && new Date(user.chatClearBefore) > cutoff) since = new Date(user.chatClearBefore);
  // _.or 需要放在条件顶层（对象字面量里不能混写），两分支各带完整过滤
  const res = await db.collection('chat_msgs')
    .where(_.or([
      { shopId: user.shopId, time: _.gt(since), text: reg },
      { shopId: user.shopId, time: _.gt(since), fileName: reg }
    ]))
    .orderBy('time', 'desc').limit(30).get();
  const msgs = res.data.map(m => ({
    _id: m._id,
    fromName: m.fromName || '未命名',
    fromStaffNo: m.fromStaffNo || '',
    type: m.type || 'text',
    text: m.type === 'text' ? (m.text || '') : (m.fileName || ''),
    mine: m.fromId === user._id,
    timeStr: fmtTime(m.time)
  }));
  return { code: 0, data: msgs };
}

// ======== 微信式查找（v3.16.0）：文件 / 日期 ========
function sinceOf(user) {
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000);
  if (user.chatClearBefore && new Date(user.chatClearBefore) > cutoff) return new Date(user.chatClearBefore);
  return cutoff;
}

// 按类型浏览：kind='file' 文件消息（默认）；kind='image' 图片消息（v3.18.3 图片与视频）
async function searchFiles(event, user) {
  const kind = event && event.kind === 'image' ? 'image' : 'file';
  const res = await db.collection('chat_msgs')
    .where({ shopId: user.shopId, type: kind, time: _.gt(sinceOf(user)) })
    .orderBy('time', 'desc').limit(50).get();
  const msgs = res.data.map(m => ({
    _id: m._id,
    fileName: m.fileName || (kind === 'image' ? '图片消息' : ''),
    fileSize: m.fileSize || 0,
    sizeText: m.fileSize ? fmtSize(m.fileSize) : '',
    fileCat: m.fileCat || (kind === 'image' ? 'image' : 'other'),
    fileExt: m.fileExt || '',
    fileId: m.fileId || '',
    fileDocId: m.fileDocId || '',
    fromName: m.fromName || '未命名',
    fromStaffNo: m.fromStaffNo || '',
    mine: m.fromId === user._id,
    timeStr: fmtTime(m.time)
  }));
  return { code: 0, data: msgs };
}

// v3.18.3 某成员发出的消息（微信同款：查找页点群成员看 TA 的聊天记录）
async function searchMember(event, user) {
  const uid = String((event && event.userId) || '');
  if (!uid) return { code: 1, msg: '缺少成员 ID' };
  const res = await db.collection('chat_msgs')
    .where({ shopId: user.shopId, fromId: uid, time: _.gt(sinceOf(user)) })
    .orderBy('time', 'desc').limit(50).get();
  const msgs = res.data.map(m => ({
    _id: m._id,
    fromName: m.fromName || '未命名',
    fromStaffNo: m.fromStaffNo || '',
    type: m.type || 'text',
    text: m.type === 'text' ? (m.text || '') : (m.type === 'file' ? '[文件] ' + (m.fileName || '') : m.type === 'image' ? '[图片]' : m.type === 'notice' ? '[群公告] ' + (m.text || '') : ''),
    mine: m.fromId === user._id,
    timeStr: fmtTime(m.time)
  }));
  return { code: 0, data: msgs };
}

// 按天分组（东八区），返回 [{date,label,count}]
async function searchDays(user) {
  const res = await db.collection('chat_msgs')
    .where({ shopId: user.shopId, time: _.gt(sinceOf(user)) })
    .field({ time: true }).orderBy('time', 'desc').limit(1000).get();
  const days = {};
  res.data.forEach(m => {
    if (!m.time) return;
    const t = new Date(new Date(m.time).getTime() + 8 * 3600 * 1000);
    const key = t.getFullYear() + '-' + ('0' + (t.getMonth() + 1)).slice(-2) + '-' + ('0' + t.getDate()).slice(-2);
    days[key] = (days[key] || 0) + 1;
  });
  const out = Object.keys(days).sort().reverse().map(k => ({
    date: k,
    label: Number(k.slice(5, 7)) + '月' + Number(k.slice(8, 10)) + '日',
    count: days[k]
  }));
  return { code: 0, data: out };
}

// 某一天的全部消息
async function searchDay(event, user) {
  const date = String(event.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { code: 1, msg: '日期格式错误' };
  const start = new Date(date + 'T00:00:00+08:00');
  const end = new Date(start.getTime() + 86400000);
  const res = await db.collection('chat_msgs')
    .where({ shopId: user.shopId, time: _.gte(start).and(_.lt(end)) })
    .orderBy('time', 'asc').limit(200).get();
  const msgs = res.data.map(m => ({
    _id: m._id,
    fromName: m.fromName || '未命名',
    fromStaffNo: m.fromStaffNo || '',
    type: m.type || 'text',
    text: m.type === 'text' ? (m.text || '') : (m.fileName || ''),
    mine: m.fromId === user._id,
    timeStr: fmtTime(m.time)
  }));
  return { code: 0, data: msgs };
}

// 聊天详情：本店在职成员（含头像临时链接）+ 我的免打扰状态 + 群公告（v3.18.0 公告在此展示/编辑）
async function detail(user) {
  const res = await db.collection('users')
    .where({ shopId: user.shopId })
    .field({ _id: true, name: true, avatarUrl: true, staffNo: true, role: true, status: true })
    .limit(100).get();
  const members = res.data.filter(t => !t.status || t.status === 'active');
  const urls = members.filter(t => t.avatarUrl).map(t => t.avatarUrl);
  const urlMap = {};
  if (urls.length) {
    const r = await cloud.getTempFileURL({ fileList: urls.slice(0, 50) }).catch(() => null);
    if (r && r.fileList) r.fileList.forEach(f => { if (f.tempFileURL) urlMap[f.fileID] = f.tempFileURL; });
  }
  // v3.15.1 无头像者用「名字首字 + 彩色底」占位（替代 👤，观感统一）
  const PASTEL = ['#dfeafc', '#e8f6df', '#fdf0dc', '#fbe4e4', '#ece4fa', '#ddf3f3'];
  const list = members.map((t, i) => ({
    _id: t._id,
    name: t.name || '未命名',
    initial: (t.name || '员').slice(0, 1),
    avatarBg: PASTEL[i % PASTEL.length],
    staffNo: t.staffNo || '',
    role: t.role,
    avatarSrc: t.avatarUrl ? (urlMap[t.avatarUrl] || '') : '',
    mine: t._id === user._id
  }));
  // v3.18.0 群公告随详情下发（微信同款：公告在聊天信息页展示）
  let announce = null;
  const ar = await db.collection('chat_announce').where({ shopId: user.shopId }).limit(1).get();
  if (ar.data[0]) {
    announce = {
      text: ar.data[0].text || '',
      fromName: ar.data[0].fromName || '',
      timeStr: fmtTime(ar.data[0].time),
      version: ar.data[0].version || 0,
      canEdit: canAnnounce(user)
    };
  } else {
    announce = { text: '', fromName: '', timeStr: '', version: 0, canEdit: canAnnounce(user) };
  }
  return { code: 0, data: { members: list, mute: !!user.chatMute,
    remind: user.chatRemind || 'vibrate', sound: user.chatSound || 'a', announce } };
}

// ======== 批量头像（v3.14.8） ========
// 聊天气泡旁显示发送者真实头像；头像属别人上传的云存储文件，服务端批量换临时链接
async function avatars(event, user) {
  const ids = (event.userIds || []).filter(x => typeof x === 'string').slice(0, 50);
  if (!ids.length) return { code: 0, data: {} };
  const res = await db.collection('users')
    .where({ _id: _.in(ids), shopId: user.shopId })
    .field({ _id: true, avatarUrl: true }).get();
  const urls = res.data.filter(t => t.avatarUrl).map(t => t.avatarUrl);
  const urlMap = {};
  if (urls.length) {
    const r = await cloud.getTempFileURL({ fileList: urls }).catch(() => null);
    if (r && r.fileList) r.fileList.forEach(f => { if (f.tempFileURL) urlMap[f.fileID] = f.tempFileURL; });
  }
  const out = {};
  res.data.forEach(t => { if (t.avatarUrl && urlMap[t.avatarUrl]) out[t._id] = urlMap[t.avatarUrl]; });
  return { code: 0, data: out };
}

// ======== 文件内容直读（v3.14.5 域名校验兜底） ========
// downloadFile 域名白名单未生效时（开发者工具缓存/分发延迟），改由云函数读出文件内容
// base64 传回前端落盘打开。云函数返回体上限约 1MB，故只兜底小文件（≤900KB）
async function fileData(event, user) {
  const fileId = String(event.fileId || '');
  if (fileId.indexOf('cloud://') !== 0) return { code: 1, msg: '参数错误' };
  const r = await cloud.downloadFile({ fileID: fileId }).catch(() => null);
  if (!r || !r.fileContent) return { code: 1, msg: '文件读取失败' };
  if (r.fileContent.length > 900 * 1024) return { code: 1, msg: '文件过大，请等下载域名生效后重试' };
  return { code: 0, data: { b64: r.fileContent.toString('base64'), size: r.fileContent.length } };
}

// ======== 60 天滚动清理（每日 03:00 定时触发） ========
async function cleanupOld() {
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000);
  let removedMsg = 0;
  let removedFile = 0;
  // 云函数超时 60s：每轮先取一批（含云存储文件路径），删完云存储再删记录
  // 注意：服务端 where().remove() 一次最多删 1000 条，循环到没有过期数据为止
  for (let round = 0; round < 10; round++) {
    const res = await db.collection('chat_msgs')
      .where({ time: _.lt(cutoff) }).limit(100).get();
    if (!res.data.length) break;
    // 被清理消息里的云存储文件（图片/文件）一并删除，避免孤儿文件吃额度
    const fileIds = res.data.filter(m => m.fileId && !m.fileDocId).map(m => m.fileId);
    if (fileIds.length) {
      try { await cloud.deleteFile({ fileList: fileIds }); removedFile += fileIds.length; } catch (e) { /* 忽略 */ }
    }
    const r = await db.collection('chat_msgs').where({ time: _.lt(cutoff) }).remove();
    removedMsg += (r.stats && r.stats.removed) || 0;
  }
  return { code: 0, data: { removedMsg, removedFile } };
}
