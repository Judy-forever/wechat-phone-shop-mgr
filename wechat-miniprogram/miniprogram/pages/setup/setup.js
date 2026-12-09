const { call } = require('../../utils/cloud.js');
const app = getApp();

// v3.12.1 注册页升级：微信头像昵称填写能力（合规一键填入）+ 邀请码申请加入
// 提交后进入待审核，店长通过时分配唯一工号（改名不影响工号）
Page({
  data: {
    avatarUrl: '',
    nickname: '',
    code: '',
    submitting: false,
    done: false,
    shopName: ''
  },

  // 微信原生头像选择（open-type="chooseAvatar"，可一键用微信头像）
  onChooseAvatar(e) {
    this.setData({ avatarUrl: e.detail.avatarUrl });
  },

  // 昵称（type=nickname 键盘可快捷填入微信昵称）
  onNickname(e) {
    this.setData({ nickname: (e.detail.value || '').trim().slice(0, 20) });
  },

  onCodeInput(e) {
    this.setData({ code: (e.detail.value || '').replace(/\D/g, '').slice(0, 6) });
  },

  async onSubmit() {
    const code = this.data.code;
    if (!/^\d{6}$/.test(code)) {
      wx.showToast({ title: '请输入 6 位数字邀请码', icon: 'none' });
      return;
    }
    if (this.data.submitting) return;
    this.setData({ submitting: true });
    try {
      const r = await call('staff', { action: 'applyShop',
        code,
        name: this.data.nickname,
        avatarUrl: this.data.avatarUrl
      });
      this.setData({ done: true, shopName: (r && r.shopName) || '' });
    } catch (e) {
      wx.showToast({ title: (e && e.msg) || '提交失败，请重试', icon: 'none' });
    } finally {
      this.setData({ submitting: false });
    }
  },

  // 提交成功 → 回登录页（显示等待审核状态）
  goLogin() {
    wx.reLaunch({ url: '/pages/login/login' });
  }
});
