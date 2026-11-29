import {
  CASE_STATUS,
  OUTCOME,
  analyseConflicts,
  caseConclusion,
  evaluateAllReports,
} from './lab.mjs';
import {
  EVIDENCE,
  EVIDENCE_WEIGHT,
  buildScopes,
  classifyEvidence,
  evidenceBasis,
  isSubsetScope,
} from './scope.mjs';
import { buildWorld } from './world.mjs';

/**
 * 库存实物的处置状态。
 * - held / held_insufficient：在库且被暂扣（后者表示证据不足，单独标明）
 * - released：原隔离部分在案件真正获准后恢复
 * - sellable / clear_other_lot：在库可售（后者表示同箱另有暂扣批次，
 *   但本货批次已能分明，不陪同搁置）
 * - in_transit：在途，卖方已点出库不等于可售
 * - warehouse_pending：退货到仓点，到仓不等于可售
 * - sold：已售出，不能实物隔离，转为已购顾客通知
 */
export const ITEM_STATUS = {
  HELD: 'held',
  HELD_INSUFFICIENT: 'held_insufficient',
  RELEASED: 'released',
  SELLABLE: 'sellable',
  CLEAR_OTHER_LOT: 'clear_other_lot',
  IN_TRANSIT: 'in_transit',
  WAREHOUSE_PENDING: 'warehouse_pending',
  SOLD: 'sold',
  UNKNOWN: 'unknown',
};

const HOLDING_STATUSES = new Set([
  ITEM_STATUS.HELD,
  ITEM_STATUS.HELD_INSUFFICIENT,
  ITEM_STATUS.WAREHOUSE_PENDING,
]);

// 门店能实体执行的只有仍在库、可隔离的货；已退仓、在途与已售的货
// 不占门店隔离动作，但也不会因此变成可售。
const STORE_EXECUTABLE_STATUSES = new Set([
  ITEM_STATUS.HELD,
  ITEM_STATUS.HELD_INSUFFICIENT,
]);

const NOTICE_CASE_STATUSES = new Set([
  CASE_STATUS.FAIL,
  CASE_STATUS.FAIL_PENDING,
  CASE_STATUS.REVIEW,
  CASE_STATUS.PENDING_HANDOFF,
]);

const CASE_PRIORITY = {
  [CASE_STATUS.FAIL]: 8,
  [CASE_STATUS.FAIL_PENDING]: 7,
  [CASE_STATUS.REVIEW]: 6,
  [CASE_STATUS.PENDING_HANDOFF]: 4,
  [CASE_STATUS.INCONCLUSIVE]: 3,
  [CASE_STATUS.NO_CONCLUSION]: 2,
  [CASE_STATUS.PASS]: 1,
};

/**
 * 核心分析管线。`applyCorrections=false` 时忽略送样/归批更正，
 * 用于生成“改正前”的处理对照。
 */
export function analyse(records, { applyCorrections = true } = {}) {
  const world = buildWorld(records, { applyCorrections });
  const reports = evaluateAllReports(world);
  const conflicts = analyseConflicts(reports);
  const scopes = buildScopes(world, reports);
  const conclusions = new Map(
    [...world.cases.keys()].map(caseId => [
      caseId,
      caseConclusion(reports, conflicts, caseId),
    ]),
  );
  return { world, reports, conflicts, scopes, conclusions };
}

function disposeItems(core) {
  const items = [...core.world.inventory.values()].map(item => disposeItem(core, item));
  return new Map(items.map(item => [item.inventory, item]));
}

/**
 * 一次处置：原始封样、实验室复核与柜台下一步合在同一个结果里。
 * 服务不自算食品安全标准，只用实验室已上传的结论。
 */
export function dispose(rawRecords) {
  const core = analyse(rawRecords, { applyCorrections: true });
  const items = disposeItems(core);
  const itemList = [...items.values()];

  for (const item of itemList) {
    item.notification = notificationFor(item, core.world);
  }
  const notifications = itemList
    .filter(item => item.notification.required || item.notification.recorded)
    .map(item => item.notification);

  const orders = [...core.world.orders.values()].map(order =>
    disposeOrder(order, core, items),
  );

  const cases = [...core.world.cases.keys()].map(caseId =>
    buildCaseView(core, caseId, items),
  );

  const qualityLead = core.conflicts.eligible.map(conflict => ({
    ...conflict,
    routed_to: 'quality_lead',
    basis: '同一案的有效样品、独立机构、同一非空指标',
  }));
  const rejectedConflicts = core.conflicts.ineligible.map(conflict => ({
    ...conflict,
    routed_to: null,
    failed_checks: Object.entries(conflict.checks)
      .filter(([, ok]) => !ok)
      .map(([name]) => name),
  }));

  const reviewRequests = core.world.reviewRequests.map(row =>
    reviewRequest(row, core),
  );

  const corrections = collectCorrections(rawRecords, core, items);

  return {
    cases,
    inventory: itemList,
    orders,
    notifications,
    quality_lead: qualityLead,
    rejected_conflicts: rejectedConflicts,
    review_requests: reviewRequests,
    corrections,
    audit: buildAudit(core),
  };
}

/**
 * 单条库存的处置。
 *
 * 关键边界：
 * - 批次在范围内、货已分箱/退仓/混柜到别处：沿批次继续扣留（LOT）。
 * - 只有箱在范围内、批次不明：扣留但单独标为证据不足（BOX_ONLY）。
 * - 箱在范围内、批次已明确是另一个未涉案批次：不陪同搁置，可售。
 * - 在途或退货到仓：不因卖方已点出库就判可售。
 * - 只有案件真正获准（case pass）且没有其它案卷仍扣留时才解除。
 */
export function disposeItem(core, item) {
  const { world, scopes, conclusions } = core;
  const effects = [];
  let boxInSomeScope = false;

  for (const [caseId, scope] of scopes) {
    if (scope.box_ids.includes(item.box)) boxInSomeScope = true;
    const evidence = classifyEvidence(world, item, scope);
    if (evidence === EVIDENCE.NONE) continue;
    const conclusion = conclusions.get(caseId);
    effects.push({
      case: caseId,
      case_status: conclusion.status,
      hold: conclusion.hold,
      confirmed_problem: conclusion.confirmed_problem,
      evidence,
      basis: evidenceBasis(item, scope, evidence),
      reason: evidenceReason(evidence),
    });
  }

  const physical = physicalState(item.effective_state);
  const holding = effects.filter(effect => effect.hold);
  const clearing = effects.filter(effect => !effect.hold);
  const holdingEvidence = strongestEvidence(holding);
  const distinguishable =
    boxInSomeScope &&
    effects.length === 0 &&
    Boolean(item.lot) &&
    world.lots.has(item.lot);

  const base = {
    inventory: item.id,
    box: item.box,
    lot: item.lot,
    place: item.effective_place,
    original_place: item.original_place,
    state: item.effective_state,
    original_state: item.original_state,
    received_warehouse: item.received_warehouse,
    quantity: item.quantity,
    buyer: item.effective_buyer,
    sold: physical === 'sold',
    effects,
    distinguishable,
    revisions: item.revisions,
  };

  if (holding.length > 0) {
    const cases = [...new Set(holding.map(effect => effect.case))].sort();
    if (physical === 'sold') {
      return {
        ...base,
        status: ITEM_STATUS.SOLD,
        hold: false,
        hold_required: true,
        sellable: false,
        evidence: holdingEvidence,
        cases,
        reason: '已售出，不能实物隔离；须按有效批次通知已购顾客',
        next_step: '登记并向已购顾客发出通知，保留处置记录。',
      };
    }
    if (physical === 'in_transit') {
      return {
        ...base,
        status: ITEM_STATUS.IN_TRANSIT,
        hold: false,
        hold_required: true,
        sellable: false,
        evidence: holdingEvidence,
        cases,
        reason: '在途，卖方已点出库不等于可售；到仓点后继续扣留',
        next_step: '到仓点复核到货并继续隔离，不得转为可售。',
      };
    }
    if (physical === 'warehouse') {
      return {
        ...base,
        status: ITEM_STATUS.WAREHOUSE_PENDING,
        hold: true,
        hold_required: true,
        sellable: false,
        evidence: holdingEvidence,
        cases,
        reason: '退货已到仓点，仍按有效批次扣留；到仓不产生可售结论',
        next_step: '在仓点继续隔离，待案件真正获准后再复核可售。',
      };
    }
    if (physical === 'on_hand') {
      const insufficient = holdingEvidence === EVIDENCE.BOX_ONLY;
      return {
        ...base,
        status: insufficient ? ITEM_STATUS.HELD_INSUFFICIENT : ITEM_STATUS.HELD,
        hold: true,
        hold_required: true,
        sellable: false,
        evidence: holdingEvidence,
        cases,
        reason: insufficient
          ? '箱在暂扣范围内，但货的批次无法识别，按证据不足单独扣留'
          : '批次或箱的证据指向该货，继续扣留',
        next_step: insufficient
          ? '补查批次标识后再判断是否可售，不随同箱已分明货物放行。'
          : '保持隔离，待案件真正获准后恢复。',
      };
    }
    return {
      ...base,
      status: ITEM_STATUS.UNKNOWN,
      hold: false,
      hold_required: true,
      sellable: false,
      evidence: holdingEvidence,
      cases,
      reason: `无法识别的库存状态：${item.effective_state}，不能视为可售`,
      next_step: '补录库存状态后再处置。',
    };
  }

  if (clearing.length > 0 && physical === 'on_hand') {
    return {
      ...base,
      status: ITEM_STATUS.RELEASED,
      hold: false,
      hold_required: false,
      sellable: true,
      evidence: strongestEvidence(clearing),
      cases: [...new Set(clearing.map(effect => effect.case))].sort(),
      reason: '相关案件已真正获准，原隔离部分恢复可售',
      next_step: '可按门店常规流程恢复销售。',
    };
  }

  if (distinguishable) {
    return {
      ...base,
      status: ITEM_STATUS.CLEAR_OTHER_LOT,
      hold: false,
      hold_required: false,
      sellable: physical === 'on_hand',
      evidence: EVIDENCE.NONE,
      cases: [],
      reason:
        '同箱另有暂扣批次，但本货批次已能明确识别为未涉案批次，不随同搁置',
      next_step:
        physical === 'on_hand' ? '可正常销售，无需随同批暂扣。' : '按所在环节常规处理。',
    };
  }

  if (physical === 'on_hand') {
    return {
      ...base,
      status: ITEM_STATUS.SELLABLE,
      hold: false,
      hold_required: false,
      sellable: true,
      evidence: EVIDENCE.NONE,
      cases: [],
      reason: '无暂扣证据指向该货，在库可售',
      next_step: '可正常销售。',
    };
  }
  if (physical === 'sold') {
    return {
      ...base,
      status: ITEM_STATUS.SOLD,
      hold: false,
      hold_required: false,
      sellable: false,
      evidence: EVIDENCE.NONE,
      cases: [],
      reason: '已售出，无暂扣证据指向该货',
      next_step: '无需处理。',
    };
  }
  if (physical === 'in_transit') {
    return {
      ...base,
      status: ITEM_STATUS.IN_TRANSIT,
      hold: false,
      hold_required: false,
      sellable: false,
      evidence: EVIDENCE.NONE,
      cases: [],
      reason: '在途，卖方已点出库不等于可售',
      next_step: '到仓点复核到货后再判断可售。',
    };
  }
  if (physical === 'warehouse') {
    return {
      ...base,
      status: ITEM_STATUS.WAREHOUSE_PENDING,
      hold: false,
      hold_required: false,
      sellable: false,
      evidence: EVIDENCE.NONE,
      cases: [],
      reason: '退货到仓，卖方已点出库不等于可售',
      next_step: '待仓点确认后另行判断，不因卖方已出库承诺可售。',
    };
  }
  return {
    ...base,
    status: ITEM_STATUS.UNKNOWN,
    hold: false,
    hold_required: false,
    sellable: false,
    evidence: EVIDENCE.NONE,
    cases: [],
    reason: `无法识别的库存状态：${item.effective_state}`,
    next_step: '补录库存状态。',
  };
}

function physicalState(state) {
  if (state === 'sold') return 'sold';
  if (state === 'sent') return 'in_transit';
  if (state === 'received' || state === 'returned') return 'warehouse';
  if (state === 'on_hand') return 'on_hand';
  return 'unknown';
}

function strongestEvidence(effects) {
  return effects.reduce(
    (best, effect) =>
      EVIDENCE_WEIGHT[effect.evidence] > EVIDENCE_WEIGHT[best]
        ? effect.evidence
        : best,
    EVIDENCE.NONE,
  );
}

function evidenceReason(evidence) {
  if (evidence === EVIDENCE.DIRECT) return '批次与箱均在暂扣范围内';
  if (evidence === EVIDENCE.LOT) return '批次在暂扣范围内，货已分箱、退仓或混柜到别处';
  if (evidence === EVIDENCE.BOX_ONLY) return '只有箱在暂扣范围内，批次不明';
  return '无暂扣证据';
}

function disposeOrder(order, core, items) {
  const targetKind =
    order.target_kind ??
    (order.inventory ? 'inventory' : order.box ? 'box' : order.lot ? 'lot' : 'box');
  const targetId =
    order.target_id ??
    (targetKind === 'inventory'
      ? order.inventory
      : targetKind === 'lot'
        ? order.lot
        : order.box);

  const base = {
    order: order.id,
    case: order.case ?? null,
    target_kind: targetKind,
    target_id: targetId ?? null,
    issued_by: order.issued_by ?? order.by ?? null,
    executions: order.executions,
  };

  const scope = order.case ? core.scopes.get(order.case) : null;
  const conclusion = order.case ? core.conclusions.get(order.case) : null;
  if (!scope || !conclusion) {
    return {
      ...base,
      status: 'stopped',
      active: false,
      reason: '命令未关联有效案件，停止流转',
      targets: [],
    };
  }

  const targets = [...items.values()].filter(item =>
    matchesTarget(item, targetKind, targetId),
  );
  const inScope = targets.filter(item =>
    item.effects.some(effect => effect.case === order.case),
  );
  const executedIds = new Set(
    order.executions
      .filter(execution => execution.applied)
      .map(execution => execution.inventory)
      .filter(Boolean),
  );
  const rows = inScope.map(item => ({
    inventory: item.inventory,
    box: item.box,
    lot: item.lot,
    place: item.place,
    quantity: item.quantity,
    status: item.status,
    hold: item.hold,
    sellable: item.sellable,
    executable: STORE_EXECUTABLE_STATUSES.has(item.status),
    executed: executedIds.has(item.inventory),
    reason: executableReason(item),
  }));
  const holdable = rows.filter(row => row.executable);

  if (conclusion.status === CASE_STATUS.PASS) {
    return {
      ...base,
      status: 'stopped',
      active: false,
      reason: '案卷已真正获准，原暂扣命令停止流转',
      targets: rows,
    };
  }
  if (inScope.length === 0) {
    return {
      ...base,
      status: 'stopped',
      active: false,
      reason: '更正后命令指向的批次/箱已不在暂扣范围，命令停止流转',
      targets: [],
    };
  }
  if (holdable.length === 0) {
    return {
      ...base,
      status: 'stopped',
      active: false,
      reason: '命令指向的货已全部售出、在途或退仓，无实物可执行',
      targets: rows,
    };
  }

  const executedCount = holdable.filter(row => row.executed).length;
  const allExecutableDone = executedCount === holdable.length;
  const allTargetsPhysical = holdable.length === inScope.length;
  let status;
  if (allExecutableDone && allTargetsPhysical) status = 'executed';
  else if (allExecutableDone) status = 'partially_executed';
  else if (executedCount > 0) status = 'partially_executed';
  else if (holdable.length < inScope.length) status = 'partially_executable';
  else status = 'executable';

  return {
    ...base,
    status,
    active: true,
    reason: orderReason(status),
    targets: rows,
  };
}

function executableReason(item) {
  if (STORE_EXECUTABLE_STATUSES.has(item.status)) return '可执行实体隔离';
  if (item.status === ITEM_STATUS.SOLD) return '已售出，转已购顾客通知';
  if (item.status === ITEM_STATUS.IN_TRANSIT) return '在途，到仓点后继续隔离';
  if (item.status === ITEM_STATUS.WAREHOUSE_PENDING) return '已退仓到仓点，仓点继续隔离';
  if (item.status === ITEM_STATUS.CLEAR_OTHER_LOT) return '批次已分明，不在暂扣范围';
  return item.reason;
}

function orderReason(status) {
  if (status === 'executed') return '命令已执行，执行依据可复查';
  if (status === 'partially_executed') {
    return '部分目标已执行，其余仍在库、退仓或在途';
  }
  if (status === 'partially_executable') {
    return '部分箱仍在库、部分已退仓或售出，按在库部分执行';
  }
  return '命令可执行';
}

function matchesTarget(item, kind, id) {
  if (!id) return false;
  if (kind === 'inventory') return item.inventory === id;
  if (kind === 'lot') return item.lot === id;
  return item.box === id;
}

function notificationFor(item, world) {
  const notice = world.notices.get(item.inventory) ?? null;
  const risky = item.effects
    .slice()
    .sort((a, b) => CASE_PRIORITY[b.case_status] - CASE_PRIORITY[a.case_status])[0];
  const required = Boolean(
    item.sold && risky && NOTICE_CASE_STATUSES.has(risky.case_status),
  );
  const registered = Boolean(notice?.registered_by);
  const notified = Boolean(notice?.notified);
  const response = notice?.response ?? null;
  const recorded = Boolean(notice);

  let status;
  if (!required) status = recorded ? 'recorded_not_required' : 'not_required';
  else if (!registered) status = 'unregistered';
  else if (!notified) status = 'registered_not_notified';
  else if (!response) status = 'awaiting_response';
  else status = 'responded';

  return {
    inventory: item.inventory,
    box: item.box,
    lot: item.lot,
    case: risky?.case ?? null,
    case_status: risky?.case_status ?? null,
    buyer: item.buyer,
    required,
    recorded,
    registered,
    registered_by: notice?.registered_by ?? null,
    registered_at: notice?.registered_at ?? null,
    notified,
    response,
    status,
    needs_notice: required && (!registered || !notified),
    needs_response: required && notified && !response,
    next_step: notificationNextStep(status),
  };
}

function notificationNextStep(status) {
  if (status === 'not_required') return '无需通知。';
  if (status === 'recorded_not_required') return '已登记；当前结论无需通知。';
  if (status === 'unregistered') return '由负责人员登记通知。';
  if (status === 'registered_not_notified') return '按登记记录通知已购顾客。';
  if (status === 'awaiting_response') return '等待并登记顾客实际响应。';
  return '通知与响应均已登记。';
}

function buildCaseView(core, caseId, items) {
  const { world, reports, conflicts, scopes, conclusions } = core;
  const caseRow = world.cases.get(caseId);
  const conclusion = conclusions.get(caseId);
  const scope = scopes.get(caseId);
  const caseReports = reports.filter(report => report.case === caseId);
  const caseSamples = [...world.samples.values()]
    .filter(sample => sample.effective_case === caseId)
    .map(sample => ({
      sample: sample.id,
      kind: sample.kind,
      seal_rev: sample.seal_rev,
      handoff: sample.handoff,
      handoff_history: sample.handoff_history,
      corrections: sample.corrections,
      rejected_corrections: sample.rejected_corrections,
    }));
  const eligibleConflicts = conflicts.eligible.filter(conflict => conflict.case === caseId);
  const rejectedConflicts = conflicts.ineligible.filter(conflict => conflict.case === caseId);
  const affected = [...items.values()].filter(item =>
    item.effects.some(effect => effect.case === caseId),
  );
  const progress = world.progress.get(caseId) ?? null;
  const notices = affected
    .map(item => item.notification)
    .filter(notice => notice && (notice.required || notice.recorded));

  return {
    case: caseId,
    shop: caseRow.shop,
    reported_lot: caseRow.reported_lot,
    reported_box: caseRow.box,
    conclusion,
    samples: caseSamples,
    reports: caseReports,
    scope,
    quality_lead_handoff: eligibleConflicts,
    rejected_conflicts: rejectedConflicts,
    progress: {
      registered: Boolean(progress),
      stages: progress?.stages ?? [],
      last_registered_by: progress?.last_registered_by ?? null,
      last_registered_at: progress?.last_registered_at ?? null,
      notice_needed: notices.some(notice => notice.needs_notice),
      awaiting_response: notices.some(notice => notice.needs_response),
      notices: notices.map(notice => ({
        inventory: notice.inventory,
        buyer: notice.buyer,
        status: notice.status,
        registered_by: notice.registered_by,
        notified: notice.notified,
        response: notice.response,
      })),
    },
    inventory: affected.map(item => ({
      inventory: item.inventory,
      box: item.box,
      lot: item.lot,
      status: item.status,
      hold: item.hold,
      sellable: item.sellable,
      evidence: item.evidence,
      quantity: item.quantity,
    })),
    store_view: storeCaseView(conclusion, eligibleConflicts, rejectedConflicts),
  };
}

/**
 * 门店视图：只公布能公布的结论。
 * 交接待核的结论显示“待核”，不公布为确认问题；复核中、证据不足同理。
 */
function storeCaseView(conclusion, eligibleConflicts, rejectedConflicts) {
  let headline;
  if (conclusion.status === CASE_STATUS.FAIL) {
    headline = '已确认问题';
  } else if (conclusion.status === CASE_STATUS.FAIL_PENDING) {
    headline = '已确认问题，另有样品待核';
  } else if (conclusion.status === CASE_STATUS.REVIEW) {
    headline = '复核中';
  } else if (conclusion.status === CASE_STATUS.PENDING_HANDOFF) {
    headline = '待核';
  } else if (conclusion.status === CASE_STATUS.PASS) {
    headline = '未发现问题';
  } else if (conclusion.status === CASE_STATUS.INCONCLUSIVE) {
    headline = '待结论';
  } else {
    headline = '处理中';
  }

  // 交接待核的那份报告本身不公布为确认问题；这里只反映
  // 另有已确认不合格的部分。
  const confirmedProblem = conclusion.confirmed_problem === true;

  return {
    headline,
    confirmed_problem: confirmedProblem,
    publish_confirmed_problem: confirmedProblem,
    hold: conclusion.hold,
    pending_reports: conclusion.pending_reports,
    next_step: storeNextStep(conclusion, eligibleConflicts, rejectedConflicts),
  };
}

function storeNextStep(conclusion, eligibleConflicts, rejectedConflicts) {
  if (eligibleConflicts.length > 0) {
    return '复核已按处置约定交质量负责人，门店维持暂扣。';
  }
  if (conclusion.status === CASE_STATUS.FAIL) {
    return '按批次/箱执行暂扣，并由负责人员登记已购顾客通知。';
  }
  if (conclusion.status === CASE_STATUS.FAIL_PENDING) {
    return '已确认部分继续暂扣并公布；另有样品交接待核，单独显示待核，不自动解除。';
  }
  if (conclusion.status === CASE_STATUS.PENDING_HANDOFF) {
    return '样品交接待核，维持暂扣，不自动解除，也不公布为确认问题。';
  }
  if (conclusion.status === CASE_STATUS.PASS) {
    return '暂扣解除，可按常规流程恢复销售。';
  }
  if (rejectedConflicts.length > 0) {
    return '合格与不合格回执不足复核条件，维持暂扣待处理。';
  }
  return '维持暂扣，等待进一步结论。';
}

function reviewRequest(row, core) {
  const base = {
    request: row.id,
    case: row.case ?? null,
    lot: row.lot ?? null,
    box: row.box ?? null,
    factory: row.factory ?? null,
    requested_by: row.requested_by ?? row.factory ?? null,
    basis: row.basis ?? row.reason ?? null,
  };
  const conclusion = row.case ? core.conclusions.get(row.case) : null;
  if (!conclusion) {
    return { ...base, status: 'rejected', reason: '案件不存在或尚无初查结论' };
  }
  const lotId = row.lot ?? lotFromBox(core.world, row.box);
  const lot = lotId ? core.world.lots.get(lotId) : null;
  if (!lot) {
    return { ...base, status: 'rejected', reason: '申请未指向有效批次' };
  }
  if (row.factory && lot.factory !== row.factory) {
    return { ...base, status: 'rejected', reason: '申请工厂与该批次的生产工厂不符' };
  }
  if (
    ![
      CASE_STATUS.FAIL,
      CASE_STATUS.FAIL_PENDING,
      CASE_STATUS.REVIEW,
    ].includes(conclusion.status)
  ) {
    return {
      ...base,
      status: 'rejected',
      reason: `案卷状态为 ${conclusion.status}，不构成可申请复核的初查结论`,
    };
  }
  return {
    ...base,
    status: 'accepted',
    routed_to: 'quality_lead',
    reason: '初查结论成立，工厂可申请复核，交质量负责人按处置约定处理',
  };
}

function lotFromBox(world, box) {
  if (!box) return null;
  for (const item of world.inventory.values()) {
    if (item.box === box) return item.lot;
  }
  return null;
}

function collectCorrections(records, core, items) {
  const hasCorrections =
    [...core.world.samples.values()].some(sample => sample.corrections.length) ||
    [...core.world.reports.values()].some(report => report.corrections.length);
  const before = hasCorrections
    ? analyse(records, { applyCorrections: false })
    : null;
  const beforeItems = before ? disposeItems(before) : null;

  const rows = [];
  for (const sample of core.world.samples.values()) {
    for (const correction of sample.corrections) {
      rows.push(
        correctionRow({
          type: 'sample_correction',
          owner: sample.id,
          correction,
          core,
          items,
          beforeItems,
        }),
      );
    }
  }
  for (const report of core.world.reports.values()) {
    for (const correction of report.corrections) {
      rows.push(
        correctionRow({
          type: 'report_correction',
          owner: report.id,
          correction,
          core,
          items,
          beforeItems,
        }),
      );
    }
  }
  return rows;
}

function correctionRow({ type, owner, correction, core, items, beforeItems }) {
  const affected = [];
  for (const item of items.values()) {
    const beforeHit =
      correction.before?.lot === item.lot || correction.before?.box === item.box;
    const afterHit =
      correction.after?.lot === item.lot || correction.after?.box === item.box;
    if (!beforeHit && !afterHit) continue;
    const pre = beforeItems?.get(item.inventory);
    affected.push({
      inventory: item.inventory,
      lot: item.lot,
      box: item.box,
      before_affected: beforeHit,
      after_affected: afterHit,
      before_status: pre?.status ?? null,
      after_status: item.status,
      before_sellable: pre?.sellable ?? null,
      after_sellable: item.sellable,
    });
  }
  return {
    type,
    change: correction.change,
    [type === 'sample_correction' ? 'sample' : 'report']: owner,
    basis: correction.basis,
    by: correction.by,
    before: correction.before,
    after: correction.after,
    affected_inventory: affected,
  };
}

function buildAudit(core) {
  const { world } = core;
  return {
    sample_corrections: [...world.samples.values()].flatMap(sample =>
      sample.corrections.map(correction => ({
        type: 'sample_correction',
        sample: sample.id,
        ...correction,
      })),
    ),
    rejected_sample_corrections: [...world.samples.values()].flatMap(sample =>
      sample.rejected_corrections.map(row => ({ sample: sample.id, ...row })),
    ),
    report_corrections: [...world.reports.values()].flatMap(report =>
      report.corrections.map(correction => ({
        type: 'report_correction',
        report: report.id,
        ...correction,
      })),
    ),
    rejected_report_corrections: [...world.reports.values()].flatMap(report =>
      report.rejected_corrections.map(row => ({ report: report.id, ...row })),
    ),
    notice_log: world.noticeLog,
    progress_log: world.progressLog,
    stock_revisions: [...world.inventory.values()].flatMap(item =>
      item.revisions.map(revision => ({ inventory: item.id, ...revision })),
    ),
    handoff_history: [...world.samples.values()].map(sample => ({
      sample: sample.id,
      case: sample.effective_case,
      history: sample.handoff_history,
    })),
  };
}

/**
 * 库存值班视图：可售、扣留、在途/到仓、已售各自的依据。
 */
export function stockView(result) {
  const rows = result.inventory;
  return {
    sellable: rows
      .filter(item => item.sellable)
      .map(item => ({
        inventory: item.inventory,
        box: item.box,
        lot: item.lot,
        place: item.place,
        quantity: item.quantity,
        status: item.status,
        basis: staffBasis(item),
      })),
    held: rows
      .filter(item => item.hold)
      .map(item => ({
        inventory: item.inventory,
        box: item.box,
        lot: item.lot,
        place: item.place,
        quantity: item.quantity,
        status: item.status,
        evidence: item.evidence,
        cases: item.cases,
        basis: staffBasis(item),
        reason: item.reason,
      })),
    in_transit_or_warehouse: rows
      .filter(
        item =>
          item.status === ITEM_STATUS.IN_TRANSIT ||
          item.status === ITEM_STATUS.WAREHOUSE_PENDING,
      )
      .map(item => ({
        inventory: item.inventory,
        box: item.box,
        lot: item.lot,
        place: item.place,
        quantity: item.quantity,
        status: item.status,
        sellable: item.sellable,
        hold: item.hold,
        basis: staffBasis(item),
        reason: item.reason,
      })),
    sold: rows
      .filter(item => item.sold)
      .map(item => ({
        inventory: item.inventory,
        box: item.box,
        lot: item.lot,
        quantity: item.quantity,
        notification: item.notification,
        basis: staffBasis(item),
      })),
  };
}

/**
 * 复核人员视图：待核、复核交接、已执行命令与更正前后的依据。
 */
export function reviewView(result) {
  return {
    pending_verification: result.cases
      .filter(caseView => caseView.conclusion.pending_reports.length > 0)
      .map(caseView => ({
        case: caseView.case,
        shop: caseView.shop,
        hold: caseView.conclusion.hold,
        pending_reports: caseView.conclusion.pending_reports,
        reports: caseView.reports
          .filter(report => report.outcome === OUTCOME.PENDING_HANDOFF)
          .map(report => ({
            report: report.report,
            sample: report.sample,
            indicator: report.indicator,
            finding: report.finding,
            outcome: report.outcome,
            reason: report.reason,
          })),
      })),
    quality_lead_handoff: result.quality_lead,
    rejected_conflicts: result.rejected_conflicts,
    executed_orders: result.orders.filter(
      order => order.status === 'executed' || order.status === 'partially_executed',
    ),
    active_orders: result.orders.filter(order => order.active),
    stopped_orders: result.orders.filter(order => !order.active),
    corrections: result.corrections,
    review_requests: result.review_requests,
    audit: result.audit,
  };
}

function staffBasis(item) {
  if (item.hold) {
    return item.effects
      .filter(effect => effect.hold)
      .map(effect => ({
        case: effect.case,
        evidence: effect.evidence,
        basis: effect.basis,
        reason: effect.reason,
      }));
  }
  if (
    item.status === ITEM_STATUS.RELEASED ||
    item.status === ITEM_STATUS.IN_TRANSIT ||
    item.status === ITEM_STATUS.WAREHOUSE_PENDING
  ) {
    if (item.hold_required) {
      return item.effects
        .filter(effect => effect.hold)
        .map(effect => ({
          case: effect.case,
          evidence: effect.evidence,
          basis: effect.basis,
          reason: effect.reason,
          hold_required: true,
        }));
    }
    return item.effects.map(effect => ({
      case: effect.case,
      evidence: effect.evidence,
      basis: effect.basis,
      release: 'case_pass',
    }));
  }
  if (item.status === ITEM_STATUS.CLEAR_OTHER_LOT) {
    return [{ release: 'distinguishable_other_lot' }];
  }
  return [];
}

const CUSTOMER_CONCLUSION = {
  [CASE_STATUS.FAIL]: {
    label: '已确认问题',
    next_step: '该批次已暂扣，请凭购买凭据联系门店办理退换或咨询。',
  },
  [CASE_STATUS.FAIL_PENDING]: {
    label: '已确认问题，另有样品待核',
    next_step: '该批次已确认问题并暂扣，另有样品待核；请凭购买凭据联系门店办理退换。',
  },
  [CASE_STATUS.REVIEW]: {
    label: '复核中',
    next_step: '该批次正在复核，请保留商品与购买凭据，等待门店进一步通知。',
  },
  [CASE_STATUS.PENDING_HANDOFF]: {
    label: '待核',
    next_step: '该批次样品交接待核，暂未确认问题；请保留商品与购买凭据并留意通知。',
  },
  [CASE_STATUS.INCONCLUSIVE]: {
    label: '待结论',
    next_step: '该批次指标尚未结论，请留意门店通知。',
  },
  [CASE_STATUS.PASS]: {
    label: '未发现问题',
    next_step: '该批次处置已完成，无需进一步处理。',
  },
  [CASE_STATUS.NO_CONCLUSION]: {
    label: '处理中',
    next_step: '该批次正在处理中，请留意门店通知。',
  },
};

/**
 * 顾客查询：只返回该顾客自己购买批次的处置结论与下一步。
 * 不暴露其他批次、工厂、实验室、库存位置或他人信息。
 */
export function customerQuery(result, buyerId) {
  const purchases = result.inventory.filter(
    item => item.sold && item.buyer === buyerId,
  );
  const seen = new Map();
  for (const item of purchases) {
    const relevant = item.effects
      .slice()
      .sort((a, b) => CASE_PRIORITY[b.case_status] - CASE_PRIORITY[a.case_status])[0];
    const key = `${item.lot ?? item.inventory}`;
    if (seen.has(key)) {
      seen.get(key).quantity += item.quantity;
      continue;
    }
    const view = relevant
      ? CUSTOMER_CONCLUSION[relevant.case_status]
      : { label: '无相关处置', next_step: '无需处理。' };
    seen.set(key, {
      batch: item.lot,
      quantity: item.quantity,
      status: relevant?.case_status ?? null,
      conclusion: view.label,
      next_step: view.next_step,
    });
  }
  return {
    buyer: buyerId,
    purchases: [...seen.values()],
  };
}

export { CASE_STATUS, OUTCOME, EVIDENCE, isSubsetScope };
