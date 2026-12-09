// v3.14.0 工作交接群聊（全店成员共用，按店铺隔离）
// 新版能力：公告卡片（店长/值班管理/授权发公告）/ 图片 / 文件（同时进店铺资料库）/ 点成员看资料
// 轮询刷新：onShow 启动 5s 定时器，onHide/onUnload 清理（防内存泄漏）
// 聊天记录只保留 60 天（云函数定时清理），资料库文件不过期
const { call } = require('../../utils/cloud.js');
const app = getApp();

const ROLE_TEXT = { owner: '店长', manager: '值班管理', staff: '店员' };

// v3.18.0 把消息文本里的 @名字 解析为 rich-text 节点（内联蓝色高亮，微信同款）
// 纯文本气泡无法局部着色，用 rich-text 渲染；名字按长度降序匹配（避免「张三」吃掉「张三丰」）
function buildRichNodes(text, names) {
  const uniq = [...new Set(names || [])].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!uniq.length || !text) return null;
  const esc = uniq.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const reg = new RegExp('(@(?:' + esc + '))', 'g');
  const parts = String(text).split(reg);
  const nodes = [];
  parts.forEach(p => {
    if (!p) return;
    if (p.charAt(0) === '@' && uniq.indexOf(p.slice(1)) >= 0) {
      nodes.push({ name: 'span', attrs: { style: 'color:#576b9b;' }, children: [{ type: 'text', text: p }] });
    } else {
      nodes.push({ type: 'text', text: p });
    }
  });
  return nodes;
}

const EXT_ICON = {
  image: '🖼', pdf: '📕', word: '📘', excel: '📗', ppt: '📙',
  zip: '🗜', txt: '📄', other: '📎'
};
// 可打开预览的文档类型（wx.openDocument fileType）
const OPENABLE = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'];
// 图片扩展名（文件气泡里是图片的走预览而不是下载）
const IMG_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'];

Page({
  data: {
    msgs: [],
    imgMap: {},
    avMap: {},         // fromId → 头像临时链接（v3.14.8 气泡旁显示真实头像）        // fileId → 临时链接（免费版存储 ACL 限制，图片/文件统一走云函数签发的短链）
    input: '',
    sending: false,
    scrollInto: '',
    barCount: 0,       // v3.16.0 上翻历史时的新消息计数（底部浮条，微信同款位置）
    enterBar: 0,       // v3.17.5 进入时未读数（顶部胶囊，微信同款：进入有未读时显示）
    announcePop: null, // v3.18.0 群公告弹窗（新公告进入时弹出，确认阅读后消失，微信同款）
    // 成员资料弹层
    memberShow: false,
    member: null,
    memberRoleText: '',
    memberLoading: false,
    // 更多面板
    panelShow: false,
    // v3.17.0 @群员（仅店长/值班管理可用）
    canMention: false,
    mentionShow: false,     // 选人弹层
    mentionList: [],        // 群成员（排除自己）
    mentionIds: [],         // 已选中的成员 id（本次发送）
    mentionNames: [],       // 已选中的成员名（本次发送）
    inputFocus: false,      // v3.17.4 发送后抢回焦点，键盘不收起可连续发送
    kbHeight: 0             // v3.18.5 键盘高度(px)：输入栏贴键盘上沿，页面不再整体上推（微信同款）
  },

  onLoad() {
    this._imgMap = {};   // 图片临时链接缓存 { fileId: {url, at} }
    this._avMap = {};    // 头像临时链接缓存 { fromId: true }
    this._atBottom = true;      // v3.16.0 是否贴在底部（上翻看历史时为 false）
    this._seenOtherId = '';     // v3.17.0 已看过的别人最新消息 id（浮条计数锚点，不含自己）
    this._seenCount = 0;        // 已看到的消息条数（浮条计数基准）
    this._inputFocused = false; // v3.17.6 是否正在打字（打字时新消息不自动滚底，改浮条提示）
    const role = app.globalData.user && app.globalData.user.role;
    this.setData({ canMention: role === 'owner' || role === 'manager' });
    this.checkAnnounce();
  },

  onShow() {
    // v3.18.0 公告弹窗检查（每人每条公告只弹一次）+ 每次进入都再查一次（期间新公告）
    this.checkAnnounce();
    // v3.17.1 本次进入需要定位「未读起点」（第一条未读消息，微信式按顺序看）
    this._needLocate = true;
    this._unreadReady = false;
    this._firstUnreadId = '';
    this._enterUnread = 0;
    this._loaded = false;
    this.load();
    // v3.15.0 进入聊天页即标记已读（「我的」页红点清零）；v3.17.1 同时拿未读起点
    call('chat', { action: 'unread', markRead: true })
      .then(r => {
        this._firstUnreadId = (r && r.firstUnreadId) || '';
        this._enterUnread = (r && r.unread) || 0;
        this._unreadReady = true;
        // 若消息列表已加载完成而未读数据后到，这里补定位
        if (this._loaded && this._needLocate) this.locateOnEnter();
      })
      .catch(() => { this._unreadReady = true; });
    // v3.17.3 轮询提速 5s→3s（消息可见性更快；平衡云函数调用消耗）
    this.timer = setInterval(() => this.load(true), 3000);
  },

  onHide() { clearInterval(this.timer); },
  onUnload() { clearInterval(this.timer); },

  // ---------- 消息 ----------
  async load(silent) {
    try {
      const r = await call('chat', { action: 'list' });
      const CAT_ICON = { pdf: '📕', word: '📘', excel: '📗', ppt: '📙', image: '🖼', zip: '🗜', txt: '📄', other: '📎' };
      // v3.14.0 文件图标在 JS 预计算，模板只做取值（避免深层三元表达式）
      // sizeText/fileIcon 云端已算好随消息下发，前端不再二次计算
      // （v3.14.7 修复：此处曾误调用前端不存在的 fmtSize，列表加载被静默中断）
      const me = app.globalData.user && app.globalData.user._id;
      const msgs = ((r && r.msgs) || []).map(m => {
        const names = m.mentionNames || [];
        const isText = m.type === 'text' || !m.type;
        return {
          ...m,
          fileIcon: (m.type === 'file' || m.type === 'deleted') ? (CAT_ICON[m.fileCat] || '📎') : '',
          mentionMe: !!(me && (m.mentionIds || []).indexOf(me) >= 0),
          mentionNames: names,
          // v3.18.0 @名字 内联蓝色高亮（微信同款），替代原来的气泡下方标签
          richNodes: isText ? buildRichNodes(m.text || '', names) : null
        };
      });
      // v3.17.0 自己发的消息不算「新消息」，以别人最新一条消息为锚点
      const others = msgs.filter(m => !m.mine);
      const lastOtherId = others.length ? others[others.length - 1]._id : '';
      this.setData({ msgs });
      // v3.17.5 进入定位未消费期间，所有滚动统一交给 locateOnEnter 处理
      // （否则先滚底再被覆盖到未读起点，视觉上闪跳）
      if (this._needLocate) {
        this._loaded = true;
        if (this._unreadReady) this.locateOnEnter();
        this.resolveImages();
        this.resolveAvatars();
        return;
      }
      // v3.16.0 微信式新消息逻辑：贴底→自动滚到底+清零浮条；上翻历史→不打断，浮条计数
      // v3.17.6 正在打字（输入框聚焦）时不自动滚底，改为底部浮条提示，避免打断输入
      if (this._atBottom && !this._inputFocused) {
        // 只有别人新发的消息才滚到底；自己发消息在 send() 里主动贴底
        if (lastOtherId && lastOtherId !== this._seenOtherId) this.setData({ scrollInto: 'm-' + lastOtherId, barCount: 0 });
        this._seenOtherId = lastOtherId;
        this._seenCount = msgs.length;
      } else {
        // 上翻时统计「我上次已看到的别人消息之后，又新出现的别人消息」条数
        let newCount = 0;
        if (this._seenOtherId) {
          let seen = false;
          for (const m of others) {
            if (m._id === this._seenOtherId) { seen = true; continue; }
            if (seen) newCount++;
          }
          // 锚点消息被清理（60天）或列表刷新后不在时，按「未看过的全部别人消息」计
          if (!seen) newCount = others.length;
        } else {
          newCount = others.length;
        }
        if (newCount > 0) this.setData({ barCount: newCount });
        else this._seenCount = msgs.length;
      }
      this.resolveImages();
      this.resolveAvatars();
    } catch (e) {
      console.warn('消息加载失败:', e && e.message || e);  // v3.14.7 不再静默吞错
    }
  },

  // v3.17.6 进入定位（用户设计，微信同款）：有未读 → 直接落在最底部看最新消息，
  // 顶部胶囊「N 条新消息」，点胶囊跳到第一条未读从头看，点输入框随时回底部；
  // 无未读 → 滚到最新一条
  locateOnEnter() {
    this._needLocate = false;
    const msgs = this.data.msgs;
    if (this._enterUnread > 0 && this._firstUnreadId) {
      // 计数锚点设在「未读起点之前最后一条别人消息」：
      // 上翻看历史时，剩余未读 + 新消息都会持续计入底部浮条
      let idx = -1;
      for (let i = 0; i < msgs.length; i++) {
        if (msgs[i]._id === this._firstUnreadId) { idx = i; break; }
      }
      const before = msgs.slice(0, idx < 0 ? msgs.length : idx).filter(m => !m.mine);
      this._seenOtherId = before.length ? before[before.length - 1]._id : '';
      const last = msgs.length ? msgs[msgs.length - 1]._id : '';
      if (last) this.setData({ scrollInto: 'm-' + last, enterBar: this._enterUnread, barCount: 0 });
      this._atBottom = true;    // 直接在最底部看最新
    } else {
      const others = msgs.filter(m => !m.mine);
      if (others.length) this.setData({ scrollInto: 'm-' + others[others.length - 1]._id, barCount: 0 });
      this._seenOtherId = others.length ? others[others.length - 1]._id : '';
      this._atBottom = true;
    }
    this._seenCount = msgs.length;
  },

  // v3.17.6 点顶部胶囊「N 条新消息」→ 跳到第一条未读从头看（微信同款）
  jumpToUnread() {
    if (!this._firstUnreadId) { this.jumpLatest(); return; }
    this._needLocate = false;
    this._atBottom = false;
    this.setData({ scrollInto: 'm-' + this._firstUnreadId, enterBar: 0 });
  },

  // v3.14.8 批量拉取消息发送者头像临时链接（每人一次，缓存整个会话）
  // v3.18.3 自己的消息也显示自己的头像（微信同款），因此不再排除 mine
  async resolveAvatars() {
    const need = [...new Set(this.data.msgs
      .filter(m => m.fromId)
      .map(m => m.fromId))].filter(id => !this._avMap[id]);
    if (!need.length) return;
    try {
      const r = await call('chat', { action: 'avatars', userIds: need.slice(0, 50) });
      const patch = {};
      Object.keys(r || {}).forEach(id => { this._avMap[id] = true; patch[id] = r[id]; });
      if (Object.keys(patch).length) this.setData({ avMap: { ...this.data.avMap, ...patch } });
    } catch (e) { /* 失败保持占位图标，下轮轮询重试 */ }
  },

  // v3.14.1 把未解析的图片 fileID 批量换临时链接（缓存约 1 小时后过期重取）
  async resolveImages() {
    const need = this.data.msgs
      .filter(m => m.type === 'image' && m.fileId && !this._imgMap[m.fileId])
      .map(m => m.fileId);
    if (!need.length) return;
    try {
      const r = await call('chat', { action: 'fileUrl', fileIds: need.slice(0, 50) });
      const patch = {};
      (r.list || []).forEach(x => {
        if (x.tempFileURL) { this._imgMap[x.fileID] = { url: x.tempFileURL, at: Date.now() }; patch[x.fileID] = x.tempFileURL; }
      });
      if (Object.keys(patch).length) this.setData({ imgMap: { ...this.data.imgMap, ...patch } });
    } catch (e) { /* 下轮轮询重试 */ }
  },

  // v3.17.6 滚动状态跟踪：向上滚 = 离开底部；触底 = 回到底部
  onScroll(e) {
    if (e.detail.deltaY < 0) this._atBottom = false;
  },

  // v3.17.6 输入框聚焦：光标闪烁即回最底部（用户设计：点输入框定位到最新消息）
  // 上翻浏览/看未读时点输入框，也会跳回底部
  onInputFocus() {
    this._inputFocused = true;
    this.hidePanel();
    if (!this._atBottom) {
      this._needLocate = false;
      this._atBottom = true;
      const msgs = this.data.msgs;
      const last = msgs.length ? msgs[msgs.length - 1]._id : '';
      if (last) this.setData({ scrollInto: 'm-' + last, barCount: 0, enterBar: 0 });
    }
  },

  // v3.18.5 键盘高度监听：输入栏 translateY 上移到键盘上沿（adjust-position=false，
  // 页面不再被整体推上去，解决输入栏与键盘重叠错位）；键盘弹起时贴底一次，
  // 保证最新消息不被键盘挡住
  onKbHeight(e) {
    const h = (e && e.detail && e.detail.height) || 0;
    this.setData({ kbHeight: h });
    if (h > 0) {
      const msgs = this.data.msgs;
      const last = msgs.length ? msgs[msgs.length - 1]._id : '';
      if (last) this.setData({ scrollInto: 'm-' + last });
    }
  },

  // 输入框失焦（打字结束，恢复自动滚底）
  onBlur() {
    this._inputFocused = false;
    if (this.data.kbHeight) this.setData({ kbHeight: 0 });  // 兜底归位（部分机型键盘收起不触发 heightchange）
  },
  onToLower() {
    this._atBottom = true;
    this._needLocate = false;   // v3.17.1 用户已触底，取消进入定位
    this._seenCount = this.data.msgs.length;
    const others = this.data.msgs.filter(m => !m.mine);
    this._seenOtherId = others.length ? others[others.length - 1]._id : '';
    // v3.17.5 两种提示条都清零（看完即消，微信同款）
    if (this.data.barCount || this.data.enterBar) this.setData({ barCount: 0, enterBar: 0 });
  },

  // 点提示条直达最新消息（顶部/底部两种都走这里）
  jumpLatest() {
    this._needLocate = false;   // v3.17.1 用户主动直达，取消进入定位
    const last = this.data.msgs[this.data.msgs.length - 1];
    if (last) this.setData({ scrollInto: 'm-' + last._id, barCount: 0, enterBar: 0 });
    this._atBottom = true;
    this._seenCount = this.data.msgs.length;
    const others = this.data.msgs.filter(m => !m.mine);
    this._seenOtherId = others.length ? others[others.length - 1]._id : '';
  },

  // v3.18.0 微信式 @ 触发：输入 @ 字符自动弹出选人列表（仅管理者）
  onInput(e) {
    const v = e.detail.value;
    this.setData({ input: v });
    if (this.data.canMention && v.slice(-1) === '@' && !this.data.mentionShow) {
      this.openMention();
    }
  },

  async send() {
    const text = (this.data.input || '').trim();
    if (!text || this.data.sending) return;
    // v3.18.0 发送前校验：只把文本中实际还存在的 @名字 提交（用户手动删掉的不再算@）
    const ids = this.data.mentionIds.slice();
    const names = this.data.mentionNames.slice();
    const mentions = ids.filter((id, i) => text.indexOf('@' + names[i]) >= 0);
    // v3.17.4 连续发送：点发送按钮会导致 input 失焦、键盘收起。
    // 先把 focus 置 false，再在下一拍抢回 true（false→true 才会触发重新聚焦），
    // 配合输入框 confirm-hold，键盘发送键发消息时键盘本来就保持，两种方式都能连续发送
    this.setData({ input: '', sending: true, mentionIds: [], mentionNames: [], inputFocus: false });
    setTimeout(() => this.setData({ inputFocus: true }), 80);
    this._atBottom = true;        // v3.17.0 自己发消息视为贴底，发完直接看到最后一条
    this._needLocate = false;     // v3.17.1 用户已在主动使用，取消进入定位
    // v3.17.5 自己发消息 = 都看完了，两种提示条清零
    if (this.data.barCount || this.data.enterBar) this.setData({ barCount: 0, enterBar: 0 });
    try {
      await call('chat', { action: 'send', text, mentions });
      await this.load(true);
      // 自己发的消息也要贴底（load 只对「别人新消息」自动滚底）
      const msgs = this.data.msgs;
      if (msgs.length) this.setData({ scrollInto: 'm-' + msgs[msgs.length - 1]._id });
    } catch (e) { /* toast */ } finally {
      this.setData({ sending: false, inputFocus: true });
    }
  },

  // ---------- 更多面板：图片 / 文件 ----------
  togglePanel() { this.setData({ panelShow: !this.data.panelShow }); },
  hidePanel() { this.setData({ panelShow: false }); },

  // ---------- v3.18.0 @群员（微信式，仅店长/值班管理） ----------
  // 触发方式：① 输入框输入 @ 自动弹出选人 ② 点输入栏 @ 按钮 ③ 长按他人头像「@TA」
  openMention() {
    this.setData({ panelShow: false });
    call('chat', { action: 'detail' })
      .then(r => {
        const list = (r.members || []).filter(m => !m.mine).map(m => ({
          _id: m._id,
          name: m.name || '未命名',
          initial: m.initial || '员',
          avatarBg: m.avatarBg || '#dfeafc',
          avatarSrc: m.avatarSrc || '',
          staffNo: m.staffNo || ''
        }));
        this.setData({ mentionList: list, mentionShow: true });
      })
      .catch(() => {});
  },
  closeMention() { this.setData({ mentionShow: false }); },

  // 点某成员：微信式单选即插——把输入框末尾的 @ 替换为「@名字 」，关闭弹层继续打字
  tapMention(e) {
    const id = e.currentTarget.dataset.id;
    const name = e.currentTarget.dataset.name;
    let ids = this.data.mentionIds.slice();
    let names = this.data.mentionNames.slice();
    if (ids.indexOf(id) < 0) { ids.push(id); names.push(name); }
    // 末尾的触发符 @ 替换为 @名字（无触发符则直接追加）
    const cur = this.data.input;
    const input = (cur.slice(-1) === '@' ? cur.slice(0, -1) : cur) + '@' + name + ' ';
    this.setData({
      mentionShow: false,
      mentionIds: ids,
      mentionNames: names,
      input,
      inputFocus: false
    });
    setTimeout(() => this.setData({ inputFocus: true }), 100);  // 选完继续打字
  },

  // v3.18.0 长按他人头像 @TA（微信同款交互）
  atMember(e) {
    if (!this.data.canMention) return;
    const name = e.currentTarget.dataset.name;
    const uid = e.currentTarget.dataset.uid;
    if (!name) return;
    wx.showActionSheet({
      itemList: ['@' + name],
      success: () => {
        let ids = this.data.mentionIds.slice();
        let names = this.data.mentionNames.slice();
        if (ids.indexOf(uid) < 0) { ids.push(uid); names.push(name); }
        const input = (this.data.input + ' @' + name + ' ').trim();
        this.setData({ mentionIds: ids, mentionNames: names, input, inputFocus: false });
        setTimeout(() => this.setData({ inputFocus: true }), 100);
      }
    });
  },

  // 选图片发送（相册/拍照）
  pickImage() {
    this.setData({ panelShow: false });
    wx.chooseMedia({
      count: 9,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: async (r) => {
        const files = r.tempFiles || [];
        if (!files.length) return;
        wx.showLoading({ title: '上传中 0/' + files.length, mask: true });
        let ok = 0;
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          wx.showLoading({ title: '上传中 ' + (i + 1) + '/' + files.length, mask: true });
          try {
            const up = await wx.cloud.uploadFile({
              cloudPath: 'chat/' + Date.now() + '_' + i + '.jpg',
              filePath: f.tempFilePath
            });
            await call('chat', {
              action: 'sendImage',
              fileId: up.fileID,
              size: f.size || 0,
              w: f.width || 0,
              h: f.height || 0
            });
            ok++;
          } catch (e) { /* 单张失败不影响后续 */ }
        }
        wx.hideLoading();
        if (ok < files.length) wx.showToast({ title: (files.length - ok) + ' 张上传失败', icon: 'none' });
        this.load(true);
      }
    });
  },

  // 选文件（从微信聊天记录里挑）+ 同时进资料库
  pickFile() {
    this.setData({ panelShow: false });
    wx.chooseMessageFile({
      count: 3,
      type: 'all',
      success: async (r) => {
        const files = r.tempFiles || [];
        if (!files.length) return;
        wx.showLoading({ title: '上传中', mask: true });
        try {
          for (const f of files) {
            if (f.size > 10 * 1024 * 1024) {
              wx.showToast({ title: f.name + ' 超过 10MB', icon: 'none' });
              continue;
            }
            const up = await wx.cloud.uploadFile({
              cloudPath: 'chatfile/' + Date.now() + '_' + (f.name || 'file').replace(/[^\w.\u4e00-\u9fa5-]/g, '_'),
              filePath: f.path
            });
            await call('chat', {
              action: 'sendFile',
              fileId: up.fileID,
              name: f.name,
              size: f.size || 0
            });
          }
        } catch (e) { /* toast 已由 call 处理 */ }
        wx.hideLoading();
        this.load(true);
      }
    });
  },

  // ---------- 点消息里的图片看大图（走临时链接） ----------
  async previewImage(e) {
    const fileId = e.currentTarget.dataset.url;
    if (!fileId) return;
    const entries = this.data.msgs
      .filter(m => m.type === 'image' && m.fileId)
      .map(m => m.fileId);
    try {
      const r = await call('chat', { action: 'fileUrl', fileIds: entries.slice(0, 50) });
      const urlMap = {};
      (r.list || []).forEach(x => { if (x.tempFileURL) urlMap[x.fileID] = x.tempFileURL; });
      const urls = entries.map(id => urlMap[id]).filter(Boolean);
      const current = urlMap[fileId] || urls[0];
      if (!current) { wx.showToast({ title: '图片地址获取失败', icon: 'none' }); return; }
      wx.previewImage({ current, urls: urls.length ? urls : [current] });
    } catch (err) { /* toast */ }
  },

  // v3.14.5 域名校验兜底：云函数读文件内容 base64 → 本地落盘 → openDocument
  async fallbackPath(fileId) {
    const r = await call('chat', { action: 'fileData', fileId });
    const fs = wx.getFileSystemManager();
    const path = wx.env.USER_DATA_PATH + '/dl_' + Date.now();
    fs.writeFileSync(path, r.b64, 'base64');
    return path;
  },

  // ---------- 打开聊天里的文件 ----------
  async openFile(e) {
    const { url, name, ext, id } = e.currentTarget.dataset;
    if (!url) return;
    // v3.14.2 文件入口上传的图片（如 图片_2026xxxx.jpg）也是文件气泡，走图片预览分支
    if (IMG_EXT.includes(ext)) {
      const entries = this.data.msgs
        .filter(m => (m.type === 'image' && m.fileId) || (m.type === 'file' && IMG_EXT.includes(m.fileExt)))
        .map(m => m.fileId);
      if (!entries.includes(url)) entries.unshift(url);
      try {
        wx.showLoading({ title: '打开中', mask: true });
        const r = await call('chat', { action: 'fileUrl', fileIds: entries.slice(0, 50) });
        const urlMap = {};
        (r.list || []).forEach(x => { if (x.tempFileURL) urlMap[x.fileID] = x.tempFileURL; });
        const urls = entries.map(fid => urlMap[fid]).filter(Boolean);
        wx.hideLoading();
        const current = urlMap[url];
        if (!current) { wx.showToast({ title: '图片地址获取失败', icon: 'none' }); return; }
        wx.previewImage({ current, urls: urls.length ? urls : [current] });
      } catch (err) { wx.hideLoading(); }
      return;
    }
    if (!OPENABLE.includes(ext)) {
      // 非可预览类型：给「用其他应用打开」的兜底
      wx.showModal({
        title: '无法直接预览',
        content: '「' + (name || '该文件') + '」为 ' + (ext || '未知') + ' 格式，小程序内不支持在线打开。可到资料库复制文件链接，在微信中转发给自己后用其他应用打开。',
        showCancel: false
      });
      return;
    }
    wx.showLoading({ title: '打开中', mask: true });
    let filePath = '';
    try {
      // v3.14.1 主路径：临时链接下载
      const r = await call('chat', { action: 'fileUrl', fileIds: [url] });
      const temp = r.list && r.list[0] && r.list[0].tempFileURL;
      if (!temp) throw new Error('no url');
      const d = await wx.downloadFile({ url: temp });
      if (d.statusCode !== 200) throw new Error('download fail ' + d.statusCode);
      filePath = d.tempFilePath;
    } catch (err) {
      // v3.14.5 兜底：域名白名单未生效/下载失败时，小文件走云函数直读内容
      console.warn('短链下载失败，走兜底通道:', err && err.errMsg || err);
      try {
        filePath = await this.fallbackPath(url);
      } catch (err2) {
        wx.hideLoading();
        wx.showToast({ title: err2 && err2.message === '文件过大，请等下载域名生效后重试' ? '文件较大，请稍后重试' : '下载失败', icon: 'none' });
        return;
      }
    }
    wx.hideLoading();
    wx.openDocument({
      filePath,
      fileType: ext,
      showMenu: true,
      fail: () => wx.showToast({ title: '打开失败', icon: 'none' })
    });
  },

  // 去资料库
  goFiles() { wx.navigateTo({ url: '/pages/chatfiles/chatfiles' }); },

  // v3.15.0 聊天详情（右上加 ··· ）
  goDetail() { wx.navigateTo({ url: '/pages/chatdetail/chatdetail' }); },

  // ---------- v3.18.0 群公告弹窗（微信同款） ----------
  // 检查未读公告：公告带版本号，云端记录每人已读版本，落后则进入时弹出
  async checkAnnounce() {
    try {
      const a = await call('chat', { action: 'announce' });
      if (a && a.needRead && a.text) {
        this.setData({ announcePop: { text: a.text, fromName: a.fromName, timeStr: a.timeStr } });
      }
    } catch (e) { /* silent */ }
  },

  // 确认阅读：云端记录已读版本，弹窗消失
  confirmAnnounce() {
    call('chat', { action: 'readAnnounce' }).catch(() => {});
    this.setData({ announcePop: null });
  },

  // ---------- 点成员看资料 ----------
  async tapMember(e) {
    const uid = e.currentTarget.dataset.uid;
    if (!uid) return;
    this.setData({ memberShow: true, member: null, memberLoading: true });
    try {
      const m = await call('chat', { action: 'member', userId: uid });
      this.setData({
        member: m,
        memberRoleText: ROLE_TEXT[m.role] || '店员',
        memberLoading: false
      });
    } catch (err) {
      this.setData({ memberShow: false, memberLoading: false });
    }
  },

  closeMember() { this.setData({ memberShow: false, member: null }); },

  // 一键拨号
  callPhone() {
    const p = this.data.member && this.data.member.phone;
    if (!p) { wx.showToast({ title: '对方未填写手机号', icon: 'none' }); return; }
    wx.makePhoneCall({ phoneNumber: String(p), fail: () => {} });
  },

  // 复制地址
  copyAddress() {
    const a = this.data.member && this.data.member.address;
    if (!a) { wx.showToast({ title: '对方未填写地址', icon: 'none' }); return; }
    wx.setClipboardData({ data: a });
  },

  noop() {}
});
