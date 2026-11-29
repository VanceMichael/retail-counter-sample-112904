# 门店封样交接、实验室回报和商品实物去向

业务样本由合成记录组成，`records.json` 按收件来源分组，每条原始记录有 `id`。各组会保留晚到、部分确认或有争议的原始来件。

所有编号均为虚拟标识，检测项是不同项目的编号。原样和复核来源同一封样，但须为独立的留样标识及不同实验室。`seal_rev` 每增一次表示经交接认可的换封版本。实验室报告采用项目逐项 `pass`、`fail` 或 `null`，空值为未结论。箱可含可单独识别的多个商品批，转仓方已发与到货确认是两件事。

- `lots` 包含 `id`, `factory`, `package`。
- `cases` 包含 `id`, `shop`, `reported_lot`, `box`。
- `samples` 包含 `id`, `case`, `kind`, `seal_rev`, `handoff`。
- `lab_reports` 包含 `id`, `lab`, `sample`, `indicator`, `finding`。
- `inventory` 包含 `id`, `box`, `lot`, `place`, `quantity`, `state`, `buyer`。
- `changes` 包含 `id`, `action`, `sample`, `handoff`, `case`, `lot`, `box`, `inventory`, `warehouse`。

可选类别（新门店不提供时按空表处理）：`orders`（命令）、`notifications`（通知登记）、`review_requests`（工厂复核申请）。门店处理进度、通知需求与顾客响应通过 `changes` 中的 `case_progress` / `customer_notice` 登记。

使用 Node.js 22.23.4。`npm run records` 查看资料类别和数量，`npm run records -- lots` 查看一组原始内容，`npm test` 检查记录编号、引用与处置规则。

## 处置服务

`src/index.mjs` 导出的 `dispose(records)` 把原始封样、实验室已有结论和柜台下一步合到一次处置里。服务不自算食品安全标准，只使用实验室已上传的结论。

```js
import { loadRecords, assertRecords, dispose, customerQuery, stockView, reviewView } from './src/index.mjs';

const records = assertRecords(await loadRecords());
const result = dispose(records);

result.cases;          // 每案的结论、样品、报告、暂扣范围、门店视图、处理进度
result.inventory;      // 每条货的处置状态与依据
result.orders;         // 命令执行情况
result.notifications;  // 已购顾客通知登记与实际响应
result.quality_lead;   // 按处置约定交质量负责人复核的冲突
result.rejected_conflicts; // 合格/不合格回执并存但不足复核条件
result.review_requests;// 工厂复核申请
result.corrections;    // 送样/归批更正及改正前后的影响对照
result.audit;          // 更正、库存修订、交接历史的可复查依据

stockView(result);            // 库存值班：可售 / 扣留 / 在途 / 已售
reviewView(result);           // 复核人员：待核、复核交接、命令、更正
customerQuery(result, 'u9');  // 顾客只看自己购买批次的结论与下一步
```

命令行：

```sh
npm run dispose -- summary
npm run dispose -- cases
npm run dispose -- stock
npm run dispose -- review
npm run dispose -- customer u9
```

### 处置规则

**封样与交接。** 交接断开的报告归为 `pending_handoff`：显示待核，不自动解除暂扣，也不在门店视图公布为确认问题。只有经交接认可、`handoff=confirmed` 的样品，其报告才可能成为已确认结论。换封版本逐次记录，改正前后都可复查。

**实验室结论。** 指标为空 (`null`) 是未结论，绝不按通过处理。合格与不合格回执同时存在时，逐对检查同一案、样品有效、独立机构、同一非空指标；全部成立才把复核交质量负责人，否则记为不足条件并存档。空缺指标不参与冲突判定。只有「已确认不合格」才在门店视图公布为确认问题；同机构或同样品的相反回执不冒充有效复核，也不抹掉已确认的不合格。

**有证据的暂扣范围。** 范围只从案卷登记、办案人员的范围更正、已确认不合格结论实际指向的批次/箱、以及分包关系生长。同工厂同外包装本身不是暂扣证据；门店批号与工厂生产批次只有部分对得上时，不会把同厂所有批次拉进范围。货已分箱、退仓或混柜到别处时，沿批次继续追查（`lot` 证据）；只有箱在范围内、批次不明时扣留并单独标为证据不足（`box_only`）；箱在范围内但本货批次已明确识别为未涉案批次时，不陪同搁置。

**更正与复查。** 送样更正和归批更正必须用 `basis`/`evidence`/`reason` 附可复查的凭据说明；没有说明的更正只登记为未生效。二者都不改写原始记录，而是按顺序生成修订链。`result.corrections[].affected_inventory` 同时给出每条货改正前后的处置状态，`result.audit` 保留完整修订。更正使暂扣范围收缩后，指向已不在范围内的命令停止流转；已隔离的货只有在案卷真正获准（`pass`）时才恢复，其余按有效证据继续扣留。

**命令与库存。** 命令按箱或批次执行，可确认部分箱仍在库、部分已经退仓、部分已经售出。执行登记必须由负责人员登记。在途退货到仓点不因卖方已点出库就判可售（`in_transit` / `warehouse_pending` 均不可售）。

**通知与顾客查询。** 已售货的处置转成已购顾客通知，通知登记必须由负责人员登记；`notified` 与 `response` 分别记录通知与顾客实际响应。门店处理到哪一步、哪一批仍需通知、通知实际响应，由 `case_progress` 与 `customer_notice` 登记到 `result.cases[].progress`。`customerQuery` 只返回该顾客自己购买批次的结论与下一步，不含其他批次、工厂、实验室或库存位置。

**复核申请。** 工厂收到初查结论后可申请复核；申请须指向与该批生产工厂相符的批次。服务把成立申请交质量负责人，其余记录拒绝原因，不改动原结论。
