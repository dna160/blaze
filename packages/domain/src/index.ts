export { Decimal, money, roundMoney, sumMoney } from "./money.js";

export { computeTax, DEFAULT_PPN_RATE, resolvePpnRate, ppnLabel, effectivePpnRate, type TaxResult } from "./pricing/tax.js";
export { computeDeposit, type DepositRule } from "./pricing/deposit.js";
export {
  prorateFirstPeriod,
  nextAnchorDate,
  periodEndFor,
  type ProrationRule,
  type ProrationResult,
} from "./pricing/proration.js";
export {
  computeCreditReplacementDraft,
  type InvoiceSnapshot,
  type InvoiceLineSnapshot,
} from "./pricing/credit-note.js";
export {
  computeSwapProration,
  type SwapProrationParams,
  type SwapProrationResult,
} from "./pricing/swap-proration.js";
export {
  computeNightlyRateBreakdown,
  sumNightlyRateBreakdown,
  type SeasonalRate,
  type NightlyRateGroup,
} from "./pricing/seasonal.js";
export {
  TERM_OPTIONS_MONTHS,
  isValidTermMonths,
  addMonthsClamped,
  addDays,
  termEndDate,
  proformaDueDate,
  computeTermSchedule,
  type TermMonths,
  type SchedulePeriod,
  type TermScheduleOptions,
} from "./pricing/term-schedule.js";
export {
  holdWindowEnd,
  holdWindowsOverlap,
  isUnitFreeFor,
  type HoldWindowInput,
  type CommittedBookingLike,
  type AvailabilityCheckOptions,
} from "./availability/blackout.js";
export { classifyCustomerHealth, type CustomerHealth, type CustomerHealthInput } from "./crm/customer-health.js";
export { bucketReceivables, classifyReceivable, AR_AGING_BUCKETS, type ArAgingBucket, type ArAgingBuckets, type ReceivableLike } from "./finance/ar-aging.js";

export type {
  BookingModelStrategy,
  BookingModelKind,
  BookingWindow,
  PricingConfig,
  InvoiceDraft,
  InvoiceLineDraft,
  InvoiceLineType,
  TenantTaxContext,
} from "./booking-model/types.js";
export { recurringLeaseStrategy } from "./booking-model/recurring-lease.strategy.js";
export { nightlyStrategy } from "./booking-model/nightly.strategy.js";
export { durationOrderStrategy } from "./booking-model/duration-order.strategy.js";
export { hourlySlotStrategy } from "./booking-model/hourly-slot.strategy.js";
export { getBookingModelStrategy } from "./booking-model/registry.js";
export { BookingModelNotImplementedError } from "./booking-model/not-implemented.js";

export { StateMachine, IllegalTransitionError, GuardFailedError } from "./state-machine/fsm.js";
export {
  recurringLeaseBookingFsm,
  nightlyBookingFsm,
  durationOrderBookingFsm,
  type BookingStatus,
  type BookingEvent,
  type BookingActivationContext,
} from "./state-machine/booking-fsm.js";
export { invoiceFsm, type InvoiceStatus, type InvoiceEvent } from "./state-machine/invoice-fsm.js";
export { assetFsm, type AssetStatus, type AssetEvent } from "./state-machine/asset-fsm.js";

export {
  BILLING_PLANS,
  OVERAGE_PRICE_PER_ASSET_IDR,
  computeMonthlyCharge,
  type BillingPlanKey,
  type BillingPlanDefinition,
  type MonthlyChargeResult,
} from "./billing/plans.js";
// BUILD-SPEC C2 — role × scope RBAC (authoritative capability matrix).
export {
  CAPABILITY_MATRIX,
  ALL_CAPABILITIES,
  CLIENT_ROLE_ENCODING,
  can,
  capabilitiesFor,
  roleAppliesToTenant,
  hasOrganizationScope,
  type BaseRole,
  type RoleScope,
  type Capability,
  type RoleAssignment,
} from "./rbac/capability-matrix.js";

// BUILD-SPEC C4 — rental-order lifecycle state machine.
export {
  rentalOrderFsm,
  RENTAL_ORDER_TRANSITIONS,
  type RentalOrderStatus,
  type RentalOrderEvent,
} from "./rental-order/rental-order-fsm.js";

// BUILD-SPEC C3 — monthly-only billing guard.
export {
  wholeMonthsBetween,
  assertWholeMonths,
  monthlyPeriodEnd,
  NonIntegerMonthError,
  SubMonthlyDisabledError,
  type BillingUnit,
} from "./rental-order/monthly-guard.js";

// BUILD-SPEC C5 — waitlist queue + single-fire + payment-TTL rules.
export {
  nextArmedEntry,
  resequencePositions,
  computeFireExpiry,
  isFireExpired,
  type WaitlistStatus,
  type WaitlistEntryLike,
} from "./waitlist/waitlist-rules.js";

// #30/#31/#32 — pricing: bundle discount, duration discount, manual override.
export {
  bundleDiscount,
  durationDiscount,
  applyPriceOverride,
  composeMonthlyRate,
  type BundleTier,
  type DurationTier,
  type PriceComposition,
} from "./pricing/discounts.js";
export {
  renderMessage,
  buildMagicLinkUrl,
  messageTemplateKeys,
  DYNAMIC_MESSAGE_TEMPLATE_KEYS,
  type RenderedMessage,
} from "./comms/templates.js";
export {
  copyDeckEntries,
  copyDeckProblems,
  renderCopyDeckMarkdown,
  sampleValue,
  templateVariables,
  isStaffFacing,
  MESSAGE_SAMPLE_VALUES,
  type CopyDeckEntry,
} from "./comms/copy-deck.js";
export {
  allWhatsAppTemplates,
  buildWhatsAppTemplatePayload,
  resolveWhatsAppTemplate,
  sanitizeTemplateParam,
  WhatsAppTemplateError,
  WHATSAPP_TEMPLATE_LANGUAGE,
  type MetaTemplateCategory,
  type WhatsAppSendPayload,
  type WhatsAppTemplateSpec,
} from "./comms/whatsapp-templates.js";
export { renderAutoReply, allBranchesLines, DEFAULT_AUTO_REPLY_TEXT, type BranchContact } from "./comms/auto-reply.js";
export {
  parseContractTerms,
  alignContractTerms,
  type ParsedContractTerms,
  type TermsArticle,
  type TermsLanguage,
  type AlignedArticle,
} from "./documents/contract-terms.js";
export {
  decideSigning,
  customerSigningOption,
  offlineSignStep,
  offlineSignDeadline,
  daysUntilSignDeadline,
  resolveOfflineSignDays,
  resolveDefaultSignMethod,
  DEFAULT_OFFLINE_SIGN_DAYS,
  OFFLINE_SIGN_REMINDER_DAYS,
  type SignMethod,
  type SigningAction,
  type SigningContext,
  type SigningDecision,
} from "./documents/signing.js";
export {
  DEFAULT_APPROVAL_POLICY,
  CHANGE_REQUEST_TYPES,
  resolveApprovalPolicy,
  canApproveChange,
  approvableChangeTypes,
  selfApprovesOnRequest,
  checkChangeDecision,
  discountPercent,
  DEFAULT_MAX_DISCOUNT_PCT,
  type ApprovalPolicy,
  type PriceAdjustmentLimits,
  type ApprovalRule,
  type ApprovalScope,
  type ChangeRequestType,
  type ChangeDecisionDenial,
} from "./rbac/approval-policy.js";
export {
  resolveMoneyRules,
  DEFAULT_MONEY_RULES,
  penaltyDaysToCharge,
  dailyPenalty,
  penaltyBase,
  overtimeCharge,
  arrearsStatus,
  calendarDaysBetween,
  LATE_FEE_LINE,
  OVERSTAY_FEE_LINE,
  OVERTIME_LINE,
  FEE_LINE_TYPES,
  type MoneyRulesConfig,
} from "./finance/money-rules.js";
export {
  expectedPphWithholding,
  applySettlement,
  settlementLedger,
  SettlementError,
  DEFAULT_PPH_RATES,
  SETTLEMENT_TOLERANCE,
  type PphType,
  type SettlementOutcome,
} from "./finance/pph-settlement.js";
