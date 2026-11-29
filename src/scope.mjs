import { OUTCOME } from './lab.mjs';

export const EVIDENCE = {
  DIRECT: 'direct',
  LOT: 'lot',
  BOX_ONLY: 'box_only',
  NONE: 'none',
};

export const EVIDENCE_WEIGHT = {
  [EVIDENCE.DIRECT]: 3,
  [EVIDENCE.LOT]: 2,
  [EVIDENCE.BOX_ONLY]: 1,
  [EVIDENCE.NONE]: 0,
};

export const SCOPE_ADD_ACTIONS = new Set([
  'case_scope',
  'scope_correction',
  'case_scope_change',
]);

export const SCOPE_REMOVE_OPS = new Set(['remove', 'retract', 'shrink', 'release']);

export const SUBPACKAGE_ACTIONS = new Set(['subpackage', 'split_box']);

export function isScopeRemoval(change) {
  return (
    change.remove === true ||
    SCOPE_REMOVE_OPS.has(change.op) ||
    SCOPE_REMOVE_OPS.has(change.mode) ||
    SCOPE_REMOVE_OPS.has(change.operation)
  );
}

/**
 * 有证据的暂扣范围。范围只从可复查、可指认的证据生长：
 * 1. 案卷登记的门店批号与箱（base）；
 * 2. 办案人员的范围更正（可增可减）；
 * 3. 已扣箱分出的子箱（分包关系）；
 * 4. 已确认不合格报告实际指向的批次/箱（confirmed_fail）。
 *
 * 工厂与外包装相同本身不是证据：门店批号与工厂生产批次只有部分对得上
 * 时，不会据此把同厂所有批次拉进范围；也不会只因样品交接存疑就扩大范围。
 * 送样/归批更正只改变结论归属，范围扩张仍取决于更正后的结论是否成立，
 * 以及办案人员是否明确把某个批次/箱纳入。
 */
export function buildCaseScope(world, evaluated, caseId) {
  const caseRow = world.cases.get(caseId);
  if (!caseRow) throw new Error(`案件不存在：${caseId}`);

  const lots = new Map();
  const boxes = new Map();
  const history = [];

  const add = (map, id, basis, kind) => {
    if (!id) return false;
    const entry = map.get(id) ?? { id, evidence: [] };
    if (!entry.evidence.some(e => e.basis === basis && e.kind === kind)) {
      entry.evidence.push({ basis, kind });
      map.set(id, entry);
      return true;
    }
    map.set(id, entry);
    return false;
  };
  // 明确的收缩更正表示“这宗货不再属于本案范围”，撤掉该批次/箱的全部证据。
  const removeAll = (map, id) => {
    if (!id) return false;
    return map.delete(id);
  };
  const snapshot = (change, reason) => ({
    change,
    reason,
    lots: [...lots.keys()].sort(),
    boxes: [...boxes.keys()].sort(),
    lot_evidence: evidenceDigest(lots),
    box_evidence: evidenceDigest(boxes),
  });

  const baseBasis = `case:${caseId}`;
  add(lots, caseRow.reported_lot, baseBasis, 'case_base');
  add(boxes, caseRow.box, baseBasis, 'case_base');
  history.push(snapshot(null, '案卷登记'));

  for (const change of world.changes) {
    let touched = false;

    if (SCOPE_ADD_ACTIONS.has(change.action) && change.case === caseId) {
      const removal = isScopeRemoval(change);
      const fields = [
        ['lot', lots],
        ['box', boxes],
      ];
      for (const [field, map] of fields) {
        const value = change[field];
        if (!value) continue;
        if (removal) touched = removeAll(map, value) || touched;
        else touched = add(map, value, change.id, 'case_scope') || touched;
      }
      if (change.reported_lot) {
        if (removal) removeAll(lots, change.reported_lot);
        else add(lots, change.reported_lot, change.id, 'case_scope');
        touched = true;
      }
      if (change.reported_box) {
        if (removal) removeAll(boxes, change.reported_box);
        else add(boxes, change.reported_box, change.id, 'case_scope');
        touched = true;
      }
    }

    if (touched) history.push(snapshot(change.id, change.action));
  }

  // 案卷登记的批次/箱是原始门店申报。若送样/归批更正已把本案所有样品
  // 与结论都移出登记批次，说明登记本身有误：撤掉登记证据，让更正后的
  // 正确批次接管。只有确实发生过更正时才考虑，避免晚到样品未到时误撤。
  const caseSamples = [...world.samples.values()].filter(
    sample => sample.effective_case === caseId,
  );
  const caseReports = [...world.reports.values()].filter(
    report => report.effective_case === caseId,
  );
  const wasCorrected =
    caseSamples.some(sample => sample.corrections.length > 0) ||
    caseReports.some(report => report.corrections.length > 0);
  if (wasCorrected) {
    const lotLinked =
      caseSamples.some(sample => sample.effective_lot === caseRow.reported_lot) ||
      caseReports.some(report => report.effective_lot === caseRow.reported_lot);
    const boxLinked =
      caseSamples.some(sample => sample.effective_box === caseRow.box) ||
      caseReports.some(report => report.effective_box === caseRow.box);
    let pruned = false;
    if (caseRow.reported_lot && !lotLinked) {
      pruned = removeAll(lots, caseRow.reported_lot) || pruned;
    }
    if (caseRow.box && !boxLinked) {
      pruned = removeAll(boxes, caseRow.box) || pruned;
    }
    if (pruned) history.push(snapshot(null, '更正移出登记批次'));
  }

  // 分包关系可能晚于子箱或上级箱登记，反复展开直到不再新增。
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const change of world.changes) {
      if (!SUBPACKAGE_ACTIONS.has(change.action)) continue;
      if (!change.parent_box || !change.box) continue;
      if (!boxes.has(change.parent_box) || boxes.has(change.box)) continue;
      add(boxes, change.box, change.id, 'subpackage');
      expanded = true;
    }
  }
  if (world.changes.some(change => SUBPACKAGE_ACTIONS.has(change.action) && boxes.has(change.box))) {
    history.push(snapshot(null, '分包关系'));
  }

  for (const entry of evaluated) {
    if (entry.case !== caseId) continue;
    if (entry.outcome !== OUTCOME.CONFIRMED_FAIL) continue;
    add(lots, entry.lot, `report:${entry.report}`, 'confirmed_fail');
    add(boxes, entry.box, `report:${entry.report}`, 'confirmed_fail');
  }
  history.push(snapshot(null, '已确认不合格结论'));

  const lotRows = [...lots.entries()]
    .map(([id, entry]) => ({
      id,
      factory: world.lots.get(id)?.factory ?? null,
      package: world.lots.get(id)?.package ?? null,
      evidence: entry.evidence,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const boxRows = [...boxes.entries()]
    .map(([id, entry]) => ({ id, evidence: entry.evidence }))
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    case: caseId,
    shop: caseRow.shop,
    reported_lot: caseRow.reported_lot,
    reported_box: caseRow.box,
    lots: lotRows,
    boxes: boxRows,
    lot_ids: lotRows.map(row => row.id),
    box_ids: boxRows.map(row => row.id),
    history,
  };
}

function evidenceDigest(map) {
  return Object.fromEntries(
    [...map.entries()].map(([id, entry]) => [
      id,
      entry.evidence.map(e => `${e.kind}:${e.basis}`),
    ]),
  );
}

export function buildScopes(world, evaluated) {
  const scopes = new Map();
  for (const caseId of world.cases.keys()) {
    scopes.set(caseId, buildCaseScope(world, evaluated, caseId));
  }
  return scopes;
}

/**
 * 一条库存相对某个案件范围的证据等级。
 * - direct：批次与箱都在范围内；
 * - lot：批次在范围内，货已分箱、退仓或混柜到了别的箱或地点；
 * - box_only：只有箱在范围内，货的批次无法识别，证据不足；
 * - none：证据不指向这条货。若箱在范围内、但货的批次已能明确识别为
 *   另一个未涉案批次，同样返回 none，避免“陪同搁置”。
 */
export function classifyEvidence(world, item, scope) {
  const lotActive = scope.lot_ids.includes(item.lot);
  const boxActive = scope.box_ids.includes(item.box);
  if (lotActive && boxActive) return EVIDENCE.DIRECT;
  if (lotActive) return EVIDENCE.LOT;
  if (boxActive) {
    if (!item.lot) return EVIDENCE.BOX_ONLY;
    if (!world.lots.has(item.lot)) return EVIDENCE.BOX_ONLY;
    return EVIDENCE.NONE;
  }
  return EVIDENCE.NONE;
}

export function evidenceBasis(item, scope, evidence) {
  const basis = [];
  if (evidence === EVIDENCE.DIRECT || evidence === EVIDENCE.LOT) {
    const entry = scope.lots.find(row => row.id === item.lot);
    if (entry) basis.push(...entry.evidence.map(e => `${e.kind}:${e.basis}`));
  }
  if (evidence === EVIDENCE.DIRECT || evidence === EVIDENCE.BOX_ONLY) {
    const entry = scope.boxes.find(row => row.id === item.box);
    if (entry) basis.push(...entry.evidence.map(e => `${e.kind}:${e.basis}`));
  }
  return [...new Set(basis)];
}

export function strongestEvidence(entries) {
  return entries.reduce(
    (best, entry) =>
      EVIDENCE_WEIGHT[entry.evidence] > EVIDENCE_WEIGHT[best] ? entry.evidence : best,
    EVIDENCE.NONE,
  );
}

export function isSubsetScope(next, previous) {
  return (
    next.lot_ids.every(id => previous.lot_ids.includes(id)) &&
    next.box_ids.every(id => previous.box_ids.includes(id))
  );
}
