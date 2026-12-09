// v3.15.1 新消息提醒：震动 / 声音（App 打开期间有效，全局轮询在 app.js）
// 提示音为内置 WAV（assets/sounds/，单个 4~10KB）
const SOUND_PATH = {
  a: '/assets/sounds/remind_a.wav',
  b: '/assets/sounds/remind_b.wav',
  c: '/assets/sounds/remind_c.wav'
};
let audioCtx = null;
let playing = '';

function playSound(sound) {
  const src = SOUND_PATH[sound] || SOUND_PATH.a;
  if (audioCtx && playing === src) {
    audioCtx.stop();          // 同一音频重播
    audioCtx.play();
    return;
  }
  if (audioCtx) { audioCtx.destroy(); }
  audioCtx = wx.createInnerAudioContext();
  audioCtx.src = src;
  audioCtx.volume = 0.8;
  playing = src;
  audioCtx.play();
}

// remind: off / vibrate / sound
function notify(remind, sound) {
  if (remind === 'vibrate') {
    wx.vibrateShort({ type: 'medium', fail: () => {} });
  } else if (remind === 'sound') {
    playSound(sound);
  }
}

module.exports = { notify, playSound };
