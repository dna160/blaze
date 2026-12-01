import { describe, expect, it } from "vitest";

import {
  approvableChangeTypes,
  discountPercent,
  canApproveChange,
  checkChangeDecision,
  DEFAULT_APPROVAL_POLICY,
  resolveApprovalPolicy,
  selfApprovesOnRequest,
  type ChangeRequestType,
} from "../src/rbac/approval-policy.js";
import type { BaseRole, RoleAssignment, RoleScope } from "../src/rbac/capability-matrix.js";

const KBJ = "tenant-kebon-jeruk";
const SETIABUDI = "tenant-setiabudi";

const hold = (role: BaseRole, scope: RoleScope, tenantIds: string[] = [KBJ]): RoleAssignment => ({
  role,
  scope,
  tenantIds: scope === "ORGANIZATION" ? [] : tenantIds,
});

describe("default approval policy (PRD go-live 2 §4.1) — cell by cell", () => {
  // [role, scope] -> may approve CANCEL / CHANGE_START_DATE / PRICE_ADJUSTMENT (within the limit) for a Kebon Jeruk booking.
  const cells: Array<[BaseRole, RoleScope, boolean, boolean, boolean]> = [
    ["ADMIN", "ORGANIZATION", true, true, true], // super admin
    ["ADMIN", "TENANT", false, true, true], // branch admin: date change yes, cancellation no
    ["SUPERVISOR", "ORGANIZATION", false, true, true],
    ["SUPERVISOR", "TENANT", false, true, true],
    ["FINANCE", "ORGANIZATION", false, false, true], // super finance
    ["FINANCE", "TENANT", false, false, true],
    ["STAFF", "ORGANIZATION", false, false, false],
    ["STAFF", "TENANT", false, false, false],
  ];
  for (const [role, scope, cancel, dateChange, price] of cells) {
    it(`${role} x ${scope}: CANCEL=${cancel} CHANGE_START_DATE=${dateChange} PRICE_ADJUSTMENT=${price}`, () => {
      const roles = [hold(role, scope)];
      expect(canApproveChange(roles, "CANCEL", KBJ)).toBe(cancel);
      expect(canApproveChange(roles, "CHANGE_START_DATE", KBJ)).toBe(dateChange);
      expect(canApproveChange(roles, "PRICE_ADJUSTMENT", KBJ)).toBe(price);
      expect(approvableChangeTypes(roles, KBJ)).toEqual([
        ...(cancel ? ["CANCEL"] : []),
        ...(dateChange ? ["CHANGE_START_DATE"] : []),
        ...(price ? ["PRICE_ADJUSTMENT"] : []),
      ]);
    });
  }

  it("a branch-scoped manager only approves for a branch they cover", () => {
    const spvSetiabudi = [hold("SUPERVISOR", "TENANT", [SETIABUDI])];
    expect(canApproveChange(spvSetiabudi, "CHANGE_START_DATE", KBJ)).toBe(false);
    expect(canApproveChange(spvSetiabudi, "CHANGE_START_DATE", SETIABUDI)).toBe(true);
    // Organization scope covers every branch.
    expect(canApproveChange([hold("SUPERVISOR", "ORGANIZATION")], "CHANGE_START_DATE", SETIABUDI)).toBe(true);
    expect(canApproveChange([hold("ADMIN", "ORGANIZATION")], "CANCEL", SETIABUDI)).toBe(true);
  });

  it("nobody with no roles approves anything", () => {
    expect(approvableChangeTypes([], KBJ)).toEqual([]);
  });

  it("a user's roles add up: staff here, supervisor there", () => {
    const roles = [hold("STAFF", "TENANT", [KBJ]), hold("SUPERVISOR", "TENANT", [SETIABUDI])];
    expect(canApproveChange(roles, "CHANGE_START_DATE", KBJ)).toBe(false);
    expect(canApproveChange(roles, "CHANGE_START_DATE", SETIABUDI)).toBe(true);
  });
});

describe("the decider is never the requester", () => {
  const superAdmin = [hold("ADMIN", "ORGANIZATION")];
  const supervisor = [hold("SUPERVISOR", "TENANT")];
  const check = (type: ChangeRequestType, deciderRoles: RoleAssignment[], requesterUserId: string, deciderUserId: string) =>
    checkChangeDecision({ type, deciderRoles, requesterUserId, deciderUserId, tenantId: KBJ });

  it("refuses a decision on one's own request — admins included", () => {
    expect(check("CHANGE_START_DATE", supervisor, "u1", "u1")).toEqual({ allowed: false, denial: "SELF_DECISION" });
    expect(check("CHANGE_START_DATE", superAdmin, "u1", "u1")).toEqual({ allowed: false, denial: "SELF_DECISION" });
    expect(check("CANCEL", superAdmin, "u1", "u1")).toEqual({ allowed: false, denial: "SELF_DECISION" });
  });

  it("allows another approver", () => {
    expect(check("CHANGE_START_DATE", supervisor, "u1", "u2")).toEqual({ allowed: true });
    expect(check("CANCEL", superAdmin, "u1", "u2")).toEqual({ allowed: true });
  });

  it("says 'not an approver' before it says 'your own request'", () => {
    // A supervisor cannot approve a cancellation, theirs or anyone's.
    expect(check("CANCEL", supervisor, "u1", "u2")).toEqual({ allowed: false, denial: "NOT_AN_APPROVER" });
    expect(check("CANCEL", supervisor, "u1", "u1")).toEqual({ allowed: false, denial: "NOT_AN_APPROVER" });
    expect(check("CANCEL", [hold("ADMIN", "TENANT")], "u1", "u2")).toEqual({ allowed: false, denial: "NOT_AN_APPROVER" });
  });
});

describe("the one-step path: a super admin's own cancellation", () => {
  it("self-approves only CANCEL, only for ADMIN x ORGANIZATION", () => {
    expect(selfApprovesOnRequest([hold("ADMIN", "ORGANIZATION")], "CANCEL", KBJ)).toBe(true);
    expect(selfApprovesOnRequest([hold("ADMIN", "ORGANIZATION")], "CHANGE_START_DATE", KBJ)).toBe(false);
    expect(selfApprovesOnRequest([hold("ADMIN", "TENANT")], "CANCEL", KBJ)).toBe(false);
    expect(selfApprovesOnRequest([hold("SUPERVISOR", "ORGANIZATION")], "CANCEL", KBJ)).toBe(false);
    expect(selfApprovesOnRequest([hold("SUPERVISOR", "TENANT")], "CHANGE_START_DATE", KBJ)).toBe(false);
  });

  it("does not apply when the policy takes cancellations away from admins", () => {
    const policy = resolveApprovalPolicy({ CANCEL: { roles: ["FINANCE"], scope: "ORGANIZATION" } });
    expect(selfApprovesOnRequest([hold("ADMIN", "ORGANIZATION")], "CANCEL", KBJ, policy)).toBe(false);
  });

  it("still does not let a tenant admin self-approve when the policy lets tenant admins approve", () => {
    const policy = resolveApprovalPolicy({ CANCEL: { roles: ["ADMIN"], scope: "ANY" } });
    expect(canApproveChange([hold("ADMIN", "TENANT")], "CANCEL", KBJ, policy)).toBe(true);
    expect(selfApprovesOnRequest([hold("ADMIN", "TENANT")], "CANCEL", KBJ, policy)).toBe(false);
  });
});

describe("resolveApprovalPolicy — a stored policy, with defaults per type", () => {
  it("is the default when nothing is stored", () => {
    expect(resolveApprovalPolicy({})).toEqual(DEFAULT_APPROVAL_POLICY);
    expect(resolveApprovalPolicy(null)).toEqual(DEFAULT_APPROVAL_POLICY);
    expect(resolveApprovalPolicy("nonsense")).toEqual(DEFAULT_APPROVAL_POLICY);
  });

  it("applies §12 Q2's other answer: date changes by admins only", () => {
    const policy = resolveApprovalPolicy({ CHANGE_START_DATE: { roles: ["ADMIN"], scope: "ANY" } });
    expect(canApproveChange([hold("SUPERVISOR", "TENANT")], "CHANGE_START_DATE", KBJ, policy)).toBe(false);
    expect(canApproveChange([hold("ADMIN", "TENANT")], "CHANGE_START_DATE", KBJ, policy)).toBe(true);
    // The type that was not set keeps its default.
    expect(policy.CANCEL).toEqual(DEFAULT_APPROVAL_POLICY.CANCEL);
  });

  it("falls back to the default for a malformed rule instead of widening or emptying it", () => {
    for (const bad of [{ roles: [], scope: "ANY" }, { roles: ["OWNER"], scope: "ANY" }, { roles: ["ADMIN"], scope: "EVERYONE" }, { roles: "ADMIN", scope: "ANY" }, 7]) {
      expect(resolveApprovalPolicy({ CANCEL: bad }).CANCEL).toEqual(DEFAULT_APPROVAL_POLICY.CANCEL);
    }
  });
});

describe("negotiated price (PRD go-live 2 §15.1) — who approves which discount", () => {
  // [role, scope] -> may approve 8% (within the default 10% limit) / 10% exactly / 15% (above it).
  const cells: Array<[BaseRole, RoleScope, boolean, boolean, boolean]> = [
    ["ADMIN", "ORGANIZATION", true, true, true], // super admin approves any discount
    ["ADMIN", "TENANT", true, true, false], // branch admin: within the limit only
    ["SUPERVISOR", "ORGANIZATION", true, true, false],
    ["SUPERVISOR", "TENANT", true, true, false],
    ["FINANCE", "ORGANIZATION", true, true, false],
    ["FINANCE", "TENANT", true, true, false],
    ["STAFF", "ORGANIZATION", false, false, false],
    ["STAFF", "TENANT", false, false, false],
  ];
  for (const [role, scope, at8, at10, at15] of cells) {
    it(`${role} x ${scope}: 8%=${at8} 10%=${at10} 15%=${at15}`, () => {
      const roles = [hold(role, scope)];
      expect(canApproveChange(roles, "PRICE_ADJUSTMENT", KBJ, DEFAULT_APPROVAL_POLICY, { discountPct: 8 })).toBe(at8);
      expect(canApproveChange(roles, "PRICE_ADJUSTMENT", KBJ, DEFAULT_APPROVAL_POLICY, { discountPct: 10 })).toBe(at10);
      expect(canApproveChange(roles, "PRICE_ADJUSTMENT", KBJ, DEFAULT_APPROVAL_POLICY, { discountPct: 15 })).toBe(at15);
    });
  }

  it("a branch-scoped approver approves only in a branch they cover", () => {
    const spvSetiabudi = [hold("SUPERVISOR", "TENANT", [SETIABUDI])];
    expect(canApproveChange(spvSetiabudi, "PRICE_ADJUSTMENT", KBJ, DEFAULT_APPROVAL_POLICY, { discountPct: 5 })).toBe(false);
    expect(canApproveChange(spvSetiabudi, "PRICE_ADJUSTMENT", SETIABUDI, DEFAULT_APPROVAL_POLICY, { discountPct: 5 })).toBe(true);
  });

  it("a price above the list rate (negative discount) is within any limit", () => {
    expect(canApproveChange([hold("FINANCE", "TENANT")], "PRICE_ADJUSTMENT", KBJ, DEFAULT_APPROVAL_POLICY, { discountPct: -5 })).toBe(true);
  });

  it("the limit is the organization's to set; a malformed one falls back to 10%", () => {
    const at20 = resolveApprovalPolicy({ priceAdjustment: { maxDiscountPct: 20 } });
    expect(at20.priceAdjustment.maxDiscountPct).toBe(20);
    expect(canApproveChange([hold("SUPERVISOR", "TENANT")], "PRICE_ADJUSTMENT", KBJ, at20, { discountPct: 15 })).toBe(true);
    expect(canApproveChange([hold("SUPERVISOR", "TENANT")], "PRICE_ADJUSTMENT", KBJ, at20, { discountPct: 25 })).toBe(false);
    expect(resolveApprovalPolicy({ priceAdjustment: { maxDiscountPct: "lots" } }).priceAdjustment.maxDiscountPct).toBe(10);
    expect(resolveApprovalPolicy({ priceAdjustment: { maxDiscountPct: 150 } }).priceAdjustment.maxDiscountPct).toBe(10);
    // Who approves above the limit is a rule too; a typo never widens it.
    expect(resolveApprovalPolicy({ priceAdjustment: { aboveLimit: { roles: ["STAFF?"], scope: "ANY" } } }).priceAdjustment.aboveLimit).toEqual({
      roles: ["ADMIN"],
      scope: "ORGANIZATION",
    });
  });

  it("the requester never decides their own price request", () => {
    const spv = [hold("SUPERVISOR", "TENANT")];
    expect(checkChangeDecision({ requesterUserId: "u1", deciderUserId: "u1", deciderRoles: spv, type: "PRICE_ADJUSTMENT", tenantId: KBJ, discountPct: 5 })).toEqual({
      allowed: false,
      denial: "SELF_DECISION",
    });
    expect(checkChangeDecision({ requesterUserId: "u1", deciderUserId: "u2", deciderRoles: spv, type: "PRICE_ADJUSTMENT", tenantId: KBJ, discountPct: 15 })).toEqual({
      allowed: false,
      denial: "NOT_AN_APPROVER",
    });
    expect(checkChangeDecision({ requesterUserId: "u1", deciderUserId: "u2", deciderRoles: spv, type: "PRICE_ADJUSTMENT", tenantId: KBJ, discountPct: 8 })).toEqual({
      allowed: true,
    });
  });

  it("only a super admin's own price request approves itself", () => {
    expect(selfApprovesOnRequest([hold("ADMIN", "ORGANIZATION")], "PRICE_ADJUSTMENT", KBJ, DEFAULT_APPROVAL_POLICY, { discountPct: 30 })).toBe(true);
    expect(selfApprovesOnRequest([hold("ADMIN", "TENANT")], "PRICE_ADJUSTMENT", KBJ, DEFAULT_APPROVAL_POLICY, { discountPct: 5 })).toBe(false);
    expect(selfApprovesOnRequest([hold("SUPERVISOR", "TENANT")], "PRICE_ADJUSTMENT", KBJ, DEFAULT_APPROVAL_POLICY, { discountPct: 5 })).toBe(false);
  });

  it("discountPercent", () => {
    expect(discountPercent(1_000_000, 920_000)).toBe(8);
    expect(discountPercent(1_000_000, 850_000)).toBe(15);
    expect(discountPercent(1_100_000, 1_000_000)).toBe(9.09);
    expect(discountPercent(1_000_000, 1_050_000)).toBe(-5);
    expect(discountPercent(0, 5)).toBe(0);
  });
});
