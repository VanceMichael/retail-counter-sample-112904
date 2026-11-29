import { readFile } from 'node:fs/promises';

/**
 * 抽检交换协议的资料类别。前六类为必备，后三类为现场处置可选，
 * 新门店不提供时按空表处理，不影响既有资料的处置。
 */
export const RECORD_KINDS = [
  'lots',
  'cases',
  'samples',
  'lab_reports',
  'inventory',
  'changes',
];

export const OPTIONAL_KINDS = ['orders', 'notifications', 'review_requests'];

export const SAMPLE_KINDS = ['original', 'counter', 'retained'];

export const FINDINGS = ['pass', 'fail', null];

export async function loadRecords(url = new URL('../records.json', import.meta.url)) {
  return normalizeRecords(JSON.parse(await readFile(url, 'utf8')));
}

/**
 * 只按协议字段读取；未知字段原样保留，便于新门店沿用自有资料，
 * 服务不擅自裁剪原始来件。
 */
export function normalizeRecords(raw) {
  const records = {};
  for (const kind of RECORD_KINDS) {
    const rows = raw[kind];
    if (!Array.isArray(rows)) throw new Error(`缺少资料类别：${kind}`);
    records[kind] = rows.map(row => ({ ...row }));
  }
  for (const kind of OPTIONAL_KINDS) {
    const rows = raw[kind];
    records[kind] = Array.isArray(rows) ? rows.map(row => ({ ...row })) : [];
  }
  return records;
}

export function indexById(rows, label = '记录') {
  const byId = new Map();
  for (const row of rows) {
    if (byId.has(row.id)) throw new Error(`${label}编号重复：${row.id}`);
    byId.set(row.id, row);
  }
  return byId;
}

/**
 * 只检查编号、引用与枚举值。服务不判断任何食品安全标准，
 * 实验室上传什么结论就按什么结论处理。
 */
export function validateRecords(records) {
  const errors = [];
  for (const kind of RECORD_KINDS) {
    if (!Array.isArray(records[kind])) {
      errors.push(`缺少资料类别：${kind}`);
      continue;
    }
    const seen = new Set();
    for (const row of records[kind]) {
      if (typeof row.id !== 'string' || row.id === '') {
        errors.push(`${kind} 存在无编号记录`);
      } else if (seen.has(row.id)) {
        errors.push(`${kind} 编号重复：${row.id}`);
      }
      seen.add(row.id);
    }
  }
  if (errors.length) return errors;

  const ids = Object.fromEntries(
    RECORD_KINDS.map(kind => [kind, new Set(records[kind].map(row => row.id))]),
  );
  const check = (from, field, to) => {
    for (const row of records[from] ?? []) {
      const value = row[field];
      if (value === null || value === undefined) continue;
      if (!ids[to].has(value)) errors.push(`${from}.${field} 引用不存在：${value}`);
    }
  };

  check('cases', 'reported_lot', 'lots');
  check('samples', 'case', 'cases');
  check('inventory', 'lot', 'lots');

  for (const sample of records.samples) {
    if (sample.kind && !SAMPLE_KINDS.includes(sample.kind)) {
      errors.push(`samples.kind 未知：${sample.id} ${sample.kind}`);
    }
    if (!Number.isInteger(sample.seal_rev) || sample.seal_rev < 1) {
      errors.push(`samples.seal_rev 应为正整数：${sample.id}`);
    }
    if (sample.handoff !== 'confirmed' && sample.handoff !== 'unconfirmed') {
      errors.push(`samples.handoff 未知：${sample.id} ${sample.handoff}`);
    }
  }

  for (const report of records.lab_reports) {
    if (!FINDINGS.includes(report.finding)) {
      errors.push(`lab_reports.finding 未知：${report.id} ${report.finding}`);
    }
    if (typeof report.indicator !== 'string' || report.indicator === '') {
      errors.push(`lab_reports.indicator 应为非空编号：${report.id}`);
    }
  }

  for (const change of records.changes) {
    for (const [field, target] of [
      ['sample', 'samples'],
      ['case', 'cases'],
      ['lot', 'lots'],
      ['inventory', 'inventory'],
      ['report', 'lab_reports'],
      ['supersedes', 'lab_reports'],
    ]) {
      const value = change[field];
      if (value === null || value === undefined) continue;
      if (!ids[target].has(value)) {
        errors.push(`changes.${field} 引用不存在：${change.id} ${value}`);
      }
    }
  }

  for (const order of records.orders ?? []) {
    if (order.case && !ids.cases.has(order.case)) {
      errors.push(`orders.case 引用不存在：${order.id} ${order.case}`);
    }
    if (order.inventory && !ids.inventory.has(order.inventory)) {
      errors.push(`orders.inventory 引用不存在：${order.id} ${order.inventory}`);
    }
  }

  for (const notice of records.notifications ?? []) {
    if (notice.inventory && !ids.inventory.has(notice.inventory)) {
      errors.push(`notifications.inventory 引用不存在：${notice.id} ${notice.inventory}`);
    }
  }

  for (const request of records.review_requests ?? []) {
    if (request.case && !ids.cases.has(request.case)) {
      errors.push(`review_requests.case 引用不存在：${request.id} ${request.case}`);
    }
    if (request.lot && !ids.lots.has(request.lot)) {
      errors.push(`review_requests.lot 引用不存在：${request.id} ${request.lot}`);
    }
  }

  return errors;
}

export function assertRecords(records) {
  const errors = validateRecords(records);
  if (errors.length) throw new Error(`交换资料不完整：\n${errors.join('\n')}`);
  return records;
}
