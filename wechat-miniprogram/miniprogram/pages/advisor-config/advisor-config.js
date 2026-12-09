// v3.19 订货配置页：品类交期/安全/覆盖天数 + 当月预算开关与金额（A4 + A6）
const { call, fen2yuan, yuan2fen } = require('../../utils/cloud.js');

Page({
  data: {
    loading: true,
    canEdit: false,
    cats: ['整机', '配件'],
    lead: { '整机': '', '配件': '' },       // 品类交期
    leadDefault: '',
    safety: { '整机': '', '配件': '' },     // 安全天数
    cover: { '整机': '', '配件': '' },      // 覆盖天数
    budgetEnabled: false,
    budgetYuan: '',
    helpOpen: '',   // 当前展开的 "?" 解释项
    // v3.19.15 修复：HELPS 必须放在 data 里，WXML 的 {{HELPS.xxx}} 才能读到（原先定义在 Page 方法层导致气泡渲染成空白框）
    HELPS: {
      leadZJ: '从向供应商下单到货送到店里的平均天数。系统在「可售天数 ≤ 交期 + 安全天数」时提醒你订货，交期填不准提醒就不准。按你平时实际到货天数填。',
      leadPJ: '配件供应商的到货天数。配件一般 3~10 天；整机资金占用大、交期更长，两者分开填。',
      leadDefault: '不是整机也不是配件的品类（如耗材、融合业务用品）没有单独设交期时，用这个兜底值。',
      safetyZJ: '防止销量波动或到货延迟多备的天数。安全库存 = 日均销量 × 安全天数，天气越大越保险但占资金。',
      safetyPJ: '配件的安全天数，一般 2~5 天够用。',
      coverZJ: '订一次货希望撑多少天。目标库存 = 日均销量 ×（交期 + 覆盖天数）+ 安全库存。整机建议 21~30 天：控深度、别压太多资金。',
      coverPJ: '配件建议 7~10 天：小批量多频次，周转快、占资金少。',
      budgetOn: '开启后，所有建议的总金额超过月预算时自动砍量（不足起订量的不出建议）；关闭则只展示金额、不拦截。关闭期间采购单占用仍照常累计，重新开启不虚高。',
      budgetAmt: '本月订货最多允许花的钱。已生成的采购单会占用额度，剩余 = 月预算 − 已占用。'
    },
    saving: false
  },

  onHelp(e) {
    const k = e.currentTarget.dataset.k;
    this.setData({ helpOpen: this.data.helpOpen === k ? '' : k });
  },

  onShow() { this.load(); },

  async load() {
    this.setData({ loading: true });
    try {
      const res = await call('dashboard', { action: 'advisorConfig' });
      const c = res.shopCfg || {};
      const b = res.budget || {};
      this.setData({
        loading: false,
        canEdit: !!res.canEdit,
        lead: { '整机': c.leadTimeByCategory['整机'] || '', '配件': c.leadTimeByCategory['配件'] || '' },
        leadDefault: c.leadTimeDefault || '',
        safety: { '整机': c.safetyDaysByCategory['整机'] || '', '配件': c.safetyDaysByCategory['配件'] || '' },
        cover: { '整机': c.coverDaysByCategory['整机'] || '', '配件': c.coverDaysByCategory['配件'] || '' },
        budgetEnabled: !!b.enabled,
        budgetYuan: b.budgetFen ? fen2yuan(b.budgetFen) : ''
      });
    } catch (e) { this.setData({ loading: false }); }
  },

  onNum(e) {
    const { f, c } = e.currentTarget.dataset; // f=字段组 c=品类
    const key = f === 'lead' ? 'lead' : f === 'safety' ? 'safety' : 'cover';
    const v = String(Math.max(0, Math.floor(Number(e.detail.value) || 0)));
    this.setData({ [key]: { ...this.data[key], [c]: v } });
  },
  onLeadDefault(e) { this.setData({ leadDefault: String(Math.max(0, Math.floor(Number(e.detail.value) || 0))) }); },
  onBudget(e) { this.setData({ budgetYuan: e.detail.value }); },
  onToggle(e) { this.setData({ budgetEnabled: e.detail.value }); },

  async save() {
    if (this.data.saving) return;
    if (!this.data.canEdit) { wx.showToast({ title: '无权限修改', icon: 'none' }); return; }
    this.setData({ saving: true });
    const payload = {
      leadTimeByCategory: { '整机': Number(this.data.lead['整机']) || 0, '配件': Number(this.data.lead['配件']) || 0 },
      leadTimeDefault: Number(this.data.leadDefault) || 0,
      safetyDaysByCategory: { '整机': Number(this.data.safety['整机']) || 0, '配件': Number(this.data.safety['配件']) || 0 },
      coverDaysByCategory: { '整机': Number(this.data.cover['整机']) || 0, '配件': Number(this.data.cover['配件']) || 0 },
      enabled: this.data.budgetEnabled,
      budgetFen: yuan2fen(this.data.budgetYuan)
    };
    try {
      await call('dashboard', { action: 'advisorConfig', op: 'save', cfg: payload });
      // v3.19.20 保存后回读校验：读回的值与写入不一致 → 云函数是旧版本（静默跳过保存），明确报错而不是假成功
      const back = await call('dashboard', { action: 'advisorConfig' });
      const c = (back.shopCfg || {});
      const same = (c.leadTimeByCategory['整机'] || 0) === payload.leadTimeByCategory['整机'] &&
        (c.leadTimeByCategory['配件'] || 0) === payload.leadTimeByCategory['配件'] &&
        (c.leadTimeDefault || 0) === payload.leadTimeDefault;
      if (!same) {
        this.setData({ saving: false });
        wx.showModal({
          title: '保存未生效',
          content: '配置写入了但读回来不一致，通常是 dashboard 云函数还是旧版本。请先「上传并部署」dashboard 云函数，再重新保存。',
          showCancel: false
        });
        return;
      }
      wx.showToast({ title: '已保存', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 900);
    } catch (e) { this.setData({ saving: false }); }
  }
});
