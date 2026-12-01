// PRD go-live 2 §4.1 — who may APPROVE a booking change request.
//
// Requesting is a capability-matrix cell (`request_booking_change`). Approving
// is not, because City Storage's rule mixes role AND scope: a cancellation is
// approved by the super admin only (ADMIN x ORGANIZATION), a date change by
// any manager who covers the branch (SUPERVISOR or ADMIN). And the rule is the
// client's to change (§12 Q2) — so it is data: `Organization.approvalPolicy`,
// with the defaults below when a type is absent or malformed.
//
// Pure, zero framework deps, unit-tested cell by cell (test/approval-policy.test.ts).

import { roleAppliesToTenant, type BaseRole, type RoleAssignment } from "./capability-matrix.js";

export type ChangeRequestType = "CANCEL" | "CHANGE_START_DATE" | "PRICE_ADJUSTMENT";

export const CHANGE_REQUEST_TYPES: readonly ChangeRequestType[] = ["CANCEL", "CHANGE_START_DATE", "PRICE_ADJUSTMENT"];

/**
 * `ORGANIZATION`: the approving role must be held at organization scope (the
 * "super" roles). `ANY`: a branch-scoped holder is enough, as long as the role
 * covers the booking's branch.
 */
export type ApprovalScope = "ORGANIZATION" | "ANY";

export interface ApprovalRule {
  roles: readonly BaseRole[];
  scope: ApprovalScope;
}

/**
 * PRD go-live 2 §15.1 — a negotiated price. Up to `maxDiscountPct` off the
 * list rate, the PRICE_ADJUSTMENT rule decides (default: SUPERVISOR, FINANCE,
 * ADMIN covering the branch — the `approve_price` holders); above it, only
 * `aboveLimit` may (default: ADMIN at organization scope).
 */
export interface PriceAdjustmentLimits {
  maxDiscountPct: number;
  aboveLimit: ApprovalRule;
}

export type ApprovalPolicy = Readonly<Record<ChangeRequestType, ApprovalRule>> & {
  readonly priceAdjustment: Readonly<PriceAdjustmentLimits>;
};

export const DEFAULT_MAX_DISCOUNT_PCT = 10;

export const DEFAULT_APPROVAL_POLICY: ApprovalPolicy = {
  // "Cancellation: super admin only."
  CANCEL: { roles: ["ADMIN"], scope: "ORGANIZATION" },
  // "Date change: a manager approves (supervisor or admin)."
  CHANGE_START_DATE: { roles: ["SUPERVISOR", "ADMIN"], scope: "ANY" },
  // §15.1 — "supervisor or finance may approve up to the limit; above that, ADMIN with org scope".
  PRICE_ADJUSTMENT: { roles: ["SUPERVISOR", "FINANCE", "ADMIN"], scope: "ANY" },
  priceAdjustment: { maxDiscountPct: DEFAULT_MAX_DISCOUNT_PCT, aboveLimit: { roles: ["ADMIN"], scope: "ORGANIZATION" } },
};

const BASE_ROLES: readonly BaseRole[] = ["ADMIN", "FINANCE", "SUPERVISOR", "STAFF"];

function parseRule(value: unknown): ApprovalRule | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.roles) || v.roles.length === 0) return null;
  const roles = v.roles.filter((r): r is BaseRole => typeof r === "string" && (BASE_ROLES as readonly string[]).includes(r));
  if (roles.length !== v.roles.length) return null;
  if (v.scope !== "ORGANIZATION" && v.scope !== "ANY") return null;
  return { roles: [...new Set(roles)], scope: v.scope };
}

/**
 * The stored policy with the default filled in per type. A rule that is
 * missing or malformed falls back to its default — a typo in a settings row
 * must never widen who can cancel a booking, nor leave nobody able to.
 */
export function resolveApprovalPolicy(stored: unknown): ApprovalPolicy {
  const s = (stored && typeof stored === "object" ? stored : {}) as Record<string, unknown>;
  const pa = (s.priceAdjustment && typeof s.priceAdjustment === "object" ? s.priceAdjustment : {}) as Record<string, unknown>;
  const max =
    typeof pa.maxDiscountPct === "number" && Number.isFinite(pa.maxDiscountPct) && pa.maxDiscountPct >= 0 && pa.maxDiscountPct <= 100
      ? pa.maxDiscountPct
      : DEFAULT_MAX_DISCOUNT_PCT;
  return {
    CANCEL: parseRule(s.CANCEL) ?? DEFAULT_APPROVAL_POLICY.CANCEL,
    CHANGE_START_DATE: parseRule(s.CHANGE_START_DATE) ?? DEFAULT_APPROVAL_POLICY.CHANGE_START_DATE,
    PRICE_ADJUSTMENT: parseRule(s.PRICE_ADJUSTMENT) ?? DEFAULT_APPROVAL_POLICY.PRICE_ADJUSTMENT,
    priceAdjustment: { maxDiscountPct: max, aboveLimit: parseRule(pa.aboveLimit) ?? DEFAULT_APPROVAL_POLICY.priceAdjustment.aboveLimit },
  };
}

/** The discount a negotiated rate means, in percent of the list rate (2 decimals; negative when above the list rate). */
export function discountPercent(listPrice: number, agreedPrice: number): number {
  if (!(listPrice > 0)) return 0;
  return Math.round(((listPrice - agreedPrice) / listPrice) * 10_000) / 100;
}

function holdsRule(roles: readonly RoleAssignment[], rule: ApprovalRule, tenantId: string): boolean {
  return roles.some((r) => rule.roles.includes(r.role) && roleAppliesToTenant(r, tenantId) && (rule.scope === "ANY" || r.scope === "ORGANIZATION"));
}

/**
 * Does this user hold an approving role, at the required scope, covering this
 * branch? For a PRICE_ADJUSTMENT pass the request's `discountPct`: above the
 * policy's limit only the `aboveLimit` rule approves. Without it the question
 * is "could they approve some price request here" (the console badge).
 */
export function canApproveChange(
  roles: readonly RoleAssignment[],
  type: ChangeRequestType,
  tenantId: string,
  policy: ApprovalPolicy = DEFAULT_APPROVAL_POLICY,
  context: { discountPct?: number } = {},
): boolean {
  if (type === "PRICE_ADJUSTMENT" && context.discountPct !== undefined && context.discountPct > policy.priceAdjustment.maxDiscountPct) {
    return holdsRule(roles, policy.priceAdjustment.aboveLimit, tenantId);
  }
  return holdsRule(roles, policy[type], tenantId);
}

/** The request types this user could approve in this branch (drives the console's Requests badge). */
export function approvableChangeTypes(
  roles: readonly RoleAssignment[],
  tenantId: string,
  policy: ApprovalPolicy = DEFAULT_APPROVAL_POLICY,
): ChangeRequestType[] {
  return CHANGE_REQUEST_TYPES.filter((t) => canApproveChange(roles, t, tenantId, policy));
}

/**
 * The ONE case in which a request needs no second person: a super admin
 * (ADMIN x ORGANIZATION) asking to cancel, when the policy lets them approve
 * cancellations at all. Their request approves itself, and the audit row says
 * so. The same holds for a super admin's own price adjustment (§15.1). A date
 * change never self-approves, and neither does anyone else's request.
 */
export function selfApprovesOnRequest(
  roles: readonly RoleAssignment[],
  type: ChangeRequestType,
  tenantId: string,
  policy: ApprovalPolicy = DEFAULT_APPROVAL_POLICY,
  context: { discountPct?: number } = {},
): boolean {
  // §15.1 — "the one exception is a super admin, whose request approves itself … as cancellation works today".
  if (type !== "CANCEL" && type !== "PRICE_ADJUSTMENT") return false;
  const isSuperAdmin = roles.some((r) => r.role === "ADMIN" && r.scope === "ORGANIZATION");
  return isSuperAdmin && canApproveChange(roles, type, tenantId, policy, context);
}

export type ChangeDecisionDenial = "SELF_DECISION" | "NOT_AN_APPROVER";

/**
 * May `decider` approve or reject this request? The decider is never the
 * requester — maker-checker, as with payments, and it binds admins too.
 * (The super admin's one-step cancel is taken at request time through
 * `selfApprovesOnRequest`, never by deciding one's own pending request.)
 */
export function checkChangeDecision(params: {
  requesterUserId: string;
  deciderUserId: string;
  deciderRoles: readonly RoleAssignment[];
  type: ChangeRequestType;
  tenantId: string;
  policy?: ApprovalPolicy;
  /** PRICE_ADJUSTMENT: the discount the request asks for, in % of the list rate. */
  discountPct?: number;
}): { allowed: true } | { allowed: false; denial: ChangeDecisionDenial } {
  if (!canApproveChange(params.deciderRoles, params.type, params.tenantId, params.policy ?? DEFAULT_APPROVAL_POLICY, { discountPct: params.discountPct })) {
    return { allowed: false, denial: "NOT_AN_APPROVER" };
  }
  if (params.requesterUserId === params.deciderUserId) return { allowed: false, denial: "SELF_DECISION" };
  return { allowed: true };
}
