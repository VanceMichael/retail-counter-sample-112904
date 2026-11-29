/**
 * 门店封样交接、实验室回报和商品实物去向的处置服务。
 *
 * 一次处置把三类原始来件合到一起：
 * - 原始封样（含原样 / 复核样 / 留样与换封交接）；
 * - 实验室已有结论（服务不自算食品安全标准）；
 * - 柜台下一步（暂扣、放行、在途、退仓、已售通知与顾客查询）。
 *
 * 资料字段沿用抽检交换协议：lots / cases / samples / lab_reports /
 * inventory / changes，可选 orders / notifications / review_requests。
 * 门店处理进度和顾客通知响应通过 changes 的 case_progress /
 * customer_notice 动作登记，同样按负责人员留痕。
 */
export {
  assertRecords,
  indexById,
  loadRecords,
  normalizeRecords,
  validateRecords,
  RECORD_KINDS,
  OPTIONAL_KINDS,
  SAMPLE_KINDS,
} from './records.mjs';

export {
  HANDOFF_CONFIRMED,
  HANDOFF_UNCONFIRMED,
  handoffHistory,
  hasConfirmedHandoff,
  sampleHandoff,
  sampleSealRevision,
} from './seals.mjs';

export {
  OUTCOME,
  CASE_STATUS,
  analyseConflicts,
  caseConclusion,
  evaluateAllReports,
  evaluateReport,
  labId,
  reportsForCase,
} from './lab.mjs';

export {
  EVIDENCE,
  buildCaseScope,
  buildScopes,
  classifyEvidence,
  evidenceBasis,
  isScopeRemoval,
  isSubsetScope,
  strongestEvidence,
} from './scope.mjs';

export {
  buildWorld,
  correctionBasis,
  registeredBy,
} from './world.mjs';

export {
  ITEM_STATUS,
  analyse,
  customerQuery,
  dispose,
  reviewView,
  stockView,
} from './disposition.mjs';
