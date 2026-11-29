# 门店封样交接、实验室回报和商品实物去向

业务样本由合成记录组成，`records.json` 按收件来源分组，每条原始记录有 `id`。各组会保留晚到、部分确认或有争议的原始来件。

所有编号均为虚拟标识，检测项是不同项目的编号。原样和复核来源同一封样，但须为独立的留样标识及不同实验室。`seal_rev` 每增一次表示经交接认可的换封版本。实验室报告采用项目逐项 `pass`、`fail` 或 `null`，空值为未结论。箱可含可单独识别的多个商品批，转仓方已发与到货确认是两件事。

- `lots` 包含 `id`, `factory`, `package`。
- `cases` 包含 `id`, `shop`, `reported_lot`, `box`。
- `samples` 包含 `id`, `case`, `kind`, `seal_rev`, `handoff`。
- `lab_reports` 包含 `id`, `lab`, `sample`, `indicator`, `finding`。
- `inventory` 包含 `id`, `box`, `lot`, `place`, `quantity`, `state`, `buyer`。
- `changes` 包含 `id`, `action`, `sample`, `handoff`, `case`, `lot`, `box`, `inventory`, `warehouse`。

使用 Node.js 22.23.4。`npm run records` 查看资料类别和数量，`npm run records -- lots` 查看一组原始内容，`npm test` 检查记录编号及引用。
