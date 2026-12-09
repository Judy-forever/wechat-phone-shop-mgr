// v3.17.0 新消息提醒设置页（独立页，替代 ActionSheet）：提醒方式 + 提示音选择 + 试听
const { call } = require('../../utils/cloud.js');
const { playSound } = require('../../utils/remind.js');

Page({
  data: {
    remind: 'vibrate',   // off / vibrate / sound
    sound: 'a',          // a / b / c
    remindOptions: [
      { key: 'off', label: '关闭', desc: '不提醒' },
      { key: 'vibrate', label: '震动', desc: '收到新消息时手机震动一下' },
      { key: 'sound', label: '声音', desc: '收到新消息时播放提示音' }
    ],
    soundOptions: [
      { key: 'a', label: '提示音A（短叮）' },
      { key: 'b', label: '提示音B（双音）' },
      { key: 'c', label: '提示音C（清脆）' }
    ]
  },

  onShow() {
    call('chat', { action: 'detail' })
      .then(r => this.setData({ remind: r.remind || 'vibrate', sound: r.sound || 'a' }))
      .catch(() => {});
  },

  // 选提醒方式（声音→关闭时提示音保留，关闭→声音时回到上次提示音）
  pickRemind(e) {
    const remind = e.currentTarget.dataset.key;
    call('chat', { action: 'setRemind', remind, sound: this.data.sound })
      .then(() => this.setData({ remind }))
      .catch(() => {});
  },

  // 选提示音（自动把提醒方式设为声音）
  pickSound(e) {
    const sound = e.currentTarget.dataset.key;
    call('chat', { action: 'setRemind', remind: 'sound', sound })
      .then(() => this.setData({ sound, remind: 'sound' }))
      .catch(() => {});
  },

  // 试听（可试听指定提示音，也可试听当前选中音）
  preview(e) {
    const key = e.currentTarget.dataset.key;
    playSound(key || this.data.sound);
  }
});
