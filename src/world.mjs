import { indexById } from './records.mjs';
import {
  handoffHistory,
  sampleHandoff,
  sampleSealRevision,
} from './seals.mjs';

export const SAMPLE_CORRECTION_ACTIONS = new Set([
  'sample_correction',
  'sample_relink',
  'delivery_correction',
]);

export const REPORT_CORRECTION_ACTIONS = new Set([
  'report_correction',
  'conclusion_relink',
  'report_relink',
]);

export const STOCK_RECEIVE_ACTIONS = new Set([
  'stock_received',
  'return_received',
  'inventory_return',
  'stock_returned',
]);

export const STOCK_SALE_ACTIONS = new Set(['sale', 'stock_sold', 'sold']);

export const STOCK_UPDATE_ACTIONS = new Set([
  'stock_update',
  'inventory_update',
  'stock_move',
  'stock_transfer',
]);

export const SUBPACKAGE_ACTIONS = new Set(['subpackage', 'split_box']);

export const NOTICE_ACTIONS = new Set([
  'customer_notice',
  'notice_register',
  'notice_response',
]);

export const ORDER_EXECUTE_ACTIONS = new Set([
  'order_execute',
  'order_execution',
  'hold_execute',
]);

export const CASE_PROGRESS_ACTIONS = new Set([
  'case_progress',
  'store_progress',
  'progress_register',
]);

/**
 * 可复查的凭据。送样更正、归批更正与通知登记都必须附上凭据说明；
 * 没有说明的只登记为未生效，不改动任何结论或处置。
 */
export function correctionBasis(change) {
  const raw = change.basis ?? change.evidence ?? change.reason;
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
  if (raw && typeof raw === 'object' && Object.keys(raw).length > 0) return raw;
  return null;
}

export function registeredBy(row) {
  const raw = row.by ?? row.operator ?? row.registered_by ?? row.staff;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

/**
 * 把交换资料还原成一宗可计算的案卷世界。原始记录一律不改写：
 * 所有更正都以可追溯的修订链追加，改正前后都能复查。
 *
 * applyCorrections=false 时只保留原始关联，用于生成“改正前”的对照。
 */
export function buildWorld(records, { applyCorrections = true } = {}) {
  const lots = indexById(records.lots, '批次');
  const cases = indexById(records.cases, '案件');
  const changes = records.changes;
  const changesById = indexById(changes, '更正');

  const samples = new Map();
  for (const sample of records.samples) {
    const caseRow = cases.get(sample.case);
    samples.set(sample.id, {
      ...sample,
      effective_case: sample.case ?? null,
      effective_lot: sample.lot ?? caseRow?.reported_lot ?? null,
      effective_box: sample.box ?? caseRow?.box ?? null,
      seal_rev: sampleSealRevision(sample, changes),
      handoff: sampleHandoff(sample, changes),
      handoff_history: handoffHistory(sample, changes),
      corrections: [],
      rejected_corrections: [],
    });
  }

  if (applyCorrections) {
    for (const change of changes) {
      if (!SAMPLE_CORRECTION_ACTIONS.has(change.action) || !change.sample) continue;
      const sample = samples.get(change.sample);
      if (!sample) continue;
      const basis = correctionBasis(change);
      const before = sampleLinks(sample);
      const targets = [change.case, change.lot, change.box].filter(Boolean);
      if (!basis || targets.length === 0) {
        sample.rejected_corrections.push({
          change: change.id,
          reason: !basis
            ? '送样更正缺少可复查凭据说明，未生效'
            : '送样更正未指明新的案卷或批次，未生效',
        });
        continue;
      }
      if (change.case) sample.effective_case = change.case;
      if (change.lot) sample.effective_lot = change.lot;
      if (change.box) sample.effective_box = change.box;
      sample.corrections.push({
        change: change.id,
        basis,
        by: registeredBy(change),
        before,
        after: sampleLinks(sample),
      });
    }
  }

  const reports = new Map();
  for (const report of records.lab_reports) {
    const sample = samples.get(report.sample);
    reports.set(report.id, {
      ...report,
      effective_sample: sample?.id ?? report.sample ?? null,
      effective_case: sample?.effective_case ?? report.case ?? null,
      effective_lot: sample?.effective_lot ?? report.lot ?? null,
      effective_box: sample?.effective_box ?? report.box ?? null,
      corrections: [],
      rejected_corrections: [],
      superseded_by: null,
    });
  }

  if (applyCorrections) {
    for (const change of changes) {
      if (!REPORT_CORRECTION_ACTIONS.has(change.action) || !change.report) continue;
      const report = reports.get(change.report);
      if (!report) continue;
      const basis = correctionBasis(change);
      const before = reportLinks(report);
      const targets = [change.sample, change.case, change.lot, change.box].filter(Boolean);
      if (!basis || targets.length === 0) {
        report.rejected_corrections.push({
          change: change.id,
          reason: !basis
            ? '结论归批更正缺少可复查凭据说明，未生效'
            : '结论归批更正未指明新的案卷、样品或批次，未生效',
        });
        continue;
      }
      if (change.sample) {
        const sample = samples.get(change.sample);
        report.effective_sample = change.sample;
        report.effective_case =
          change.case ?? sample?.effective_case ?? report.effective_case;
        report.effective_lot =
          change.lot ?? sample?.effective_lot ?? report.effective_lot;
        report.effective_box =
          change.box ?? sample?.effective_box ?? report.effective_box;
      } else {
        if (change.case) report.effective_case = change.case;
        if (change.lot) report.effective_lot = change.lot;
        if (change.box) report.effective_box = change.box;
      }
      report.corrections.push({
        change: change.id,
        basis,
        by: registeredBy(change),
        before,
        after: reportLinks(report),
      });
    }
  }

  for (const change of changes) {
    if (!change.supersedes) continue;
    const previous = reports.get(change.supersedes);
    if (previous) previous.superseded_by = change.report ?? change.id;
  }

  const inventory = new Map();
  for (const item of records.inventory) {
    inventory.set(item.id, {
      ...item,
      original_place: item.place,
      original_state: item.state,
      effective_place: item.place,
      effective_state: item.state,
      effective_buyer: item.buyer ?? null,
      received_warehouse: null,
      revisions: [],
    });
  }

  for (const change of changes) {
    if (!change.inventory) continue;
    const item = inventory.get(change.inventory);
    if (!item) continue;
    const before = stockLinks(item);
    if (STOCK_RECEIVE_ACTIONS.has(change.action)) {
      item.effective_place = change.warehouse ?? item.effective_place;
      item.effective_state = change.action === 'stock_returned' ? 'returned' : 'received';
      item.received_warehouse = change.warehouse ?? item.effective_place;
    } else if (STOCK_SALE_ACTIONS.has(change.action)) {
      item.effective_state = 'sold';
      if (change.buyer !== undefined) item.effective_buyer = change.buyer;
      if (change.place) item.effective_place = change.place;
    } else if (STOCK_UPDATE_ACTIONS.has(change.action)) {
      if (change.state) item.effective_state = change.state;
      if (change.place) item.effective_place = change.place;
      if (change.warehouse) item.effective_place = change.warehouse;
      if (change.buyer !== undefined) item.effective_buyer = change.buyer;
    } else {
      continue;
    }
    item.revisions.push({
      change: change.id,
      action: change.action,
      basis: change.basis ?? null,
      before,
      after: stockLinks(item),
    });
  }

  const orders = new Map();
  for (const order of records.orders ?? []) {
    orders.set(order.id, {
      ...order,
      executions: [],
    });
  }
  for (const change of changes) {
    if (!ORDER_EXECUTE_ACTIONS.has(change.action) || !change.order) continue;
    const order = orders.get(change.order);
    if (!order) continue;
    const by = registeredBy(change);
    order.executions.push({
      change: change.id,
      inventory: change.inventory ?? null,
      box: change.box ?? order.box ?? null,
      lot: change.lot ?? order.lot ?? null,
      state: change.state ?? change.result ?? null,
      quantity: change.quantity ?? null,
      by,
      at: change.at ?? null,
      applied: Boolean(by),
      reason: by ? null : '执行登记缺少负责人员，未生效',
    });
  }

  const notices = new Map();
  for (const row of records.notifications ?? []) {
    const key = row.inventory ?? row.id;
    notices.set(key, {
      ...row,
      inventory: key,
      registered_by: registeredBy(row),
      notified: Boolean(row.notified),
      response: row.response ?? null,
    });
  }
  const noticeLog = [];
  for (const change of changes) {
    if (!NOTICE_ACTIONS.has(change.action) || !change.inventory) continue;
    const item = inventory.get(change.inventory);
    if (!item) continue;
    const by = registeredBy(change);
    const key = change.inventory;
    const current =
      notices.get(key) ?? {
        id: `notice:${key}`,
        inventory: key,
        buyer: item.effective_buyer,
        case: change.case ?? null,
        lot: change.lot ?? item.lot ?? null,
        box: change.box ?? item.box ?? null,
        registered_by: null,
        notified: false,
        response: null,
        next_step: null,
      };
    if (!by) {
      noticeLog.push({
        change: change.id,
        inventory: key,
        applied: false,
        reason: '通知登记缺少负责人员，未生效',
      });
      continue;
    }
    const next = { ...current };
    if (change.buyer) next.buyer = change.buyer;
    if (change.notified !== undefined) next.notified = Boolean(change.notified);
    if (change.response !== undefined) next.response = change.response;
    if (change.next_step) next.next_step = change.next_step;
    next.registered_by = by;
    next.registered_at = change.at ?? change.registered_at ?? null;
    notices.set(key, next);
    noticeLog.push({ change: change.id, inventory: key, applied: true, by });
  }

  const subpackages = changes
    .filter(
      change =>
        SUBPACKAGE_ACTIONS.has(change.action) && change.parent_box && change.box,
    )
    .map(change => ({
      change: change.id,
      parent_box: change.parent_box,
      box: change.box,
      lot: change.lot ?? null,
      basis: change.basis ?? null,
    }));

  const reviewRequests = (records.review_requests ?? []).map(row => ({ ...row }));

  // 门店处理到哪一步、哪一批还需通知、通知实际响应，均由负责人员登记。
  const progressLog = [];
  const plan = new Map();
  for (const change of changes) {
    if (!CASE_PROGRESS_ACTIONS.has(change.action) || !change.case) continue;
    const by = registeredBy(change);
    const entry = {
      change: change.id,
      case: change.case,
      stage: change.stage ?? change.progress ?? null,
      lot: change.lot ?? null,
      box: change.box ?? null,
      notice_needed: change.notice_needed ?? null,
      response: change.response ?? null,
      inventory: change.inventory ?? null,
      by,
      at: change.at ?? null,
      applied: Boolean(by),
      reason: by ? null : '进度登记缺少负责人员，未生效',
    };
    progressLog.push(entry);
    if (!by) continue;
    const key = change.case;
    const current = plan.get(key) ?? { case: key, stages: [] };
    if (entry.stage) current.stages.push({ stage: entry.stage, by, at: entry.at });
    if (entry.notice_needed !== null) current.notice_needed = entry.notice_needed;
    if (entry.response !== null) current.response = entry.response;
    current.last_registered_by = by;
    current.last_registered_at = entry.at;
    plan.set(key, current);
  }

  return {
    records,
    lots,
    cases,
    samples,
    reports,
    inventory,
    changes,
    changesById,
    orders,
    notices,
    noticeLog,
    subpackages,
    reviewRequests,
    progressLog,
    progress: plan,
  };
}

function sampleLinks(sample) {
  return {
    case: sample.effective_case,
    lot: sample.effective_lot,
    box: sample.effective_box,
  };
}

function reportLinks(report) {
  return {
    sample: report.effective_sample,
    case: report.effective_case,
    lot: report.effective_lot,
    box: report.effective_box,
  };
}

function stockLinks(item) {
  return {
    state: item.effective_state,
    place: item.effective_place,
    buyer: item.effective_buyer,
  };
}

export { sampleLinks, reportLinks, stockLinks };
