const { call, fen2yuan } = require('../../utils/cloud.js');
const echarts = require('../../components/ec-canvas/echarts.min.js');

// v3.18.40 历史经营数据：按月 / 按年看销售总数据
// 与「经营分析」页的分工：
//   经营分析  = 近 30 天的经营健康度（动销/周转/排行/环比）
//   本页      = 全历史每月的总额（销售额 / 毛利 / 订单），看长周期走势
//
// 本版结构（自上而下）：
//   1. 累计总览
//   2. 趋势卡：维度切换（按月 / 按年）+ 年份滚轮（按月维度才出现）+ 折线/柱状
//   3. 明细卡：可折叠，随上面维度联动（按月明细 / 按年明细）
//
// 图表方案：复用 analysis 页已验证可用的 <ec-canvas> 组件（lazyLoad + 手动 init）。
// v3.18.37 试过「页面直连 canvas」，节点查询返回 [null]，故不再走那条路。
// 金额文本：'16128.00' → '16,128.00'（纯字符串，避免 WXML 表达式开销）
function moneyText(str) {
  if (str === undefined || str === null || str === '') return '0.00';
  const parts = String(str).split('.');
  const int = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return parts[1] !== undefined ? int + '.' + parts[1] : int;
}

Page({
  data: {
    loading: true,
    denied: false,
    // 累计总览
    totalRevYuan: '0.00',
    totalPfYuan: '0.00',
    totalMargin: 0,
    monthCount: 0,
    totalCnt: 0,
    totalQty: 0,
    avgRevYuan: '0.00',
    firstLabel: '—',
    lastLabel: '—',

    // 维度：month 按月 / year 按年 / decade 每十年
    dim: 'month',
    // 年份滚轮（按月维度选年份；按年维度选年代；每十年维度即年代本身）
    yearOptions: ['全部年份'],              // 滚轮文案
    yearValues: ['all'],                    // 与上面一一对应的真实值
    yearIndex: 0,
    yearLabel: '全部年份',
    pickerOptions: ['全部年份'],             // 滚轮显示的文案（按月=年份，按年=年代）
    hasMultiYear: false,                    // 只有一年（或一个年代）时不必显示滚轮

    rows: [],          // 图表用：升序
    list: [],          // 明细用：倒序（最新在上）
    unitText: '月',     // 明细标题与表头单位
    scopeText: '',      // 当前范围（用于卡片标题，如「按月 · 2026年」）
    activeKey: '',     // 明细展开项
    detailOpen: false, // v3.18.46 明细默认折叠，点标题展开（长列表不再一进来就刷屏）
    hasData: false,    // v3.18.46 当前范围是否真有数据（无数据不画空图，给明确提示）
    emptyHint: '',     // v3.18.46 无数据提示文案
    chartType: 'line', // line 折线（看趋势） / bar 柱状
    ec: { lazyLoad: true }
  },

  onLoad() { this.load(); },
  onReady() { if (this._pendingOption) this.renderChart(); },
  onUnload() { if (this._tipTimer) clearTimeout(this._tipTimer); },
  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()).catch(() => {}); },

  async load() {
    if (this._tipTimer) clearTimeout(this._tipTimer);
    try {
      const d = await call('dashboard', { action: 'monthly' });
      this._months = d.months || [];
      const ms = this._months;

      // 年份滚轮选项：全部年份 + 各年（倒序，最近年份在前）
      const ys = (d.years || []).map(String).sort((a, b) => b - a);
      const yearOptions = ['全部年份'].concat(ys.map(y => y + '年'));
      const yearValues = ['all'].concat(ys);

      // 年代选项：按当前数据实际涉及的年计算（每十年一档）
      const decades = this.buildDecades(ms.map(m => Number(m.year)));
      this._decades = decades;

      this.setData({
        loading: false,
        totalRevYuan: fen2yuan(d.totalRev),
        totalPfYuan: fen2yuan(d.totalPf),
        totalMargin: d.margin || 0,
        monthCount: d.monthCount || 0,
        totalCnt: d.totalCnt || 0,
        totalQty: d.totalQty || 0,
        avgRevYuan: fen2yuan(d.avgRev),
        firstLabel: ms.length ? ms[0].label : '—',
        lastLabel: ms.length ? ms[ms.length - 1].label : '—',
        yearOptions,
        yearValues,
        yearIndex: 0,
        yearLabel: '全部年份',
        hasMultiYear: ys.length > 1
      });
      this.applyDim('month');
    } catch (e) {
      this.setData({ loading: false, denied: true });
    }
  },

  // 年代（每十年一档）：按数据实际覆盖的年生成，如 [2020, 2030] → '2020-2029'
  buildDecades(years) {
    const set = {};
    (years || []).forEach(y => { set[Math.floor(y / 10) * 10] = true; });
    const starts = Object.keys(set).map(Number).sort((a, b) => a - b);
    if (!starts.length) return [];
    // 从最早到最晚连续补齐，避免中间出现空档断层
    const list = [];
    for (let s = starts[0]; s <= starts[starts.length - 1]; s += 10) {
      list.push({ start: s, end: s + 9, label: s + '-' + (s + 9), short: s + 's' });
    }
    return list;
  },

  // 维度切换：按月 / 按年 / 每十年
  switchDim(e) {
    const dim = e.currentTarget.dataset.d;
    if (dim === this.data.dim) return;
    // 切到按年维度时，年代滚轮默认回到「全部年代」
    this.setData({ dim, yearIndex: dim === 'year' ? 0 : this.data.yearIndex });
    this.applyDim(dim);
  },

  // 年份滚轮（按月维度选年份；按年维度选年代）
  onPickYear(e) {
    const i = Number(e.detail.value) || 0;
    if (this.data.dim === 'year') {
      const dcs = this._decades || [];
      const v = i === 0 ? 'all' : String(dcs[i - 1].start);
      this.setData({ yearIndex: i });
      this.applyDim('year', v);
      return;
    }
    const vals = this.data.yearValues || ['all'];
    this.setData({ yearIndex: i, yearLabel: this.data.yearOptions[i] });
    this.applyDim('month', vals[i]);
  },

  // 明细折叠（v3.18.42 起由「查看更多」替代，函数保留供兼容）
  toggleDetail() { this.setData({ detailOpen: !this.data.detailOpen }); },

  // 计算数据源：dim=month 按月（可按年份过滤）；dim=year 按年（可按年代过滤）；dim=decade 按十年
  applyDim(dim, yearValue) {
    const all = this._months || [];
    const years = this.data.yearValues || ['all'];
    const yv = yearValue !== undefined ? yearValue : (years[this.data.yearIndex] || 'all');
    const dcs = this._decades || [];
    const decLen = dcs.length;
    // 按年维度的年代滚轮位置：0 = 全部年代，1..n = 具体年代；传了值就以值为准
    let decIdx;
    if (yearValue === undefined) {
      decIdx = (this.data.dim === 'year' ? this.data.yearIndex : 0) || 0;
    } else if (yearValue === 'all') {
      decIdx = 0;
    } else {
      const found = dcs.findIndex(d => String(d.start) === String(yearValue));
      decIdx = found >= 0 ? found + 1 : 0;
    }

    let rows, unitText, scopeText;
    // 滚轮状态：按月维度用 yearIndex/yearLabel/hasMultiYear；按年维度借用同一组字段显示年代
    let yearLabel = '全部年代';
    let yearIndex = 0;
    let hasMultiYear = false;

    if (dim === 'decade') {
      rows = this.aggregateByDecade(all, dcs);
      unitText = '十年';
      scopeText = '每十年';
    } else if (dim === 'year') {
      const dec = decIdx > 0 ? dcs[decIdx - 1] : null;
      const src = dec ? all.filter(m => Number(m.year) >= dec.start && Number(m.year) <= dec.end) : all;
      rows = this.aggregateByYear(src);
      unitText = '年';
      scopeText = '按年' + (dec ? ' · ' + dec.label : '');
      yearIndex = decIdx;
      yearLabel = dec ? dec.label : '全部年代';
      hasMultiYear = decLen > 1;
    } else {
      const src = yv === 'all' ? all : all.filter(m => String(m.year) === String(yv));
      rows = src.map(m => ({
        ym: m.ym, label: m.label, short: m.short, axis: String(m.year),
        rev: m.rev || 0, pf: m.pf || 0, cnt: m.cnt || 0, qty: m.qty || 0,
        revYuan: fen2yuan(m.rev), pfYuan: fen2yuan(m.pf),   // 分 → 元字符串（WXML 直接用）
        margin: m.margin == null ? 0 : m.margin,
        lowMargin: !m.empty && (m.margin || 0) < 15,    // 空月份不标橙
        empty: !!m.empty,
        deltaText: m.revDelta == null ? '—' : (m.revDelta >= 0 ? '↑' : '↓') + Math.abs(m.revDelta) + '%',
        deltaDir: m.revDelta == null ? 'flat' : (m.revDelta >= 0 ? 'up' : 'down')
      }));
      unitText = '月';
      scopeText = '按月' + (yv === 'all' ? '' : ' · ' + yv + '年');
    }

    // v3.18.46 数据健壮性：所有进入图表 / tooltip 的数值先归一成有限数字。
    // 云端偶发缺字段时，NaN / undefined 会被 ECharts 画成异常标签，这里统一兜住。
    const num = v => (v === null || v === undefined || v === '' ? 0 : (Number.isFinite(Number(v)) ? Number(v) : 0));
    rows.forEach(r => {
      r.rev = num(r.rev);
      r.pf = num(r.pf);
      r.cnt = num(r.cnt);
      r.qty = num(r.qty);
      r.margin = num(r.margin);
      r.revYuan = fen2yuan(r.rev);
      r.pfYuan = fen2yuan(r.pf);
      r.empty = !!r.empty || (r.rev === 0 && r.pf === 0);
    });
    // 无历史数据 / 未到该时间（未来数据）时不画空图，给一句人话提示
    const hasData = rows.some(r => r.rev > 0 || r.pf > 0 || r.cnt > 0);
    const emptyHint = '该范围暂无相应数据：可能还没有历史记录，或尚未产生该时间段的经营数据';

    // 明细条形：按当前范围最大销售额归一化（有值最少给 2%，保证看得见）
    const maxRev = Math.max(1, ...rows.map(r => r.rev));
    rows.forEach(r => {
      r.revPct = r.rev > 0 ? Math.max(2, Math.round(r.rev / maxRev * 1000) / 10) : 0;
      // v3.18.43 金额文本单独生成带千分位的字符串：
      // 真机上 WXML 里「¥{{变量}}」存在只渲染符号、丢弃变量的情况，
      // 改为在 JS 里拼好整串，WXML 只绑定一个完整字段
      r.revYuanText = moneyText(r.revYuan);
      r.pfYuanText = moneyText(r.pfYuan);
    });

    this.setData({
      rows,
      list: rows.slice().reverse(),   // 明细最新在最上
      unitText,
      scopeText,
      yearLabel,
      yearIndex,
      hasMultiYear,
      // 滚轮选项：按月 = 全部年份 + 各年；按年 = 全部年代 + 各十年
      pickerOptions: dim === 'year' ? ['全部年代'].concat(dcs.map(d => d.label)) : (this.data.yearOptions || []),
      activeKey: '',
      hasData,
      emptyHint
    });
    // 等 ec-canvas 节点渲染完再画（与 analysis 页同一节奏）
    setTimeout(() => this.renderChart(), 100);
  },

  // 按年聚合：销售额/毛利/订单/件数求和，毛利率、同比重新计算
  aggregateByYear(months) {
    const map = {};
    const order = [];
    months.forEach(m => {
      const y = String(m.year);
      if (!map[y]) { map[y] = { year: y, rev: 0, pf: 0, cnt: 0, qty: 0, activeMonths: 0 }; order.push(y); }
      const o = map[y];
      o.rev += m.rev || 0;
      o.pf += m.pf || 0;
      o.cnt += m.cnt || 0;
      o.qty += m.qty || 0;
      if (!m.empty && m.rev > 0) o.activeMonths += 1;
    });

    const years = order.sort();   // 2025 → 2026
    return years.map((y, i) => {
      const o = map[y];
      const prev = i > 0 ? map[years[i - 1]] : null;
      // 上年无销售时不算同比，避免出现「↑∞%」这种看不懂的数
      const delta = prev && prev.rev > 0
        ? Math.round((o.rev - prev.rev) / prev.rev * 1000) / 10
        : null;
      return {
        ym: y,
        label: y + '年',
        short: y,                            // 图表 X 轴用全称：2025 / 2026
        axis: y,
        rev: o.rev, pf: o.pf, cnt: o.cnt, qty: o.qty,
        revYuan: fen2yuan(o.rev), pfYuan: fen2yuan(o.pf),
        monthSpan: o.activeMonths,           // 该年有销售的月份数
        margin: o.rev > 0 ? Math.round(o.pf / o.rev * 1000) / 10 : 0,
        lowMargin: o.rev > 0 && o.pf / o.rev * 100 < 0.15,
        empty: o.rev === 0,
        deltaText: delta == null ? '—' : (delta >= 0 ? '↑' : '↓') + Math.abs(delta) + '%',
        deltaDir: delta == null ? 'flat' : (delta >= 0 ? 'up' : 'down')
      };
    });
  },

  // 按十年聚合：一档 = 连续 10 年，口径与按年一致（毛利率重算、环比 = 与上一档比）
  aggregateByDecade(months, decades) {
    const list = decades || [];
    const rows = list.map(dec => {
      let rev = 0, pf = 0, cnt = 0, qty = 0;
      let activeYears = 0, activeMonths = 0;
      const yearsIn = {};
      months.forEach(m => {
        const y = Number(m.year);
        if (y < dec.start || y > dec.end) return;
        rev += m.rev || 0; pf += m.pf || 0; cnt += m.cnt || 0; qty += m.qty || 0;
        if (!m.empty && m.rev > 0) { activeMonths += 1; yearsIn[y] = true; }
      });
      activeYears = Object.keys(yearsIn).length;
      return {
        ym: 'D' + dec.start,
        label: dec.label,
        short: dec.label,          // 2020-2029，图表 X 轴用全称
        axis: dec.short,           // 20s（tooltip 里的短称呼）
        rev, pf, cnt, qty,
        revYuan: fen2yuan(rev), pfYuan: fen2yuan(pf),
        yearSpan: activeYears,     // 该档内有销售的年份数
        monthSpan: activeMonths,   // 该档内有销售的月份数
        margin: rev > 0 ? Math.round(pf / rev * 1000) / 10 : 0,
        lowMargin: rev > 0 && pf / rev * 100 < 0.15,
        empty: rev === 0
      };
    });
    // 环比：与上一档（上一个十年）销售额相比
    rows.forEach((r, i) => {
      const prev = i > 0 ? rows[i - 1] : null;
      const delta = prev && prev.rev > 0
        ? Math.round((r.rev - prev.rev) / prev.rev * 1000) / 10
        : null;
      r.deltaText = delta == null ? '—' : (delta >= 0 ? '↑' : '↓') + Math.abs(delta) + '%';
      r.deltaDir = delta == null ? 'flat' : (delta >= 0 ? 'up' : 'down');
    });
    return rows;
  },

  switchChart(e) {
    const t = e.currentTarget.dataset.t;
    if (t === this.data.chartType) return;
    this.setData({ chartType: t });
    this.renderChart();
  },

  // 渲染/更新图表：未 init 完成时先缓存 option，组件就绪后自动补画
  renderChart() {
    const rows = this.data.rows || [];
    if (!rows.length || !this.data.hasData) {
      // 无数据范围：释放旧图表实例（节点随 wx:if 销毁后实例已失效），避免下次 setOption 打到旧实例
      if (this.chart) { try { this.chart.dispose(); } catch (e) {} this.chart = null; }
      this._ecTry = 0;
      return;
    }
    const option = this.buildOption(rows, this.data.chartType || 'line', this.data.dim);
    if (this.chart) {
      this.chart.setOption(option, true);
      return;
    }
    const comp = this.selectComponent('#ecHist');
    if (!comp) {
      // 组件尚未渲染（数据刚回来 / wx:if 刚打开），有限重试
      this._ecTry = (this._ecTry || 0) + 1;
      if (this._ecTry <= 6) setTimeout(() => this.renderChart(), 150);
      return;
    }
    this._ecTry = 0;
    try {
      comp.init((canvas, width, height, dpr) => {
        const chart = echarts.init(canvas, null, { width, height, devicePixelRatio: dpr });
        chart.setOption(option, true);
        // Excel 式：点击出数，3.5 秒后自动收起
        chart.on('click', () => {
          if (this._tipTimer) clearTimeout(this._tipTimer);
          this._tipTimer = setTimeout(() => chart.dispatchAction({ type: 'hideTip' }), 3500);
        });
        this.chart = chart;
        return chart;
      });
    } catch (e) {
      this.chart = null;   // 失败不阻塞页面其它内容，下次切换再试
    }
  },

  // 明细里点某项：展开详情，3.5 秒自动收起
  tapItem(e) {
    const key = e.currentTarget.dataset.k;
    if (this._tipTimer) clearTimeout(this._tipTimer);
    if (this.data.activeKey === key) { this.setData({ activeKey: '' }); return; }
    this.setData({ activeKey: key });
    this._tipTimer = setTimeout(() => this.setData({ activeKey: '' }), 3500);
  },

  buildOption(rows, chartType, dim) {
    const isYear = dim === 'year';
    const isDecade = dim === 'decade';
    const coarse = isYear || isDecade;              // 颗粒度粗（年/十年）：标签用全称、字号放大
    const rev = rows.map(r => Math.round(r.rev) / 100);   // 分 → 元
    const pf = rows.map(r => Math.round(r.pf) / 100);
    const isBar = chartType === 'bar';
    const n = rows.length;
    const fmtYuan = v => '¥' + Number(v).toFixed(2);

    // v3.18.42 点数很少时（如只有 1 年数据）把点放在行正中并给足柱宽：
    // 默认类目轴按「行宽」平分，1 个点落在百分比坐标边缘，柱宽会被算成 0px，
    // 结果折线只剩一个孤立圆点、柱状图完全看不见。
    const sparse = n <= 2;
    const symSize = sparse ? 9 : (n > 24 ? 3 : 6);

    // X 轴标签：点少时左右各留一格空白，点落在正中而不是贴边
    // 数据必须同步补 null，否则 ECharts 按「取最后几个」对齐，点会被推到右边
    const labels = (() => {
      const base = rows.map(r => r.short);
      if (!sparse) return base;
      return [''].concat(base, ['']);
    })();
    const padData = arr => (sparse ? [null].concat(arr, [null]) : arr);

    // 折线：销售额红实线、毛利绿虚线，趋势一眼看出；
    // 柱状：销售额在下、毛利在上叠成一根（沿用经营分析页口径）
    const series = (name, data, color, dashed, roundTop) => {
      const s = {
        name, data,
        type: isBar ? 'bar' : 'line',
        smooth: !isBar,
        symbol: isBar ? 'none' : 'circle',
        symbolSize: isBar ? 0 : symSize,
        showSymbol: !isBar,
        lineStyle: isBar ? undefined : { width: coarse ? 3 : 2.4, color, type: dashed ? 'dashed' : 'solid' },
        itemStyle: { color },
        emphasis: { focus: 'series', scale: false },
        // sparse 时不受 barMaxWidth 限制，用固定宽度（px），保证可见
        barMaxWidth: sparse ? undefined : (coarse ? 34 : 26),
        barMinWidth: sparse ? 44 : 6,
        barWidth: sparse ? 44 : undefined
      };
      if (isBar) {
        s.stack = 'amount';
        if (roundTop) s.itemStyle = { color, borderRadius: [5, 5, 0, 0] };
      }
      return s;
    };

    return {
      animationDuration: 600,
      grid: { left: 4, right: isDecade ? 24 : 14, top: 46, bottom: 4, containLabel: true },
      legend: {
        data: ['销售额', '毛利'], top: 2, left: 'center',
        itemWidth: 18, itemHeight: 8,
        textStyle: { color: '#666', fontSize: 11 }
      },
      tooltip: {
        trigger: 'axis',
        confine: true,
        position: sparse ? function (pt, params, dom, rect, size) {
          // 单点时默认会贴右侧边界，改为水平居中显示
          return [Math.max(4, size.viewSize[0] / 2 - size.contentSize[0] / 2), 8];
        } : undefined,
        triggerOn: 'mousemove|click',
        axisPointer: { type: 'line', lineStyle: { color: '#bbb', type: 'dashed' } },
        backgroundColor: 'rgba(40,44,52,.94)',
        borderWidth: 0,
        padding: [8, 12],
        // 小程序 ECharts tooltip 走 canvas 富文本，不支持 HTML 标签，只能用 {样式|文字} + \n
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
          const idx = params[0].dataIndex;
          // sparse 左右补位的空位没有对应行数据，必须单独处理，否则会出现 ¥NaN / undefined
          const r = rows[sparse ? idx - 1 : idx] || null;
          const ok = params.filter(p => p.value !== null && p.value !== undefined && Number.isFinite(Number(p.value)));
          if (!ok.length) {
            return '{dt|' + (r && r.label ? r.label : (params[0].axisValueLabel || '该时段')) + '}\n'
              + '{dt|暂无相应数据（无历史记录或未到该时间）}';
          }
          let s = '{dt|' + (r && r.label ? r.label : (params[0].axisValueLabel || '该时段')) + '}\n';
          ok.forEach(p => {
            const key = p.seriesName === '销售额' ? 'sr' : 'pf';
            s += '{' + key + '|● ' + p.seriesName + ' ¥' + Number(p.value).toFixed(2) + '}\n';
          });
          // 补一行经营质量，比只看金额有用；缺字段时整行不出现，不留 undefined / NaN
          if (r && !r.empty) {
            const margin = Number(r.margin);
            const cnt = Number(r.cnt);
            const q = Number(r.qty);
            const validNum = v => Number.isFinite(v);
            let line = '{dt|';
            if (validNum(margin)) line += '毛利率 ' + margin + '%';
            if (validNum(cnt)) line += (validNum(margin) ? '　' : '') + cnt + ' 单';
            if (validNum(q) && q > 0) line += '　售出 ' + q + ' 件';
            if (isDecade && r.yearSpan) line += '（' + r.yearSpan + ' 年有销售）';
            else if (isYear && r.monthSpan) line += '（' + r.monthSpan + ' 个月有销售）';
            if (line.length > 4) s += line + '}\n';
          }
          return s;
        }
      },
      xAxis: {
        type: 'category', data: labels, boundaryGap: isBar,
        axisLine: { lineStyle: { color: '#ddd' } },
        axisTick: { show: false },
        axisLabel: {
          color: '#999',
          // 年/十年用全称（2025 / 2020-2029），月份仍用 26-11 省宽度
          fontSize: isDecade ? 10 : (isYear ? 12 : 10),
          hideOverlap: true,
          rotate: isDecade ? 30 : (!isYear && n > 14 ? 50 : 0),
          interval: isDecade ? 0 : 'auto'
        }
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
      series: [
        series('销售额', padData(rev), '#e64340', false),
        series('毛利', padData(pf), '#1aad19', true, true)
      ]
    };
  }
});
