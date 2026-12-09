# 云数据库集合说明与安全规则

> 导入项目后，在「云开发控制台 → 数据库」逐个创建以下集合，并把安全规则粘贴到对应集合。

## 一、集合清单

| 集合 | 用途 | 关键字段 |
|------|------|----------|
| users | 用户/员工 | openid、role(owner/staff)、name、shopId、permissions[] |
| shops | 门店 | name、phone、address、logo |
| goods | 商品档案 | name、brand、model、spec、isSerial、costPrice(分)、salePrice(分)、stock、safeStock、category、status、barcode |
| serials | 串码 | goodsId、imei、status(在库/已售/回收/维修中/退货)、costPrice(分)、history[] |
| purchases | 采购单 | orderNo、goodsId、qty、imeis[]、totalCost(分)、items[].inboundQty(已入库)、items[].returnedQty(已退)、deleted(软删除标记)、deleteReason/deleteBy/deleteByName/deleteTime(删除留痕，v3.19.41) |
| sales | 销售单 | orderNo(幂等键)、items[]、totalAmount(分)、profit(分)、payMethods[]、refundStatus、refunded |
| refunds | 退款流水 | saleId、orderNo、amount(分)、serialIds[]、reason |
| stockchecks | 盘点单 | orderNo、items[]、diffAmount(分) |
| recycles | 回收单 | orderNo、model、imei、condition、recyclePrice(分)、type |
| repairs | 维修工单 | orderNo、imei、model、fault、status、laborFee、partsFee |
| recharges | 充值流水 | orderNo、phone、carrier、faceValue、cost、salePrice |
| members | 客户 | name、phone、consumeTotal、consumeCount |
| ledgers | 资金流水 | bizType、orderNo(幂等键)、amount(分)、direction(in/out)、reconciled |
| counters | 单号发号器 | type、seq |
| stockout_log | 缺货记录（智能订货） | goodsId、date、shopId、durationHours、lostQtyEst、reason |
| promo_calendar | 促销日历（智能订货） | promoId、name、type(promo/holiday/launch)、startDate、endDate、affectedSkus[]、affectedCategories[]、salesCoef、note |
| order_budgets | 订货预算（智能订货） | shopId+month(联合唯一)、enabled(默认false)、budgetFen、spentFen、updatedBy、updateTime |
| purchase_returns | 采购退货单（到货破损退回供应商；v3.19.38 起退货时代码自动创建，也可手动预建） | orderNo(PR开头)、poId、poOrderNo、supplierName、items[]、totalCost(分)、reason |

> 金额一律以「分」（整数）存储；时间用云数据库 `db.serverDate()`。

### v3.19 智能订货：已有集合需新增字段（在云开发控制台逐条添加，缺省不影响老数据）

| 集合 | 新增字段 | 类型 | 说明 |
|------|---------|------|------|
| sales | items[].promoFlag | bool | 是否促销，缺省 false |
| sales | items[].promoId | string | 关联促销日历 ID |
| sales | items[].stockoutFlag | bool | 是否缺货日成交，预测时剔除 |
| goods | supplierId / purchasePrice | string / int(分) | 主供应商 / 采购价 |
| goods | moq / boxSpec | int | 起订量 / 箱规（整机 boxSpec=1） |
| goods | leadTimeDays | int | SKU 级交期，可空（有值覆盖门店/供应商） |
| goods | lifecycle / launchDate | string / Date | new/active/eol、上市日 |
| goods | isOrderable | bool | 是否进入订货建议池，缺省 true；融合业务设 false |
| goods | lockedStock | int | 锁定库存，可用库存=stock−lockedStock |
| goods | color / memory | string | 独立规格维度（可选） |
| purchases | etaDate | Date | 预计到货日，**入库/生成采购单必填** |
| purchases | status | string | 在途/部分到货/已到货/取消，缺省视为已到货 |
| purchases | receivedQty | int | 已到货数量，校验 ≤ qty |
| suppliers | leadTimeDays / paymentTerms | int | 交期（兜底）/ 账期天数 |
| suppliers | moqDefault / rebatePolicy / onTimeRate | int / object / float | 默认起订量 / 返利政策 / 准时到货率 |
| shops | leadTimeByCategory / leadTimeDefault | object / int | 品类交期如{整机:3,配件:1} / 默认交期 |
| shops | safetyDaysByCategory / coverDaysByCategory | object | 品类安全天数 / 目标覆盖天数 |

> 上述字段缺省时算法均有兜底：交期依次取 SKU→门店品类→门店默认→供应商；预算默认关闭仅展示金额；促销/缺货无数据时系数默认 1.0、不去重。

## 二、安全规则

核心原则：**业务数据只允许云函数读写，客户端不直连敏感集合**。各集合粘贴以下规则：

```json
{
  "read": "auth.openid == doc.openid",
  "write": false
}
```

- `users`：`{"read": "auth.openid == doc.openid", "write": false}`
- `goods` / `serials` / `sales` / `purchases` / `purchase_returns` / `stockchecks` / `recycles` / `repairs` / `recharges` / `members` / `ledgers` / `counters`：`{"read": false, "write": false}`（仅云函数访问，云函数不受此规则限制）
- `shops`：`{"read": true, "write": false}`
- `stockout_log` / `promo_calendar` / `order_budgets`：`{"read": false, "write": false}`（仅云函数访问；智能订货配置经 dashboard 云函数读写）

> 说明：云函数使用服务端 SDK 默认绕过安全规则，因此上述规则只约束「客户端直连」，与 PRD §11.2 一致。

### 新建集合时的权限怎么选（控制台建集合会弹出权限预设，对照选）

| 集合 | 控制台预设选项 | 对应安全规则 |
|------|--------------|------------|
| `purchase_returns` / `goods` / `serials` / `sales` / `purchases` / `stockchecks` / `recycles` / `repairs` / `recharges` / `members` / `ledgers` / `counters` / `stockout_log` / `promo_calendar` / `order_budgets` | **仅管理端可读写**（第四项） | `{"read": false, "write": false}` |
| `users` | **仅创建者可读写** | `{"read": "auth.openid == doc.openid", "write": false}` |
| `shops` | **所有用户可读，仅管理端可写** | `{"read": true, "write": false}` |

> 关键点：
> 1. 本项目所有业务数据都只经云函数读写，**客户端不直连集合**。所以上面这些集合一律选「仅管理端可读写」最安全。
> 2. 云函数用服务端 SDK，天然绕过安全规则——所以就算规则是 `false`，云函数照样能读写，**权限不会导致退货失败**；退货失败只可能是集合没建（报 `-502005`）。
> 3. 千万别选「所有用户可读写」，那会让客户端绕过业务逻辑直接改库存/退货单，造成越权和数据错乱。
> 4. 建完集合若想核对权限：控制台 → 集合 → 「权限设置」标签，确认是「仅管理端可读写」即可。

> 📌 后续约定：**本小程序每新增一个集合，本文档必须同步登记它的用途、字段和安全规则/权限预设**，避免出现「建了集合却不知道权限怎么配」的情况。

## 三、初始化数据

见同目录 `init-data.json`，可在控制台「数据库 → 集合 → 导入」批量导入，或按 README 手动添加。
