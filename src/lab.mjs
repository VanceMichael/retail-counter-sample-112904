import { HANDOFF_CONFIRMED } from './seals.mjs';

/**
 * 结论状态。服务不计算食品安全标准，只把实验室已有结论与
 * 样品交接证据对照归类。
 *
 * - confirmed_fail    交接成立，结论不合格
 * - confirmed_pass    交接成立，结论合格
 * - pending_handoff   样品交接断开，结论待核
 * - inconclusive      指标空缺或无法识别，未结论（绝不按通过）
 * - invalid           报告无法映射到案内样品
 * - superseded        已被后到的有效更正替换
 */
export const OUTCOME = {
  CONFIRMED_FAIL: 'confirmed_fail',
  CONFIRMED_PASS: 'confirmed_pass',
  PENDING_HANDOFF: 'pending_handoff',
  INCONCLUSIVE: 'inconclusive',
  INVALID: 'invalid',
  SUPERSEDED: 'superseded',
};

/**
 * 案卷状态。只有 pass 才会解除暂扣；其余状态都维持暂扣，
 * 因为服务无权用「待核」「空缺」或「有争议」去放行。
 */
export const CASE_STATUS = {
  FAIL: 'fail',
  FAIL_PENDING: 'fail_pending',
  REVIEW: 'review',
  PENDING_HANDOFF: 'pending_handoff',
  INCONCLUSIVE: 'inconclusive',
  PASS: 'pass',
  NO_CONCLUSION: 'no_conclusion',
};

const VALID_FINDINGS = new Set(['pass', 'fail']);

export function labId(report) {
  if (report.lab && typeof report.lab === 'object') {
    return report.lab.id ?? report.lab.name ?? null;
  }
  return report.lab ?? null;
}

export function evaluateReport(report, world) {
  const sample = world.samples.get(report.effective_sample);
  if (!sample) {
    return {
      report: report.id,
      lab: labId(report),
      indicator: report.indicator ?? null,
      finding: report.finding ?? null,
      sample: report.effective_sample ?? report.sample ?? null,
      case: report.effective_case ?? null,
      lot: report.effective_lot ?? null,
      box: report.effective_box ?? null,
      outcome: OUTCOME.INVALID,
      reason: '报告编号无法映射到案内样品',
    };
  }

  const base = {
    report: report.id,
    lab: labId(report),
    indicator: report.indicator ?? null,
    finding: report.finding ?? null,
    sample: sample.id,
    sample_kind: sample.kind ?? null,
    seal_rev: sample.seal_rev,
    handoff: sample.handoff,
    handoff_history: sample.handoff_history,
    case: report.effective_case ?? sample.effective_case ?? null,
    lot: report.effective_lot ?? sample.effective_lot ?? null,
    box: report.effective_box ?? sample.effective_box ?? null,
    corrected: report.corrections.length > 0,
    correction_history: report.corrections,
    rejected_corrections: report.rejected_corrections,
  };

  if (report.superseded_by) {
    return {
      ...base,
      outcome: OUTCOME.SUPERSEDED,
      reason: `已被后到更正 ${report.superseded_by} 替换`,
      superseded_by: report.superseded_by,
    };
  }
  if (report.finding === null || report.finding === undefined) {
    return {
      ...base,
      outcome: OUTCOME.INCONCLUSIVE,
      reason: '指标空缺，未结论；空缺不能按通过处理',
    };
  }
  if (!VALID_FINDINGS.has(report.finding)) {
    return {
      ...base,
      outcome: OUTCOME.INCONCLUSIVE,
      reason: `无法识别的结论：${report.finding}`,
    };
  }
  if (sample.handoff !== HANDOFF_CONFIRMED) {
    return {
      ...base,
      outcome: OUTCOME.PENDING_HANDOFF,
      reason: '样品交接断开，结论待核；不得自动解除暂扣或公布为确认问题',
    };
  }
  if (report.finding === 'fail') {
    return {
      ...base,
      outcome: OUTCOME.CONFIRMED_FAIL,
      reason: '样品交接成立，结论不合格',
    };
  }
  return {
    ...base,
    outcome: OUTCOME.CONFIRMED_PASS,
    reason: '样品交接成立，结论合格',
  };
}

export function evaluateAllReports(world) {
  return [...world.reports.values()].map(report => evaluateReport(report, world));
}

export function reportsForCase(evaluated, caseId) {
  return evaluated.filter(entry => entry.case === caseId);
}

function conclusive(entry) {
  return (
    entry.outcome === OUTCOME.CONFIRMED_FAIL ||
    entry.outcome === OUTCOME.CONFIRMED_PASS
  );
}

/**
 * 合格与不合格回执同时存在时，逐对检查是否满足：
 * 同一案、样品有效（交接成立）、独立机构、同一非空指标。
 * 只有全部成立才 eligible，按处置约定交给质量负责人。
 *
 * 空缺指标不构成任何一组冲突，也永远不按通过处理。
 */
export function analyseConflicts(evaluated) {
  const groups = new Map();
  for (const entry of evaluated) {
    if (!conclusive(entry) || !entry.indicator || !entry.case) continue;
    const key = `${entry.case}\u0000${entry.indicator}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }

  const eligible = [];
  const ineligible = [];

  for (const entries of groups.values()) {
    const fails = entries.filter(e => e.outcome === OUTCOME.CONFIRMED_FAIL);
    const passes = entries.filter(e => e.outcome === OUTCOME.CONFIRMED_PASS);
    if (!fails.length || !passes.length) continue;

    for (const fail of fails) {
      for (const pass of passes) {
        const checks = {
          same_case: fail.case === pass.case,
          valid_samples: conclusive(fail) && conclusive(pass),
          distinct_samples: fail.sample !== pass.sample,
          independent_labs:
            Boolean(fail.lab) && Boolean(pass.lab) && fail.lab !== pass.lab,
          same_indicator:
            Boolean(fail.indicator) && fail.indicator === pass.indicator,
          non_empty_findings:
            fail.finding !== null && fail.finding !== undefined &&
            pass.finding !== null && pass.finding !== undefined,
        };
        const conflict = {
          case: fail.case,
          indicator: fail.indicator,
          lot: fail.lot ?? pass.lot ?? null,
          box: fail.box ?? pass.box ?? null,
          fail_reports: [fail.report],
          pass_reports: [pass.report],
          fail_samples: [fail.sample],
          pass_samples: [pass.sample],
          labs: [fail.lab, pass.lab],
          checks,
          eligible: Object.values(checks).every(Boolean),
        };
        if (conflict.eligible) eligible.push(conflict);
        else ineligible.push(conflict);
      }
    }
  }

  return { eligible, ineligible };
}

/**
 * 案卷级结论。
 * - 空缺指标不构成通过；
 * - 交接断开的报告只算待核，既不能解除暂扣，也不会把同案另一份
 *   有效的不合格结论冲掉；
 * - 只有「已确认不合格」才在门店视图公布为确认问题；
 * - 只有「已确认合格」才解除暂扣。
 */
export function caseConclusion(evaluated, conflicts, caseId) {
  const reports = reportsForCase(evaluated, caseId);
  const fails = reports.filter(entry => entry.outcome === OUTCOME.CONFIRMED_FAIL);
  const passes = reports.filter(entry => entry.outcome === OUTCOME.CONFIRMED_PASS);
  const pending = reports.filter(entry => entry.outcome === OUTCOME.PENDING_HANDOFF);
  const inconclusive = reports.filter(entry => entry.outcome === OUTCOME.INCONCLUSIVE);

  const eligible = conflicts.eligible.filter(conflict => conflict.case === caseId);
  const ineligible = conflicts.ineligible.filter(conflict => conflict.case === caseId);

  let status;
  if (eligible.length > 0) status = CASE_STATUS.REVIEW;
  else if (fails.length > 0 && pending.length > 0) status = CASE_STATUS.FAIL_PENDING;
  else if (fails.length > 0) status = CASE_STATUS.FAIL;
  else if (pending.length > 0) status = CASE_STATUS.PENDING_HANDOFF;
  else if (inconclusive.length > 0) status = CASE_STATUS.INCONCLUSIVE;
  else if (ineligible.length > 0) status = CASE_STATUS.INCONCLUSIVE;
  else if (passes.length > 0) status = CASE_STATUS.PASS;
  else status = CASE_STATUS.NO_CONCLUSION;

  return {
    case: caseId,
    status,
    hold: status !== CASE_STATUS.PASS,
    // 「确认问题」只表示确有交接成立的不合格，且没有被交给质量负责人复核。
    // 交接待核的报告永远不会进入 fails；同机构/同样品等不满足复核条件的
    // 相反回执不冒充有效复核，只记录为 rejected_conflicts，不改变已确认
    // 不合格的成立。
    confirmed_problem: fails.length > 0 && eligible.length === 0,
    has_confirmed_fail: fails.length > 0,
    fails: fails.map(entry => entry.report),
    passes: passes.map(entry => entry.report),
    pending_reports: pending.map(entry => entry.report),
    inconclusive_reports: inconclusive.map(entry => entry.report),
    review_reports: [
      ...new Set(
        eligible.flatMap(conflict => [
          ...conflict.fail_reports,
          ...conflict.pass_reports,
        ]),
      ),
    ],
    conflict_count: eligible.length,
    ineligible_conflict_count: ineligible.length,
    conflicts: eligible,
    rejected_conflicts: ineligible,
    indicators: indicatorStates(reports),
  };
}

function indicatorStates(reports) {
  const rank = {
    [OUTCOME.CONFIRMED_FAIL]: 5,
    [OUTCOME.PENDING_HANDOFF]: 4,
    [OUTCOME.INCONCLUSIVE]: 3,
    [OUTCOME.CONFIRMED_PASS]: 2,
    [OUTCOME.SUPERSEDED]: 1,
    [OUTCOME.INVALID]: 0,
  };
  const map = new Map();
  for (const entry of reports) {
    if (!entry.indicator) continue;
    const score = rank[entry.outcome] ?? 0;
    const current = map.get(entry.indicator);
    if (!current || score > current.score) {
      map.set(entry.indicator, { indicator: entry.indicator, outcome: entry.outcome, score });
    }
  }
  return [...map.values()]
    .sort((a, b) => String(a.indicator).localeCompare(String(b.indicator)))
    .map(({ indicator, outcome }) => ({ indicator, outcome }));
}
