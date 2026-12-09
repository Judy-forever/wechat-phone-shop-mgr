// ECharts 小程序组件（CommonJS 版，适配原生小程序无 npm 构建）
// 来源：echarts-for-weixin 官方组件，import 改为 require，getSystemInfoSync 改新 API 带兜底
const WxCanvas = require('./wx-canvas');
const echarts = require('./echarts.min.js');

let ctx;

function compareVersion(v1, v2) {
  v1 = v1.split('.');
  v2 = v2.split('.');
  const len = Math.max(v1.length, v2.length);
  while (v1.length < len) v1.push('0');
  while (v2.length < len) v2.push('0');
  for (let i = 0; i < len; i++) {
    const num1 = parseInt(v1[i]);
    const num2 = parseInt(v2[i]);
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }
  return 0;
}

// 优先用新 API 取 SDKVersion / pixelRatio，老基础库回退 getSystemInfoSync
function sysInfo() {
  const base = wx.getAppBaseInfo ? wx.getAppBaseInfo() : {};
  const win = wx.getWindowInfo ? wx.getWindowInfo() : {};
  const SDKVersion = base.SDKVersion || (wx.getSystemInfoSync().SDKVersion || '2.9.0');
  const pixelRatio = win.pixelRatio || (wx.getSystemInfoSync().pixelRatio || 2);
  return { SDKVersion, pixelRatio };
}

Component({
  properties: {
    canvasId: { type: String, value: 'ec-canvas' },
    ec: { type: Object },
    forceUseOldCanvas: { type: Boolean, value: false }
  },
  data: { isUseNewCanvas: false },
  ready: function () {
    echarts.registerPreprocessor(option => {
      if (option && option.series) {
        if (option.series.length > 0) {
          option.series.forEach(s => { s.progressive = 0; });
        } else if (typeof option.series === 'object') {
          option.series.progressive = 0;
        }
      }
    });
    if (!this.data.ec) return;
    if (!this.data.ec.lazyLoad) this.init();
  },
  methods: {
    init: function (callback) {
      this.initDone = false;
      const { SDKVersion } = sysInfo();
      const canUseNewCanvas = compareVersion(SDKVersion, '2.9.0') >= 0;
      const forceUseOldCanvas = this.data.forceUseOldCanvas;
      const isUseNewCanvas = canUseNewCanvas && !forceUseOldCanvas;
      this.setData({ isUseNewCanvas });
      if (isUseNewCanvas) {
        this.initByNewWay(callback);
      } else {
        if (compareVersion(SDKVersion, '1.9.91') < 0) return;
        this.initByOldWay(callback);
      }
    },
    initByOldWay(callback) {
      ctx = wx.createCanvasContext(this.data.canvasId, this);
      const canvas = new WxCanvas(ctx, this.data.canvasId, false);
      if (echarts.setPlatformAPI) {
        echarts.setPlatformAPI({ createCanvas: () => canvas });
      } else {
        echarts.setCanvasCreator(() => canvas);
      }
      const canvasDpr = 1;
      const query = wx.createSelectorQuery().in(this);
      query.select('.ec-canvas').boundingClientRect(res => {
        if (typeof callback === 'function') {
          this.chart = callback(canvas, res.width, res.height, canvasDpr);
        } else if (this.data.ec && typeof this.data.ec.onInit === 'function') {
          this.chart = this.data.ec.onInit(canvas, res.width, res.height, canvasDpr);
        }
      }).exec();
    },
    initByNewWay(callback) {
      // v3.18.36 诊断：节点查不到时打印原始查询结果，区分「无节点」与「尺寸为 0」
      const done = res => {
        const item = res && res[0];
        if (!item || !item.node) {
          this.initDone = false;
          console.warn('[ec-canvas] 节点查询失败 res=', JSON.stringify(res), 'sel=', this._sel);
          return false;
        }
        const canvasNode = item.node;
        const canvasWidth = item.width, canvasHeight = item.height;
        if (!canvasWidth || !canvasHeight) {
          console.warn('[ec-canvas] 尺寸为 0 w=', canvasWidth, 'h=', canvasHeight);
        }
        this.canvasNode = canvasNode;
        const { pixelRatio } = sysInfo();
        const ctx2d = canvasNode.getContext('2d');
        const canvas = new WxCanvas(ctx2d, this.data.canvasId, true, canvasNode);
        if (echarts.setPlatformAPI) {
          echarts.setPlatformAPI({
            createCanvas: () => canvas,
            loadImage: (src, onload, onerror) => {
              if (canvasNode.createImage) {
                const image = canvasNode.createImage();
                image.onload = onload; image.onerror = onerror; image.src = src;
                return image;
              }
            }
          });
        } else {
          echarts.setCanvasCreator(() => canvas);
        }
        this.initDone = true;
        if (typeof callback === 'function') {
          this.chart = callback(canvas, canvasWidth, canvasHeight, pixelRatio);
        } else if (this.data.ec && typeof this.data.ec.onInit === 'function') {
          this.chart = this.data.ec.onInit(canvas, canvasWidth, canvasHeight, pixelRatio);
        }
        return true;
      };
      // 先按类名查；查不到再按标签名 canvas 查（不同基础库/编译模式对自定义组件内类名匹配有差异）
      this._sel = '.ec-canvas';
      wx.createSelectorQuery().in(this).select('.ec-canvas')
        .fields({ node: true, size: true }).exec(res => {
          if (done(res)) return;
          this._sel = 'canvas';
          wx.createSelectorQuery().in(this).select('canvas')
            .fields({ node: true, size: true }).exec(res2 => { done(res2); });
        });
    },
    canvasToTempFilePath(opt) {
      if (this.data.isUseNewCanvas) {
        const query = wx.createSelectorQuery().in(this);
        query.select('.ec-canvas').fields({ node: true, size: true }).exec(res => {
          opt.canvas = res[0].node;
          wx.canvasToTempFilePath(opt);
        });
      } else {
        if (!opt.canvasId) opt.canvasId = this.data.canvasId;
        ctx.draw(true, () => wx.canvasToTempFilePath(opt, this));
      }
    },
    touchStart(e) {
      if (this.chart && e.touches.length > 0) {
        const touch = e.touches[0];
        const handler = this.chart.getZr().handler;
        handler.dispatch('mousedown', { zrX: touch.x, zrY: touch.y, preventDefault: () => {}, stopImmediatePropagation: () => {}, stopPropagation: () => {} });
        handler.dispatch('mousemove', { zrX: touch.x, zrY: touch.y, preventDefault: () => {}, stopImmediatePropagation: () => {}, stopPropagation: () => {} });
        handler.processGesture(wrapTouch(e), 'start');
      }
    },
    touchMove(e) {
      if (this.chart && e.touches.length > 0) {
        const touch = e.touches[0];
        const handler = this.chart.getZr().handler;
        handler.dispatch('mousemove', { zrX: touch.x, zrY: touch.y, preventDefault: () => {}, stopImmediatePropagation: () => {}, stopPropagation: () => {} });
        handler.processGesture(wrapTouch(e), 'change');
      }
    },
    touchEnd(e) {
      if (this.chart) {
        const touch = e.changedTouches ? e.changedTouches[0] : {};
        const handler = this.chart.getZr().handler;
        handler.dispatch('mouseup', { zrX: touch.x, zrY: touch.y, preventDefault: () => {}, stopImmediatePropagation: () => {}, stopPropagation: () => {} });
        handler.dispatch('click', { zrX: touch.x, zrY: touch.y, preventDefault: () => {}, stopImmediatePropagation: () => {}, stopPropagation: () => {} });
        handler.processGesture(wrapTouch(e), 'end');
      }
    }
  }
});

function wrapTouch(event) {
  for (let i = 0; i < event.touches.length; ++i) {
    const touch = event.touches[i];
    touch.offsetX = touch.x;
    touch.offsetY = touch.y;
  }
  return event;
}
