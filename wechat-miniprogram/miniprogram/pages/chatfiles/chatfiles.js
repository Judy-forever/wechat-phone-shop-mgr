// v3.14.0 店铺资料库（群文件）：全店共享的常驻文件区，不随聊天 60 天清理删除
// 上传来源：微信聊天文件（chooseMessageFile）/ 相册图片
// 打开方式：pdf/word/excel/ppt 走 wx.openDocument（需先 downloadFile）；图片走 previewImage
const { call } = require('../../utils/cloud.js');

const CAN_OPEN = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'];
const IMG_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'];
const TABS = [
  { key: 'all', label: '全部' },
  { key: 'doc', label: '文档' },
  { key: 'image', label: '图片' },
  { key: 'other', label: '其他' }
];

Page({
  data: {
    files: [],
    view: [],
    tab: 'all',
    tabs: TABS,
    loading: true,
    uploading: false,
    panelShow: false
  },

  onShow() { this.load(); },

  async load() {
    try {
      const list = await call('chat', { action: 'fileList' });
      const files = (Array.isArray(list) ? list : []).map(f => ({
        ...f,
        icon: this.iconOf(f.cat),
        iconBg: this.bgOf(f.cat)
      }));
      this.setData({ files, loading: false });
      this.filter();
    } catch (e) {
      this.setData({ loading: false });
    }
  },

  iconOf(cat) {
    return { image: '🖼', pdf: '📕', word: '📘', excel: '📗', ppt: '📙', zip: '🗜', txt: '📄' }[cat] || '📎';
  },
  bgOf(cat) {
    return {
      image: '#eef6ff', pdf: '#fff0f0', word: '#eef2ff',
      excel: '#eefbf1', ppt: '#fff6ee', zip: '#f5f0ff', txt: '#f6f6f6'
    }[cat] || '#f6f6f6';
  },

  // tab 过滤（JS 里算好 view，模板只做遍历）
  filter() {
    const t = this.data.tab;
    const files = this.data.files || [];
    let view = files;
    if (t === 'doc') view = files.filter(f => ['pdf', 'word', 'excel', 'ppt', 'txt'].includes(f.cat));
    else if (t === 'image') view = files.filter(f => f.cat === 'image');
    else if (t === 'other') view = files.filter(f => !['pdf', 'word', 'excel', 'ppt', 'txt', 'image'].includes(f.cat));
    this.setData({ view });
  },

  onTab(e) {
    this.setData({ tab: e.currentTarget.dataset.key });
    this.filter();
  },

  togglePanel() { this.setData({ panelShow: !this.data.panelShow }); },
  hidePanel() { this.setData({ panelShow: false }); },
  noop() {},

  // 从微信聊天里选文件上传
  pickFile() {
    this.setData({ panelShow: false });
    wx.chooseMessageFile({
      count: 5,
      type: 'all',
      success: async (r) => {
        const files = r.tempFiles || [];
        if (!files.length) return;
        this.setData({ uploading: true });
        let ok = 0;
        let skip = 0;
        for (const f of files) {
          if (f.size > 10 * 1024 * 1024) { skip++; continue; }
          wx.showLoading({ title: '上传中', mask: true });
          try {
            const up = await wx.cloud.uploadFile({
              cloudPath: 'chatfile/' + Date.now() + '_' + (f.name || 'file').replace(/[^\w.\u4e00-\u9fa5-]/g, '_'),
              filePath: f.path
            });
            await call('chat', { action: 'sendFile', fileId: up.fileID, name: f.name, size: f.size || 0 });
            ok++;
          } catch (e) { skip++; }
        }
        wx.hideLoading();
        this.setData({ uploading: false });
        wx.showToast({
          title: '成功 ' + ok + (skip ? '，失败/超大 ' + skip : '') + ' 个',
          icon: 'none'
        });
        this.load();
      }
    });
  },

  // 相册/拍照上传（图片也进资料库）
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
        this.setData({ uploading: true });
        let ok = 0;
        for (let i = 0; i < files.length; i++) {
          wx.showLoading({ title: '上传中 ' + (i + 1) + '/' + files.length, mask: true });
          try {
            const up = await wx.cloud.uploadFile({
              cloudPath: 'chatfile/' + Date.now() + '_img' + i + '.jpg',
              filePath: files[i].tempFilePath
            });
            await call('chat', {
              action: 'sendFile',
              fileId: up.fileID,
              name: '图片_' + this.stamp() + '_' + (i + 1) + '.jpg',
              size: files[i].size || 0
            });
            ok++;
          } catch (e) { /* 单张失败跳过 */ }
        }
        wx.hideLoading();
        this.setData({ uploading: false });
        wx.showToast({ title: '已上传 ' + ok + ' 张', icon: 'none' });
        this.load();
      }
    });
  },

  stamp() {
    const d = new Date();
    const p = n => (n < 10 ? '0' + n : '' + n);
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes());
  },

  // v3.14.1 批量换临时链接（免费版存储 ACL 限制，统一走云函数签发短链）
  async tempUrls(fileIds) {
    const r = await call('chat', { action: 'fileUrl', fileIds: fileIds.slice(0, 50) });
    const map = {};
    (r.list || []).forEach(x => { if (x.tempFileURL) map[x.fileID] = x.tempFileURL; });
    return map;
  },

  // v3.14.5 域名校验兜底：云函数读文件内容 base64 → 本地落盘 → openDocument
  async fallbackPath(fileId) {
    const r = await call('chat', { action: 'fileData', fileId });
    const fs = wx.getFileSystemManager();
    const path = wx.env.USER_DATA_PATH + '/dl_' + Date.now();
    fs.writeFileSync(path, r.b64, 'base64');
    return path;
  },

  // 打开文件
  async openTap(e) {
    const f = e.currentTarget.dataset.f;
    if (!f || !f.fileId) return;
    wx.showLoading({ title: '打开中', mask: true });
    let filePath = '';
    let isImage = false;
    let previewUrls = [];
    try {
      const urlMap = await this.tempUrls([f.fileId]);
      const url = urlMap[f.fileId];
      if (!url) throw new Error('no url');
      if (f.cat === 'image' || IMG_EXT.includes(f.ext)) {
        // 图片：把当前 tab 的图片一起换好链接，可左右滑
        const imgs = this.data.view.filter(x => x.cat === 'image').map(x => x.fileId);
        const map2 = await this.tempUrls(imgs);
        previewUrls = imgs.map(id => map2[id]).filter(Boolean);
        isImage = true;
        wx.hideLoading();
        wx.previewImage({ current: url, urls: previewUrls.length ? previewUrls : [url] });
        return;
      }
      if (!CAN_OPEN.includes(f.ext)) {
        wx.hideLoading();
        wx.showModal({
          title: '不支持在线预览',
          content: '「' + f.name + '」为 ' + (f.ext || '未知') + ' 格式，小程序内无法直接打开。建议在电脑端登录微信文件传输助手处理。',
          showCancel: false
        });
        return;
      }
      const d = await wx.downloadFile({ url });
      if (d.statusCode !== 200) throw new Error('download fail ' + d.statusCode);
      filePath = d.tempFilePath;
    } catch (err) {
      // v3.14.5 兜底：域名白名单未生效/下载失败时，小文件走云函数直读内容
      console.warn('短链下载失败，走兜底通道:', err && err.errMsg || err);
      try {
        filePath = await this.fallbackPath(f.fileId);
      } catch (err2) {
        wx.hideLoading();
        wx.showToast({ title: err2 && err2.message === '文件过大，请等下载域名生效后重试' ? '文件较大，请稍后重试' : '下载失败', icon: 'none' });
        return;
      }
    }
    wx.hideLoading();
    if (isImage) {
      wx.previewImage({ current: previewUrls[0], urls: previewUrls.length ? previewUrls : [previewUrls[0]] });
      return;
    }
    wx.openDocument({
      filePath,
      fileType: f.ext,
      showMenu: true,
      fail: () => wx.showToast({ title: '打开失败', icon: 'none' })
    });
  },

  // 长按：复制文件名 / 删除
  longTap(e) {
    const f = e.currentTarget.dataset.f;
    if (!f) return;
    const items = ['复制文件名'];
    if (f.canDel) items.push('删除文件');
    wx.showActionSheet({
      itemList: items,
      success: (r) => {
        if (r.tapIndex === 0) {
          wx.setClipboardData({ data: f.name });
        } else if (r.tapIndex === 1) {
          this.confirmDel(f);
        }
      }
    });
  },

  confirmDel(f) {
    wx.showModal({
      title: '删除文件',
      content: '确定从资料库删除「' + f.name + '」吗？删除后聊天里该文件的记录也将无法打开。',
      confirmText: '删除',
      confirmColor: '#e64340',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await call('chat', { action: 'delFile', id: f._id });
          wx.showToast({ title: '已删除', icon: 'success' });
          this.load();
        } catch (e) { /* toast */ }
      }
    });
  }
});
