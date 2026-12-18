/**
 * Public API barrel for the reconciler module.
 *
 * Other parts of the application (API routes, instrumentation) import from
 * "@/lib/reconciler" rather than from individual sub-modules.
 */
export { startReconciler, stopReconciler, runOneTick, registerTx, getStats, isRunning } from "./scheduler";
export { reconcilerConfig, loadReconcilerConfig } from "./config";
export {
  pollTransaction,
  fetchCurrentLedger,
  classifyHorizonError,
  getFailureCategory,
  isAuthorizationFailure,
  isThrottlingFailure,
  isProviderFailure,
  extractHttpStatus,
  isTrustedObservation,
  extractObservationSource,
} from "./horizon";
export { applyRepair } from "./repair";
export {
  buildPaymentRepairPlan,
  createDryRunRepairPlan,
  executeRepairPlan,
  verifyRepairPlanSelection,
  computePlanHash,
  computeRecordFingerprint,
  describeProposedRepair,
} from "./plan";
export type { DryRunPlanDeps, ExecutePlanDeps } from "./plan";
export {
  recordEvidence,
  getEvidenceTrail,
  clearEvidenceTrail,
  getEvidenceCount,
  truncateTxHash,
  sanitizeEvidenceMetadata,
  DEFAULT_MAX_EVIDENCE_ENTRIES,
  MAX_READ_LIMIT,
  DEFAULT_READ_LIMIT,
} from "./evidence";
export {
  computeTransition,
  transitionFromPending,
  transitionFromConfirming,
  needsRepair,
  validateTransition,
  isTerminal,
  isWallClockExpired,
  isLedgerExpired,
  normalizeNetworkPassphrase,
  isMatchingNetwork,
  normalizePaymentIdentity,
  detectAssociationConflict,
  hasConflictingAssociation,
  canCreditJob,
  formatAssociationConflictError,
  TxAssociationConflictError,
  getObservationAge,
  isObservationStale,
  getPaymentObservation,
  buildFinalityEvidence,
} from "./state-machine";
export type {
  FinalityStatus,
  TxSourceType,
  TxRecord,
  TxRecordUpdate,
  TxAssociation,
  TxAssociationConflict,
  JobCreditDecision,
  HorizonPollResult,
  RepairOutcome,
  ReconcilerConfig,
  ReconcilerStats,
  ProposedRepairAction,
  ProposedDownstreamRepair,
  RepairPlanObservation,
  PlannedRecordSnapshot,
  PlannedProposedState,
  PlannedPaymentRepairItem,
  PaymentRepairPlan,
  RepairPlanSelection,
  RepairPlanErrorCode,
  RepairPlanExecutionItemResult,
  RepairPlanExecutionResult,
  ObservationStatus,
  PaymentObservation,
  FinalityEvidence,
  ObservationSource,
} from "./types";
