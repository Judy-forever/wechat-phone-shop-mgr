// 云函数调用封装 + 通用工具
const call = (name, data = {}) => {
  return wx.cloud.callFunction({ name, data }).then(res => {
    const r = res.result || {};
    if (r.code !== 0) {
      wx.showToast({ title: r.msg || '操作失败', icon: 'none' });
      throw new Error(r.msg || 'op failed');
    }
    return r.data;
  });
};

// 金额：分 -> 元（字符串，保留两位小数）
const fen2yuan = (fen) => {
  const n = Number(fen || 0);
  return (n / 100).toFixed(2);
};

// 金额：元 -> 分（整数）
const yuan2fen = (yuan) => {
  return Math.round(Number(yuan || 0) * 100);
};

// 是否店主（Boss 端敏感数据隔离）
const isOwner = () => {
  const app = getApp();
  return !!(app.globalData.user && app.globalData.user.role === 'owner');
};

// v3.19.42 日期 → YYYY-MM-DD（本地时区），用于导出文件语义命名
const ymdLocal = (d) => {
  const t = d ? new Date(d) : new Date();
  const p = n => (n < 10 ? '0' + n : '' + n);
  return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate());
};

// v3.19.42 把云下载的随机临时文件另存为「有意义的中文文件名」再打开/分享。
// 根因：wx.cloud.downloadFile 返回的 tempFilePath 是随机串，WPS/微信标题栏读到它 → 显示乱码。
// 做法：复制到 wx.env.USER_DATA_PATH/<中文名>.xlsx，openDocument 的标题即取该文件名。
const openNamedXlsx = (tempFilePath, fileName) => {
  return new Promise((resolve) => {
    const safe = String(fileName || '导出文件').replace(/[\\/:*?"<>|]/g, '_');
    const name = /\.xlsx?$/i.test(safe) ? safe : (safe + '.xlsx');
    const dest = wx.env.USER_DATA_PATH + '/' + name;
    const fsm = wx.getFileSystemManager();
    const doOpen = (path) => {
      wx.openDocument({
        filePath: path, fileType: 'xlsx', showMenu: true,
        success: () => resolve('opened'),
        fail: () => {
          wx.shareFileMessage({
            filePath: path, fileName: name,
            success: () => resolve('shared'),
            fail: () => { wx.showToast({ title: '请在微信中打开或转发', icon: 'none' }); resolve('fail'); }
          });
        }
      });
    };
    // 先删同名旧文件（copyFile 不覆盖），再复制；任何失败都退回临时路径保证至少能打开
    try { fsm.accessSync(dest); fsm.unlinkSync(dest); } catch (e) {}
    fsm.copyFile({
      srcPath: tempFilePath, destPath: dest,
      success: () => doOpen(dest),
      fail: () => doOpen(tempFilePath)
    });
  });
};

module.exports = { call, fen2yuan, yuan2fen, isOwner, ymdLocal, openNamedXlsx };
