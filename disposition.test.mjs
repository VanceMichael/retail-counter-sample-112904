import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CASE_STATUS,
  EVIDENCE,
  ITEM_STATUS,
  OUTCOME,
  customerQuery,
  dispose,
  reviewView,
  stockView,
} from './src/index.mjs';
import { loadRecords } from './inspect.mjs';
import { baseRecords, clone } from './fixtures.mjs';

const fixture = await loadRecords();

function fixtureDisposed(records = fixture) {
  return dispose(clone(records));
}

function itemOf(result, id) {
  return result.inventory.find(item => item.inventory === id);
}

function caseOf(result, id) {
  return result.cases.find(row => row.case === id);
}

// ---------------------------------------------------------------------------
// 交换资料层
// ---------------------------------------------------------------------------

test('原始来件按交换协议保留，晚到与争议记录不丢', () => {
  const result = fixtureDisposed();
  assert.equal(result.cases.length, 2);
  assert.equal(result.inventory.length, 4);
  const caseView = caseOf(result, 'C-A');
  assert.deepEqual(
    caseView.samples.map(sample => sample.sample).sort(),
    ['S1', 'S2', 'S3'],
  );
  assert.deepEqual(
    caseView.reports.map(report => report.report).sort(),
    ['R-A', 'R-B', 'R-C', 'R-D'],
  );
});

// ---------------------------------------------------------------------------
// 样品交接与待核
// ---------------------------------------------------------------------------

test('交接断开的报告显示待核，不解除暂扣，也不公布为确认问题', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    { id: 'S2', case: 'C1', kind: 'counter', seal_rev: 2, handoff: 'unconfirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S2', indicator: 'x1', finding: 'fail' },
  ];
  const result = dispose(records);
  const caseView = caseOf(result, 'C1');
  assert.equal(caseView.conclusion.status, CASE_STATUS.PENDING_HANDOFF);
  assert.equal(caseView.conclusion.hold, true);
  assert.equal(caseView.store_view.headline, '待核');
  assert.equal(caseView.store_view.confirmed_problem, false);
  assert.equal(caseView.store_view.publish_confirmed_problem, false);
  const report = caseView.reports.find(row => row.report === 'R1');
  assert.equal(report.outcome, OUTCOME.PENDING_HANDOFF);
});

test('交接确认后同一报告才成立', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    { id: 'S2', case: 'C1', kind: 'counter', seal_rev: 2, handoff: 'unconfirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S2', indicator: 'x1', finding: 'fail' },
  ];
  records.changes = [
    { id: 'CH1', action: 'seal_review', sample: 'S2', handoff: 'confirmed' },
  ];
  const result = dispose(records);
  const caseView = caseOf(result, 'C1');
  assert.equal(caseView.conclusion.status, CASE_STATUS.FAIL);
  assert.equal(caseView.store_view.confirmed_problem, true);
  const sample = caseView.samples.find(row => row.sample === 'S2');
  assert.equal(sample.handoff, 'confirmed');
  assert.equal(sample.handoff_history.length, 2);
});

test('交接存疑不会因同厂另一批次被确认而不当扩大范围', () => {
  const records = baseRecords();
  // P2 与 P1 同厂同外包装，但 P2 只是交接待核，不是确认问题。
  records.lots.push(
    { id: 'P2', factory: 'mill-a', package: 'outer-X' },
    { id: 'P3', factory: 'mill-a', package: 'outer-X' },
  );
  records.cases.push({ id: 'C2', shop: 'shop-a', reported_lot: 'P2', box: 'BX2' });
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    { id: 'S2', case: 'C1', kind: 'counter', seal_rev: 2, handoff: 'unconfirmed' },
    { id: 'S3', case: 'C2', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
    { id: 'R2', lab: 'lab-a', sample: 'S2', indicator: 'x1', finding: 'fail' },
    { id: 'R3', lab: 'lab-a', sample: 'S3', indicator: 'x1', finding: 'fail' },
  ];
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
    { id: 'I2', box: 'BX2', lot: 'P2', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
  ];
  const result = dispose(records);
  const c1 = caseOf(result, 'C1');
  // C1 的案卷登记只有 P1；交接存疑的 R2 不应把 P2 拉进 C1 范围。
  assert.deepEqual(c1.scope.lot_ids, ['P1']);
  assert.equal(itemOf(result, 'I2').hold, true); // 由 C2 自己的确认不合格扣留
  assert.deepEqual(itemOf(result, 'I2').cases, ['C2']);
});

// ---------------------------------------------------------------------------
// 结论合并与复核交接
// ---------------------------------------------------------------------------

test('缺失指标的合格回执不按通过处理', () => {
  const result = fixtureDisposed();
  const caseView = caseOf(result, 'C-A');
  const empty = caseView.reports.find(report => report.report === 'R-C');
  assert.equal(empty.finding, null);
  assert.equal(empty.outcome, OUTCOME.INCONCLUSIVE);
  assert.notEqual(empty.outcome, OUTCOME.CONFIRMED_PASS);
  // C-A 只有 R-C 是 x2，它不能把 x2 判为通过。
  const x2 = caseView.conclusion.indicators.find(row => row.indicator === 'x2');
  assert.equal(x2.outcome, OUTCOME.INCONCLUSIVE);
});

test('两实验室合格与不合格回执同时存在且满足条件时交质量负责人', () => {
  const result = fixtureDisposed();
  assert.ok(result.quality_lead.length >= 1);
  const handoff = result.quality_lead.find(
    row => row.fail_reports.includes('R-A') && row.pass_reports.includes('R-B'),
  );
  assert.ok(handoff);
  assert.deepEqual(handoff.checks, {
    same_case: true,
    valid_samples: true,
    distinct_samples: true,
    independent_labs: true,
    same_indicator: true,
    non_empty_findings: true,
  });
  assert.equal(handoff.routed_to, 'quality_lead');
});

test('同一机构出具相反回执不构成复核交接', () => {
  const records = baseRecords();
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
    { id: 'R2', lab: 'lab-a', sample: 'S2', indicator: 'x1', finding: 'pass' },
  ];
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    { id: 'S2', case: 'C1', kind: 'counter', seal_rev: 2, handoff: 'confirmed' },
  ];
  const result = dispose(records);
  assert.equal(result.quality_lead.length, 0);
  assert.equal(result.rejected_conflicts.length, 1);
  assert.deepEqual(result.rejected_conflicts[0].failed_checks, ['independent_labs']);
  // 不合格回执仍是有效结论，暂扣不解除。
  assert.equal(itemOf(result, 'I1').hold, true);
});

test('同一指标的空缺回执不制造冲突，也不交复核', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    { id: 'S2', case: 'C1', kind: 'counter', seal_rev: 2, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
    { id: 'R2', lab: 'lab-b', sample: 'S2', indicator: 'x1', finding: null },
  ];
  const result = dispose(records);
  assert.equal(result.quality_lead.length, 0);
  assert.equal(caseOf(result, 'C1').conclusion.status, CASE_STATUS.FAIL);
});

test('不同指标的回执不合并为冲突', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    { id: 'S2', case: 'C1', kind: 'counter', seal_rev: 2, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
    { id: 'R2', lab: 'lab-b', sample: 'S2', indicator: 'x2', finding: 'pass' },
  ];
  const result = dispose(records);
  assert.equal(result.quality_lead.length, 0);
});

// ---------------------------------------------------------------------------
// 有效范围内的货与暂扣
// ---------------------------------------------------------------------------

test('暂扣范围沿有证据的批次、箱与分包关系追查', () => {
  const records = baseRecords();
  records.lots.push({ id: 'P2', factory: 'mill-a', package: 'outer-X' });
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 10, state: 'on_hand', buyer: null },
    // 同批次 P1 被分到另一个箱，货已到别的地点，仍应追到。
    { id: 'I2', box: 'BX2', lot: 'P1', place: 'van-b', quantity: 4, state: 'sent', buyer: null },
    { id: 'I3', box: 'BX2', lot: 'P1', place: 'shop-b', quantity: 1, state: 'sold', buyer: 'u9' },
  ];
  records.changes = [
    { id: 'CH1', action: 'subpackage', parent_box: 'BX1', box: 'BX9', lot: 'P1' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.inventory.push({
    id: 'I4', box: 'BX9', lot: 'P1', place: 'shop-a', quantity: 3, state: 'on_hand', buyer: null,
  });
  const result = dispose(records);
  const lotEvidence = itemOf(result, 'I2');
  assert.equal(lotEvidence.evidence, EVIDENCE.LOT);
  assert.equal(lotEvidence.status, ITEM_STATUS.IN_TRANSIT);
  assert.equal(lotEvidence.sellable, false);
  const split = itemOf(result, 'I4');
  assert.equal(split.hold, true);
  const sold = itemOf(result, 'I3');
  assert.equal(sold.status, ITEM_STATUS.SOLD);
  assert.equal(sold.hold_required, true);
});

test('证据不足的一部分单独标明，已分明的货不陪同搁置', () => {
  const records = baseRecords();
  records.lots.push({ id: 'P2', factory: 'mill-a', package: 'outer-X' });
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 10, state: 'on_hand', buyer: null },
    // 同箱另一批，批次已能分明，不应随 BX1 一起扣。
    { id: 'I2', box: 'BX1', lot: 'P2', place: 'shop-a', quantity: 2, state: 'on_hand', buyer: null },
    // 同箱但批次不明，只能按证据不足扣留并单独标出。
    { id: 'I3', box: 'BX1', lot: null, place: 'shop-a', quantity: 1, state: 'on_hand', buyer: null },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  const result = dispose(records);
  assert.equal(itemOf(result, 'I1').status, ITEM_STATUS.HELD);
  const clear = itemOf(result, 'I2');
  assert.equal(clear.status, ITEM_STATUS.CLEAR_OTHER_LOT);
  assert.equal(clear.hold, false);
  assert.equal(clear.sellable, true);
  const insufficient = itemOf(result, 'I3');
  assert.equal(insufficient.status, ITEM_STATUS.HELD_INSUFFICIENT);
  assert.equal(insufficient.hold, true);
  assert.equal(insufficient.sellable, false);
});

test('在途退货到仓不等于可售', () => {
  const records = baseRecords();
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'van-b', quantity: 5, state: 'sent', buyer: null },
  ];
  records.changes = [
    { id: 'CH1', action: 'stock_received', inventory: 'I1', warehouse: 'W1' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  const result = dispose(records);
  const item = itemOf(result, 'I1');
  assert.equal(item.status, ITEM_STATUS.WAREHOUSE_PENDING);
  assert.equal(item.hold, true);
  assert.equal(item.sellable, false);
  assert.equal(item.received_warehouse, 'W1');
  assert.equal(result.audit.stock_revisions.length, 1);
});

test('无暂扣证据的在途货也不因卖方已点出库就判可售', () => {
  const records = baseRecords();
  records.inventory = [
    { id: 'I9', box: 'BX9', lot: 'P9', place: 'van-b', quantity: 2, state: 'sent', buyer: null },
  ];
  records.lots.push({ id: 'P9', factory: 'mill-z', package: 'outer-Z' });
  const result = dispose(records);
  const item = itemOf(result, 'I9');
  assert.equal(item.status, ITEM_STATUS.IN_TRANSIT);
  assert.equal(item.sellable, false);
});

// ---------------------------------------------------------------------------
// 送样更正
// ---------------------------------------------------------------------------

test('有凭据的送样更正把结论关联回正确批次，改正前后都可复查', () => {
  const records = baseRecords();
  records.lots.push({ id: 'P2', factory: 'mill-a', package: 'outer-X' });
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
    { id: 'I2', box: 'BX2', lot: 'P2', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
  ];
  records.changes = [
    {
      id: 'CH1',
      action: 'sample_correction',
      sample: 'S1',
      lot: 'P2',
      box: 'BX2',
      basis: '柜台交接单、封样照片与送货单一致',
      by: 'officer-1',
    },
  ];
  const result = dispose(records);
  const correction = result.corrections.find(row => row.change === 'CH1');
  assert.ok(correction);
  assert.equal(correction.before.lot, 'P1');
  assert.equal(correction.after.lot, 'P2');
  const i2 = correction.affected_inventory.find(row => row.inventory === 'I2');
  assert.equal(i2.before_affected, false);
  assert.equal(i2.after_affected, true);
  assert.equal(i2.before_sellable, true);
  assert.equal(i2.after_sellable, false);
  const i1 = correction.affected_inventory.find(row => row.inventory === 'I1');
  assert.equal(i1.before_affected, true);
  assert.equal(i1.after_affected, false);
  assert.equal(i1.before_status, ITEM_STATUS.HELD);
  assert.equal(i1.after_status, ITEM_STATUS.SELLABLE);
  assert.equal(itemOf(result, 'I1').sellable, true);
  assert.equal(itemOf(result, 'I2').hold, true);
});

test('没有凭据说明的更正不生效，只留下未生效记录', () => {
  const records = baseRecords();
  records.lots.push({ id: 'P2', factory: 'mill-a', package: 'outer-X' });
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
    { id: 'I2', box: 'BX2', lot: 'P2', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
  ];
  records.changes = [
    { id: 'CH1', action: 'sample_correction', sample: 'S1', lot: 'P2', box: 'BX2' },
  ];
  const result = dispose(records);
  assert.equal(result.audit.rejected_sample_corrections.length, 1);
  assert.equal(result.corrections.length, 0);
  assert.equal(itemOf(result, 'I1').hold, true);
  assert.equal(itemOf(result, 'I2').hold, false);
});

test('归批更正会复查改正前后的处理', () => {
  const records = baseRecords();
  records.lots.push({ id: 'P2', factory: 'mill-a', package: 'outer-X' });
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
    { id: 'I2', box: 'BX2', lot: 'P2', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
  ];
  records.changes = [
    {
      id: 'CH1',
      action: 'report_correction',
      report: 'R1',
      lot: 'P2',
      box: 'BX2',
      basis: '实验室留样编号与送样单重新核对',
      by: 'officer-2',
    },
  ];
  const result = dispose(records);
  const caseView = caseOf(result, 'C1');
  const report = caseView.reports.find(row => row.report === 'R1');
  assert.equal(report.lot, 'P2');
  assert.equal(report.correction_history.length, 1);
  assert.equal(report.correction_history[0].before.lot, 'P1');
  assert.equal(report.correction_history[0].after.lot, 'P2');
});

// ---------------------------------------------------------------------------
// 工厂复核申请
// ---------------------------------------------------------------------------

test('工厂收到初查结论后可申请复核', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.review_requests = [
    { id: 'RR1', case: 'C1', lot: 'P1', factory: 'mill-a', requested_by: 'mill-a', basis: '初查不合格，申请复核' },
    { id: 'RR2', case: 'C1', lot: 'P1', factory: 'mill-b', requested_by: 'mill-b', basis: '非本厂批次' },
  ];
  const result = dispose(records);
  const accepted = result.review_requests.find(row => row.request === 'RR1');
  const rejected = result.review_requests.find(row => row.request === 'RR2');
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.routed_to, 'quality_lead');
  assert.equal(rejected.status, 'rejected');
  assert.match(rejected.reason, /工厂/);
});

test('没有初查结论的案卷不能申请复核', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'unconfirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.review_requests = [
    { id: 'RR1', case: 'C1', lot: 'P1', factory: 'mill-a', requested_by: 'mill-a' },
  ];
  const result = dispose(records);
  assert.equal(result.review_requests[0].status, 'rejected');
});

// ---------------------------------------------------------------------------
// 命令执行
// ---------------------------------------------------------------------------

test('命令按箱或批次执行，可确认部分在库、部分退仓、部分售出', () => {
  const records = baseRecords();
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
    { id: 'I2', box: 'BX2', lot: 'P1', place: 'W1', quantity: 3, state: 'received', buyer: null },
    { id: 'I3', box: 'BX3', lot: 'P1', place: 'shop-a', quantity: 1, state: 'sold', buyer: 'u7' },
  ];
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.orders = [
    { id: 'O1', case: 'C1', target_kind: 'lot', target_id: 'P1', issued_by: 'officer-1' },
  ];
  records.changes = [
    { id: 'CH1', action: 'order_execute', order: 'O1', inventory: 'I1', by: 'clerk-1' },
  ];
  const result = dispose(records);
  const order = result.orders[0];
  assert.equal(order.status, 'partially_executed');
  assert.equal(order.active, true);
  assert.equal(order.targets.length, 3);
  const sold = order.targets.find(row => row.inventory === 'I3');
  assert.match(sold.reason, /通知/);
});

test('更正导致暂扣缩小后，无效命令停止流转，已隔离部分按有效证据继续扣留', () => {
  const records = baseRecords();
  records.lots.push({ id: 'P2', factory: 'mill-a', package: 'outer-X' });
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
    { id: 'I2', box: 'BX2', lot: 'P2', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
  ];
  records.orders = [
    { id: 'O1', case: 'C1', target_kind: 'box', target_id: 'BX2', issued_by: 'officer-1' },
  ];
  // 一份更正把 R1 从 P2 关联回 P1，使 BX2 不再属于有效暂扣范围。
  records.changes = [
    {
      id: 'CH1',
      action: 'report_correction',
      report: 'R1',
      lot: 'P1',
      box: 'BX1',
      basis: '实验室留样编号与送样单重新核对',
      by: 'officer-2',
    },
    { id: 'CH2', action: 'case_scope', case: 'C1', lot: 'P2', box: 'BX2', remove: true },
  ];
  const result = dispose(records);
  const order = result.orders.find(row => row.order === 'O1');
  assert.equal(order.active, false);
  assert.equal(order.status, 'stopped');
  assert.match(order.reason, /不在暂扣范围|停止流转/);
  const kept = itemOf(result, 'I1');
  assert.equal(kept.hold, true);
  const cleared = itemOf(result, 'I2');
  assert.equal(cleared.hold, false);
  assert.equal(cleared.sellable, true);
});

test('更正缩小范围后，原命令指向已获准的货时不再执行', () => {
  const records = baseRecords();
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
  ];
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'pass' },
  ];
  records.orders = [
    { id: 'O1', case: 'C1', target_kind: 'box', target_id: 'BX1', issued_by: 'officer-1' },
  ];
  const result = dispose(records);
  assert.equal(result.orders[0].active, false);
  assert.match(result.orders[0].reason, /获准/);
  assert.equal(itemOf(result, 'I1').status, ITEM_STATUS.RELEASED);
});

test('执行登记缺少负责人员不生效', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.orders = [
    { id: 'O1', case: 'C1', target_kind: 'box', target_id: 'BX1', issued_by: 'officer-1' },
  ];
  records.changes = [{ id: 'CH1', action: 'order_execute', order: 'O1', inventory: 'I1' }];
  const result = dispose(records);
  assert.equal(result.orders[0].status, 'executable');
  assert.equal(result.orders[0].executions[0].applied, false);
});

// ---------------------------------------------------------------------------
// 通知与顾客查询
// ---------------------------------------------------------------------------

test('已购顾客通知与实际响应由负责人员登记', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 1, state: 'sold', buyer: 'u1' },
  ];
  records.notifications = [
    { id: 'N0', inventory: 'I1', buyer: 'u1', registered_by: 'clerk-1', notified: true, response: '已来店退换' },
  ];
  const result = dispose(records);
  const notice = result.notifications[0];
  assert.equal(notice.required, true);
  assert.equal(notice.registered, true);
  assert.equal(notice.status, 'responded');
  assert.equal(notice.response, '已来店退换');
  assert.equal(notice.registered_by, 'clerk-1');
});

test('缺少负责人员的通知登记不生效', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 1, state: 'sold', buyer: 'u1' },
  ];
  records.changes = [
    { id: 'CH1', action: 'customer_notice', inventory: 'I1', notified: true },
  ];
  const result = dispose(records);
  assert.equal(result.notifications[0].status, 'unregistered');
  assert.equal(result.audit.notice_log[0].applied, false);
});

test('顾客查询只返回自己购买批次', () => {
  const records = baseRecords();
  records.lots.push({ id: 'P2', factory: 'mill-a', package: 'outer-X' });
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 1, state: 'sold', buyer: 'u1' },
    { id: 'I2', box: 'BX2', lot: 'P2', place: 'shop-a', quantity: 1, state: 'sold', buyer: 'u2' },
  ];
  const result = dispose(records);
  const query = customerQuery(result, 'u1');
  assert.equal(query.purchases.length, 1);
  assert.equal(query.purchases[0].batch, 'P1');
  assert.equal(query.purchases[0].conclusion, '已确认问题');
  assert.ok(query.purchases[0].next_step);
  const other = customerQuery(result, 'u2');
  assert.equal(other.purchases[0].batch, 'P2');
  assert.equal(other.purchases[0].conclusion, '无相关处置');
});

test('只有交接待核的结论时整案显示待核且不公布确认问题', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    { id: 'S2', case: 'C1', kind: 'counter', seal_rev: 2, handoff: 'unconfirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S2', indicator: 'x1', finding: 'fail' },
  ];
  const result = dispose(records);
  const caseView = caseOf(result, 'C1');
  assert.equal(caseView.conclusion.status, CASE_STATUS.PENDING_HANDOFF);
  assert.equal(caseView.conclusion.hold, true);
  assert.equal(caseView.conclusion.confirmed_problem, false);
  assert.equal(caseView.store_view.headline, '待核');
  assert.equal(caseView.store_view.publish_confirmed_problem, false);
});

test('已确认不合格与交接待核并存的案卷分别标明', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    { id: 'S2', case: 'C1', kind: 'counter', seal_rev: 2, handoff: 'unconfirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
    { id: 'R2', lab: 'lab-b', sample: 'S2', indicator: 'x2', finding: 'fail' },
  ];
  const result = dispose(records);
  const caseView = caseOf(result, 'C1');
  assert.equal(caseView.conclusion.status, CASE_STATUS.FAIL_PENDING);
  assert.deepEqual(caseView.conclusion.pending_reports, ['R2']);
  assert.equal(caseView.conclusion.confirmed_problem, true);
  assert.equal(caseView.store_view.headline, '已确认问题，另有样品待核');
  assert.equal(caseView.conclusion.hold, true);
});

test('同机构相反回执记录为未受理，不抹掉已确认不合格', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    { id: 'S2', case: 'C1', kind: 'counter', seal_rev: 2, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
    { id: 'R2', lab: 'lab-a', sample: 'S2', indicator: 'x1', finding: 'pass' },
  ];
  const result = dispose(records);
  assert.equal(result.quality_lead.length, 0);
  assert.equal(result.rejected_conflicts.length, 1);
  assert.equal(caseOf(result, 'C1').conclusion.confirmed_problem, true);
});

test('顾客查询看不到工厂、实验室和库存位置', () => {
  const result = fixtureDisposed();
  const query = customerQuery(result, 'u9');
  const text = JSON.stringify(query);
  assert.ok(!text.includes('mill-a'));
  assert.ok(!text.includes('lab-a'));
  assert.ok(!text.includes('shop-b'));
  assert.ok(!text.includes('van-b'));
});

test('门店处理进度与通知需求由负责人员登记', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 1, state: 'sold', buyer: 'u1' },
  ];
  records.changes = [
    {
      id: 'CH1',
      action: 'case_progress',
      case: 'C1',
      stage: 'isolated',
      notice_needed: true,
      by: 'clerk-1',
      at: '2026-11-29T09:00:00Z',
    },
    { id: 'CH2', action: 'case_progress', case: 'C1', stage: 'notified' },
  ];
  const result = dispose(records);
  const progress = caseOf(result, 'C1').progress;
  assert.equal(progress.registered, true);
  assert.deepEqual(progress.stages, [{ stage: 'isolated', by: 'clerk-1', at: '2026-11-29T09:00:00Z' }]);
  assert.equal(progress.last_registered_by, 'clerk-1');
  assert.equal(progress.notice_needed, true);
  assert.equal(result.audit.progress_log.length, 2);
  assert.equal(result.audit.progress_log[1].applied, false);
});

// ---------------------------------------------------------------------------
// 值班与复核视图
// ---------------------------------------------------------------------------

test('库存值班能查清可售、待核与已执行的依据', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
  ];
  records.orders = [
    { id: 'O1', case: 'C1', target_kind: 'box', target_id: 'BX1', issued_by: 'officer-1' },
  ];
  records.changes = [
    { id: 'CH1', action: 'order_execute', order: 'O1', inventory: 'I1', by: 'clerk-1' },
  ];
  const result = dispose(records);
  const stock = stockView(result);
  assert.equal(stock.held.length, 1);
  assert.equal(stock.held[0].inventory, 'I1');
  assert.ok(stock.held[0].basis.length > 0);
  const review = reviewView(result);
  assert.equal(review.executed_orders.length, 1);
  assert.equal(review.active_orders.length, 1);
});

test('复核视图标出待核报告与未受理争议', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    { id: 'S2', case: 'C1', kind: 'counter', seal_rev: 2, handoff: 'unconfirmed' },
    { id: 'S3', case: 'C1', kind: 'retained', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
    { id: 'R2', lab: 'lab-a', sample: 'S3', indicator: 'x1', finding: 'pass' },
    { id: 'R3', lab: 'lab-b', sample: 'S2', indicator: 'x1', finding: 'fail' },
  ];
  const result = dispose(records);
  const review = reviewView(result);
  assert.equal(review.pending_verification.length, 1);
  assert.deepEqual(review.pending_verification[0].pending_reports, ['R3']);
  assert.equal(review.rejected_conflicts.length, 1);
  assert.deepEqual(review.rejected_conflicts[0].failed_checks, ['independent_labs']);
});

// ---------------------------------------------------------------------------
// 范围收缩与解除
// ---------------------------------------------------------------------------

test('范围收缩后已隔离的一部分能真正获准恢复，另一部分按有效证据继续扣留', () => {
  const records = baseRecords();
  records.lots.push({ id: 'P2', factory: 'mill-a', package: 'outer-X' });
  records.inventory = [
    { id: 'I1', box: 'BX1', lot: 'P1', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
    { id: 'I2', box: 'BX2', lot: 'P2', place: 'shop-a', quantity: 5, state: 'on_hand', buyer: null },
  ];
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
    { id: 'S2', case: 'C2', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'fail' },
    { id: 'R2', lab: 'lab-b', sample: 'S2', indicator: 'x1', finding: 'pass' },
  ];
  records.cases.push({ id: 'C2', shop: 'shop-a', reported_lot: 'P2', box: 'BX2' });
  // C1 明确收缩掉 P2/BX2；C2 已获准，所以 BX2 的货恢复。
  records.changes = [
    { id: 'CH1', action: 'case_scope', case: 'C1', lot: 'P2', box: 'BX2' },
    { id: 'CH2', action: 'case_scope', case: 'C1', lot: 'P2', box: 'BX2', remove: true },
  ];
  const result = dispose(records);
  assert.equal(caseOf(result, 'C1').conclusion.hold, true);
  assert.equal(caseOf(result, 'C2').conclusion.hold, false);
  // I2 只由 C1 的明确范围带上，收缩后由 C2 的获准解除。
  assert.equal(itemOf(result, 'I2').sellable, true);
  // I1 由 C1 自己的确认不合格继续扣留。
  assert.equal(itemOf(result, 'I1').hold, true);
});

test('确实获准时原隔离部分恢复可售', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: 'pass' },
  ];
  const result = dispose(records);
  const item = itemOf(result, 'I1');
  assert.equal(item.status, ITEM_STATUS.RELEASED);
  assert.equal(item.sellable, true);
  assert.equal(caseOf(result, 'C1').conclusion.hold, false);
});

test('空缺指标不会让库存自动放行', () => {
  const records = baseRecords();
  records.samples = [
    { id: 'S1', case: 'C1', kind: 'original', seal_rev: 1, handoff: 'confirmed' },
  ];
  records.lab_reports = [
    { id: 'R1', lab: 'lab-a', sample: 'S1', indicator: 'x1', finding: null },
  ];
  const result = dispose(records);
  assert.equal(caseOf(result, 'C1').conclusion.status, CASE_STATUS.INCONCLUSIVE);
  assert.equal(itemOf(result, 'I1').hold, true);
  assert.equal(itemOf(result, 'I1').sellable, false);
});

test('服务对原始交换资料无副作用', () => {
  const records = clone(fixture);
  const snapshot = JSON.stringify(records);
  dispose(records);
  assert.equal(JSON.stringify(records), snapshot);
});

test('同一处置可重复运行且结果稳定', () => {
  const once = dispose(clone(fixture));
  const twice = dispose(clone(fixture));
  assert.deepEqual(once, twice);
});
