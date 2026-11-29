#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { assertRecords, normalizeRecords } from '../src/records.mjs';
import {
  customerQuery,
  dispose,
  reviewView,
  stockView,
} from '../src/disposition.mjs';

const USAGE = `用法：node bin/dispose.mjs <命令> [资料文件]

命令：
  summary        案件、库存、命令与复核的汇总
  cases          每个案件的结论、范围与门店视图
  inventory      每条货的处置状态与依据
  stock          库存值班视图（可售 / 扣留 / 在途 / 已售）
  review         复核人员视图（待核、复核交接、命令、更正前后）
  customer <id>  顾客查询：只看自己购买批次的结论与下一步
  orders         命令执行情况

资料文件默认 records.json，字段沿用抽检交换协议。`;

async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
    return;
  }

  let file = 'records.json';
  let buyer = null;
  if (command === 'customer') {
    buyer = rest[0];
    if (!buyer) throw new Error('customer 命令需要顾客编号');
    if (rest[1]) file = rest[1];
  } else if (rest[0]) {
    file = rest[0];
  }

  const raw = JSON.parse(await readFile(file, 'utf8'));
  const records = assertRecords(normalizeRecords(raw));
  const result = dispose(records);

  const output = (() => {
    switch (command) {
      case 'summary':
        return {
          cases: result.cases.map(row => ({
            case: row.case,
            shop: row.shop,
            status: row.conclusion.status,
            headline: row.store_view.headline,
            hold: row.conclusion.hold,
          })),
          inventory: {
            held: result.inventory.filter(item => item.hold).length,
            sellable: result.inventory.filter(item => item.sellable).length,
            in_transit_or_warehouse: result.inventory.filter(
              item =>
                item.status === 'in_transit' || item.status === 'warehouse_pending',
            ).length,
            sold: result.inventory.filter(item => item.sold).length,
          },
          orders: result.orders.map(order => ({
            order: order.order,
            status: order.status,
            active: order.active,
          })),
          quality_lead: result.quality_lead.length,
          rejected_conflicts: result.rejected_conflicts.length,
          review_requests: result.review_requests,
        };
      case 'cases':
        return result.cases;
      case 'inventory':
        return result.inventory;
      case 'stock':
        return stockView(result);
      case 'review':
        return reviewView(result);
      case 'orders':
        return result.orders;
      case 'customer':
        return customerQuery(result, buyer);
      default:
        throw new Error(`未知命令：${command}\n\n${USAGE}`);
    }
  })();

  console.log(JSON.stringify(output, null, 2));
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
