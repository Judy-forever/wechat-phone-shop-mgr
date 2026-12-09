const { call, fen2yuan } = require('../../utils/cloud.js');
// v3.18.31 ECharts 专业版：原生小程序 CommonJS 引入（无需 npm 构建）
const echarts = require('../../components/ec-canvas/echarts.min.js');

// v3.18.19 经营分析页：近30天销售汇总 + 高毛利/高毛利率/高消耗排行
Page({
  data: {
    loading: true,
    denied: false,   // 无权限（店员）
    // 汇总
    revenueYuan: '0.00',
    profitYuan: '0.00',
    margin: 0,
    orders: 0,
    avgOrderYuan: '0.00',
    qty: 0,
    stockQty: 0,
    sellRate: 0,
    stale: 0,
    turnover: 0,
    // v3.18.46 四个排行改为选项切换，默认第一页「高毛利且高消耗」
    rankTabs: [
      { key: 'combo', label: '高毛利·高消耗' },
      { key: 'profit', label: '高毛利额' },
      { key: 'margin', label: '高毛利率' },
      { key: 'consume', label: '高消耗' }
    ],
    rankTab: 'combo',
    rankList: [],
    rankTitle: '💎 高毛利且高消耗排行',
    rankSubtitle: '既赚钱又卖得快（综合分 = 毛利额 × 销量，几何平均归一化）',
    rankOpenKey: '',
    comboStale: false,   // 云端未返回综合排行时提示重新部署 dashboard
    // v3.18.20 趋势与环比
    trend: [],
    mom: null,
    helpShow: false,
    cloudStale: false,   // v3.18.26 云端版本落后提示
    cloudBuild: '',
    // v3.18.34 查看更多 → 跳转「历史经营数据」页（按月看全历史）
    periodText: '近30天', byMonth: false,
    // v3.18.31 图表类型：area 平滑面积图（默认，易读）/ bar 柱状图
    chartType: 'area',
    // ECharts 组件：lazyLoad 手动 init，避免 setData 传函数被过滤
    ec: { lazyLoad: true }
  },

  onShow() { this.load(); },

  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()).catch(() => {}); },

  onUnload() { if (this._tipTimer) clearTimeout(this._tipTimer); },

  // v3.18.34 「按月看历史」：跳转独立页，按月展示从开始到现在的销售总数据
  // （不在本页弹层，避免遮挡趋势图）
  goHistory() {
    wx.navigateTo({ url: '/pages/analysis-history/analysis-history' });
  },

  // v3.18.31 图表类型切换：直接 setOption，无需重绘 canvas
  switchChart(e) {
    this.setData({ chartType: e.currentTarget.dataset.t });
    this.renderChart();
  },

  async load(opt = {}) {
    if (this._tipTimer) clearTimeout(this._tipTimer);
    try {
      const payload = { action: 'analysis' };
      if (opt.year && opt.month) { payload.year = opt.year; payload.month = opt.month; }
      const d = await call('dashboard', payload);
      // v3.18.46 四套排行统一格式化：金额转元字符串，周转/库存给可展示文本
      const ranks = {
        combo: d.comboRank || [],
        profit: d.profitRank || [],
        margin: d.marginRank || [],
        consume: d.consumeRank || []
      };
      Object.keys(ranks).forEach(k => ranks[k].forEach(r => {
        r.profitYuan = fen2yuan(r.profit);
        r.revenueYuan = fen2yuan(r.revenue);
        r.turnoverText = Number(r.turnoverDays) > 0 ? r.turnoverDays + ' 天' : '—';
        r.stockText = Number(r.stock) > 0 ? r.stock + ' 件' : '—';
      }));
      this._ranks = ranks;
      const comboStale = !Array.isArray(d.comboRank);
      const cloudBuild = d.build || '';
      const cloudStale = !cloudBuild || (Number(d.revenue) === 0 && Number(d.profit) > 0);
      this.setData({
        loading: false,
        cloudBuild, cloudStale, comboStale,
        periodText: d.periodText || '近30天', byMonth: !!d.byMonth, days: d.days || 30,
        revenueYuan: fen2yuan(d.revenue),
        profitYuan: fen2yuan(d.profit),
        margin: d.margin,
        orders: d.orders,
        avgOrderYuan: fen2yuan(d.avgOrder),
        qty: d.qty,
        stockQty: d.stockQty,
        sellRate: d.sellRate,
        stale: d.stale,
        turnover: d.turnover,
        trend: d.trend || [],
        mom: d.mom || null
      });
      this.applyRank('combo');   // 默认第一页：高毛利且高消耗
      // 等 ec-canvas 节点渲染完再初始化/更新图表
      setTimeout(() => this.renderChart(), 100);
    } catch (e) {
      this.setData({ loading: false, denied: true });
    }
  },

  toggleHelp() { this.setData({ helpShow: !this.data.helpShow }); },

  // ===== v3.18.46 四个排行选项化：一张卡切换四种口径 =====
  applyRank(key) {
    const meta = {
      combo: ['💎 高毛利且高消耗排行', '既赚钱又卖得快 · 综合分 = 毛利额与销量的几何平均（越高越优质）'],
      profit: ['💰 高毛利排行', '按毛利额排序，本期赚得最多的单品'],
      margin: ['📈 高毛利率排行', '按毛利率排序（至少卖出 2 件，避免个例）'],
      consume: ['🔥 高消耗排行', '按销量排序，卖得最快、补货优先']
    }[key] || ['排行', ''];
    const raw = (this._ranks || {})[key] || [];
    const list = raw.map(r => {
      const rankNum = key === 'profit' ? '¥' + r.profitYuan
        : key === 'margin' ? r.margin + '%'
        : key === 'consume' ? r.qty + ' 件'
        : (r.score != null ? r.score + ' 分' : '—');
      const rankSub = key === 'combo'
        ? '毛利 ¥' + r.profitYuan + ' · 销量 ' + r.qty + ' 件 · 毛利率 ' + r.margin + '%'
        : key === 'profit'
        ? r.qty + ' 件 · 销售额 ¥' + r.revenueYuan + ' · 毛利率 ' + r.margin + '%'
        : key === 'margin'
        ? '销量 ' + r.qty + ' 件 · 毛利 ¥' + r.profitYuan
        : '毛利率 ' + r.margin + '% · 毛利 ¥' + r.profitYuan;
      return { ...r, rankNum, rankSub };
    });
    this.setData({
      rankTab: key, rankList: list,
      rankTitle: meta[0], rankSubtitle: meta[1], rankOpenKey: ''
    });
  },
  switchRank(e) { this.applyRank(e.currentTarget.dataset.k); },
  // 点某行展开灰色详情：库存 / 周转天数 / 销售额 / 毛利等
  tapRank(e) {
    const k = e.currentTarget.dataset.k;
    this.setData({ rankOpenKey: this.data.rankOpenKey === k ? '' : k });
  },

  // v3.18.31 用 ECharts 渲染趋势图（面积图/柱状图）
  renderChart() {
    const trend = this.data.trend || [];
    if (!trend.length) return;
    const option = this.buildOption(trend, this.data.chartType || 'area');
    if (this.chart) {
      this.chart.setOption(option, true);
      return;
    }
    const comp = this.selectComponent('#ecChart');
    if (!comp) {
      // 组件尚未渲染（wx:if 刚打开），有限重试
      this._ecTry = (this._ecTry || 0) + 1;
      if (this._ecTry <= 4) setTimeout(() => this.renderChart(), 150);
      return;
    }
    this._ecTry = 0;
    try {
      comp.init((canvas, width, height, dpr) => {
        const chart = echarts.init(canvas, null, { width, height, devicePixelRatio: dpr });
        chart.setOption(option, true);
        // 点击出数后几秒自动收起提示（Excel 式体验）
        chart.on('click', () => {
          if (this._tipTimer) clearTimeout(this._tipTimer);
          this._tipTimer = setTimeout(() => chart.dispatchAction({ type: 'hideTip' }), 3500);
        });
        this.chart = chart;
        return chart;
      });
    } catch (e) {
      // 初始化失败不阻塞页面其它内容
    }
  },

  // v3.18.31 构建 ECharts option：红=销售额、绿=毛利，面积图平滑易读
  buildOption(trend, chartType) {
    const days = trend.map(t => t.day);
    const rev = trend.map(t => Math.round(t.rev) / 100);  // 分 → 元
    const pf = trend.map(t => Math.round(t.pf) / 100);
    const isBar = chartType === 'bar';
    const fmtYuan = v => '¥' + Number(v).toFixed(2);
    // v3.18.33 柱状图堆叠：销售额在下、毛利在上，叠成一根柱（series 顺序决定上下）
    const series = (name, data, color, roundTop) => {
      const s = {
        name, type: isBar ? 'bar' : 'line', data,
        smooth: !isBar, symbol: isBar ? undefined : 'circle',
        symbolSize: 5, showSymbol: false,
        lineStyle: isBar ? undefined : { width: 2, color },
        itemStyle: { color },
        areaStyle: isBar ? undefined : {
          opacity: 0.18,
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color }, { offset: 1, color: 'rgba(255,255,255,0)' }
          ])
        },
        barMaxWidth: isBar ? 22 : 14,
        emphasis: { focus: 'series' }
      };
      if (isBar) {
        s.stack = 'amount';   // 同一天叠成一根
        if (roundTop) s.itemStyle = { color, borderRadius: [6, 6, 0, 0] };  // 顶部毛利柱圆角
      }
      return s;
    };
    return {
      animationDuration: 600,
      color: ['#e64340', '#1aad19'],
      grid: { left: 6, right: 12, top: 40, bottom: 6, containLabel: true },
      legend: {
        data: ['销售额', '毛利'], top: 2, left: 'center',
        itemWidth: 16, itemHeight: 10,
        textStyle: { color: '#666', fontSize: 12 }
      },
      tooltip: {
        trigger: 'axis',
        confine: true,
        triggerOn: 'mousemove|click',
        axisPointer: { type: isBar ? 'shadow' : 'line', lineStyle: { color: '#bbb' } },
        backgroundColor: 'rgba(40,44,52,.94)',
        borderWidth: 0,
        // v3.18.32 富文本：小程序 ECharts tooltip 走 canvas 富文本，不支持 HTML 标签，
        // 必须用 {样式名|文字} + \n 换行，颜色由 rich 定义（销售额红/毛利绿）
        textStyle: {
          color: '#fff', fontSize: 12, lineHeight: 19,
          rich: {
            dt: { color: '#e0e0e0', fontSize: 12, lineHeight: 19 },
            sr: { color: '#ff7a75', fontSize: 12, lineHeight: 19 },
            pf: { color: '#5ce065', fontSize: 12, lineHeight: 19 }
          }
        },
        formatter: params => {
          if (!params || !params.length) return '';
          let s = '{dt|' + params[0].axisValueLabel + '}\n';
          params.forEach(p => {
            const key = p.seriesName === '销售额' ? 'sr' : 'pf';
            s += '{' + key + '|● ' + p.seriesName + ' ' + fmtYuan(p.value) + '}\n';
          });
          return s;
        }
      },
      xAxis: {
        type: 'category', data: days, boundaryGap: isBar,
        axisLine: { lineStyle: { color: '#ddd' } },
        axisTick: { show: false },
        axisLabel: { color: '#999', fontSize: 10, hideOverlap: true, rotate: days.length > 20 ? 30 : 0 }
      },
      yAxis: {
        type: 'value', min: 0,
        axisLine: { show: false }, axisTick: { show: false },
        axisLabel: {
          color: '#999', fontSize: 10,
          formatter: v => v >= 10000 ? (Math.round(v / 1000) / 10) + '万' : String(v)
        },
        splitLine: { lineStyle: { color: '#f0f0f0', type: 'dashed' } }
      },
      series: [series('销售额', rev, '#e64340'), series('毛利', pf, '#1aad19', true)]
    };
  }
});
