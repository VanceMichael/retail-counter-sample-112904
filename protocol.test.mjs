import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertRecords,
  loadRecords,
  normalizeRecords,
  validateRecords,
} from './src/index.mjs';
import { baseRecords, clone } from './fixtures.mjs';

test('协议必备类别缺一即报错', () => {
  const records = baseRecords();
  delete records.lots;
  assert.throws(() => normalizeRecords(records), /缺少资料类别：lots/);
});

test('引用不存在的编号会被指出', () => {
  const records = clone(baseRecords());
  records.samples[0].case = 'C9';
  const errors = validateRecords(records);
  assert.ok(errors.some(error => error.includes('samples.case')));
});

test('未知结论不被当作合格或不合格', () => {
  const records = clone(baseRecords());
  records.lab_reports[0].finding = 'maybe';
  const errors = validateRecords(records);
  assert.ok(errors.some(error => error.includes('lab_reports.finding')));
});

test('可选类别缺省时按空表处理', () => {
  const records = normalizeRecords(baseRecords());
  assert.deepEqual(records.orders, []);
  assert.deepEqual(records.notifications, []);
  assert.deepEqual(records.review_requests, []);
  assert.equal(validateRecords(records).length, 0);
});

test('合法资料能通过完整性检查', async () => {
  const records = normalizeRecords(await loadRecords());
  assert.doesNotThrow(() => assertRecords(records));
});

test('每份原始记录都有唯一编号', async () => {
  const records = await loadRecords();
  for (const kind of ['lots', 'cases', 'samples', 'lab_reports', 'inventory', 'changes']) {
    assert.ok(Array.isArray(records[kind]), kind);
    assert.equal(new Set(records[kind].map(row => row.id)).size, records[kind].length, kind);
  }
});
