import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { assetFsm, can, resolveDefaultSignMethod, resolveOfflineSignDays, termEndDate, type RoleAssignment } from "@rentos/domain";
import {
  checkStorageAssetFree,
  computePooledAvailableCount,
  createHeldDeposit,
  syncDepositRefundDue,
  findAvailableNonPooledAsset,
  findAvailablePooledAsset,
  findAvailableStorageAsset,
  generateTermPaymentSchedule,
  listAvailableStorageAssets,
  negotiatedPrice,
  newContractFields,
  UNIT_HOLDING_STATUSES,
  recordDepositHeldEntries,
  reissueTermScheduleSlots,
  recordInvoiceVoidedEntries,
  resolveBlackoutMonths,
  resolveInvoiceLeadDays,
  voidScheduledInvoices,
  type Prisma,
} from "@rentos/database";
import type { CreateBookingResponse, PipelineBookingDto, WalkInBookingRequest, WalkInBookingResponse } from "@rentos/contracts";
import { isKycVerified, zonedDateString, type SignedContractHandling, type SignMethodValue } from "@rentos/contracts";

import { AuditService } from "../audit/audit.service.js";
import { CrmService } from "../crm/crm.service.js";
import { DocumentsService } from "../documents/documents.service.js";
import { FinanceService } from "../finance/finance.service.js";
import { openKycRequestForBooking } from "../kyc/kyc-requests.util.js";
import { NotificationsService, type NotifiableCustomer } from "../notifications/notifications.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import type { ResolvedTenant } from "../tenancy/tenancy.service.js";
import { WebhookDispatcherService } from "../webhook-dispatch/webhook-dispatch.service.js";

import { bookingFsmFor, GuardFailedError, type BookingActivationContext, type BookingStatus } from "./booking-fsm.util.js";
import { pipelineStageFor } from "./booking-pipeline.util.js";

type RateTierValue = "DAILY" | "WEEKLY" | "MONTHLY";

type TxBooking = {
  id: string;
  assetId: string | null;
  priceSnapshot: unknown;
  startDate: Date;
  rateTier: RateTierValue;
};

const DEFAULT_RESERVATION_TTL_HOURS = 48;

/** Booking models whose invoice math needs both ends of the window (nights/days x rate) — see BookingWindow.endDate. */
const BOOKING_MODELS_REQUIRING_END_DATE = new Set(["NIGHTLY", "DURATION_ORDER"]);

/**
 * PRD go-live 2 §4.3 — a start date can move only before the rental is ACTIVE:
 * awaiting approval, or approved (KYC / contract / awaiting first payment).
 */
export const START_DATE_CHANGEABLE_STATUSES: readonly string[] = ["PENDING_APPROVAL", "NEEDS_INFO", "APPROVED"];

/** Statuses from which a booking can still be closed (the FSM's REJECT). ACTIVE leases end through notice or term end. */
export const CANCELLABLE_STATUSES: readonly string[] = ["WAITLISTED", "PENDING_APPROVAL", "APPROVED"];

/** PRD go-live 2 §15 — a price can be negotiated until the rental is over (paid invoices are never rewritten). */
export const PRICE_CHANGEABLE_STATUSES: readonly string[] = ["PENDING_APPROVAL", "NEEDS_INFO", "APPROVED", "ACTIVE", "RENEWING", "SUSPENDED", "NOTICE_GIVEN"];

/** §15.1 — what blocks contract and proforma generation while a price request is pending. */
export const PRICE_UNDER_REVIEW_MESSAGE = "Harga sedang ditinjau / Price under review";

export interface AdjustPriceParams {
  monthlyRate: number;
  appliesTo: "WHOLE_TERM" | "FIRST_N_MONTHS";
  months?: number;
  adminFee?: number;
  signedContract?: SignedContractHandling;
  reason: string;
  changeRequestId: string;
}

export interface AdjustPriceResult {
  bookingId: string;
  listPrice: number;
  agreedPrice: number;
  appliesTo: "WHOLE_TERM" | "FIRST_N_MONTHS";
  months: number | null;
  voidedInvoices: Array<{ id: string; invoiceNumber: string; status: string; totalAmount: string }>;
  issuedInvoices: Array<{ id: string; invoiceNumber: string; status: string; totalAmount: string; periodStart: string | null; periodEnd: string | null; dueDate: string }>;
  contract: { id: string; contractNumber: string | null; version: number; signed: "NOT_SIGNED" | "RESIGN_REQUIRED" | "RECONFIRM_REQUIRED" } | null;
}

/** §4.2 — the message staff see when money has moved (the refund options are P1). */
export const PAYMENT_BLOCKS_CHANGE_MESSAGE = "Ada pembayaran — proses refund manual dulu";

export interface ChangeStartDateParams {
  newStartDate: Date;
  /** Move to this unit (same type and branch) at the same time. */
  assetId?: string | null;
  /** Required when the contract is already signed. */
  signedContract?: SignedContractHandling;
  reason: string;
  changeRequestId?: string;
}

export interface ChangeStartDateResult {
  bookingId: string;
  previousStartDate: string;
  newStartDate: string;
  newEndDate: string | null;
  previousAssetCode: string | null;
  assetCode: string | null;
  unitChanged: boolean;
  voidedInvoices: Array<{ id: string; invoiceNumber: string; status: string; totalAmount: string }>;
  issuedInvoices: Array<{ id: string; invoiceNumber: string; status: string; totalAmount: string; periodStart: string | null; periodEnd: string | null; dueDate: string }>;
  contract: { id: string; contractNumber: string | null; version: number; signed: "NOT_SIGNED" | "RESIGN_REQUIRED" | "RECONFIRM_REQUIRED" } | null;
}

const isoDay = (d: Date | null | undefined): string | null => (d ? d.toISOString().slice(0, 10) : null);

/** The catalogue price, plus the parent's negotiated price when an extension inherits it (§15.2.6). */
function inheritedPriceSnapshot(catalogue: unknown, inherited: Record<string, unknown> | null): unknown {
  if (!inherited) return catalogue;
  const base = (catalogue ?? {}) as Record<string, unknown>;
  return {
    ...base,
    listPrice: base.basePrice,
    overrideMonthlyRate: inherited.overrideMonthlyRate,
    overrideAppliesTo: "WHOLE_TERM",
    ...(inherited.adminFeeOverride !== undefined ? { adminFeeOverride: inherited.adminFeeOverride } : {}),
    ...(inherited.depositFromAgreedRate ? { depositFromAgreedRate: true } : {}),
    priceAdjustmentId: inherited.priceAdjustmentId,
    inheritedFromExtension: true,
  };
}

/** Pipeline columns the workbench shows (PRD v2 §5.1) — everything before activation. */
const PIPELINE_STATUSES = ["WAITLISTED", "PENDING_APPROVAL", "NEEDS_INFO", "APPROVED"] as const;

export interface CreateBookingInput {
  assetTypeId: string;
  startDate: Date;
  /** Checkout/return date — required for NIGHTLY, DURATION_ORDER. Ignored otherwise. */
  endDate?: Date;
  /** RECURRING_LEASE only — MONTHLY is the only tier new bookings accept since PRD v2 D1. */
  rateTier?: RateTierValue;
  /** PRD v2 §4 — storage flow: branch + term. Required for RECURRING_LEASE. */
  locationId?: string;
  termMonths?: number;
  extendsBookingId?: string;
  customerPhone: string;
  customerFullName: string;
  /** Individual or company — drives the KYC set and the PPh question later. */
  customerType?: "INDIVIDUAL" | "BUSINESS";
  /** Required by the contract when customerType is BUSINESS. */
  companyName?: string;
  /** Set when the storefront sent a customer session (Google or a magic link) — the booking is attached to that customer. */
  authenticatedCustomerId?: string;
}

/**
 * A walk-in's WhatsApp number in the stored spelling (+62…): "0812…", "62812…",
 * "+62 812-…" all become "+62812…". Null when it is not a plausible number.
 */
function walkInPhone(raw: string): string | null {
  let digits = raw.replace(/[^\d]/g, "");
  if (digits.startsWith("0")) digits = `62${digits.slice(1)}`;
  else if (digits.startsWith("8")) digits = `62${digits}`;
  if (!/^\d{9,15}$/.test(digits)) return null;
  return `+${digits}`;
}

function formatDateId(d: Date): string {
  return d.toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" });
}

@Injectable()
export class BookingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crm: CrmService,
    private readonly finance: FinanceService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly webhooks: WebhookDispatcherService,
    private readonly documents: DocumentsService,
  ) {}

  /**
   * PRD §7.1.2 booking flow steps 1-5: pick AssetType, soft-reserve a unit,
   * submit for approval. Since PRD v2 §4, RECURRING_LEASE (storage) goes
   * through the branch + size + term flow with date-range availability and
   * a waitlist; NIGHTLY/DURATION_ORDER keep their pre-v2 path unchanged.
   */
  async createBooking(tenant: ResolvedTenant, input: CreateBookingInput): Promise<CreateBookingResponse> {
    const business = { type: input.customerType, companyName: input.companyName };
    const customer = input.authenticatedCustomerId
      ? await this.crm.fillProfile(tenant.id, input.authenticatedCustomerId, {
          phone: input.customerPhone,
          fullName: input.customerFullName,
          business,
        })
      : await this.crm.getOrCreateByPhone(tenant.id, input.customerPhone, input.customerFullName, business);

    const assetTypeProbe = await this.prisma.runInTenantContext(tenant.id, (tx) => tx.assetType.findUnique({ where: { id: input.assetTypeId } }));
    if (!assetTypeProbe || !assetTypeProbe.isPublished) throw new NotFoundException("AssetType not found.");

    if (assetTypeProbe.bookingModel === "RECURRING_LEASE") {
      return this.createStorageBooking(tenant, customer, input);
    }
    return this.createDatedBooking(tenant, customer, input);
  }

  /**
   * PRD go-live 2 §14 — free units of a type for a window, for the walk-in
   * form's unit picker. Same availability rule (blackout included) as the
   * storefront and approval.
   */
  async walkInUnits(tenant: ResolvedTenant, q: { assetTypeId: string; locationId?: string; startDate: string; termMonths: number }) {
    const startDate = new Date(`${q.startDate}T00:00:00.000Z`);
    const blackoutMonths = resolveBlackoutMonths(tenant.featureFlags);
    return this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const assetType = await tx.assetType.findUnique({ where: { id: q.assetTypeId } });
      if (!assetType || assetType.archivedAt) throw new NotFoundException("Ukuran unit tidak ditemukan.");
      if (assetType.bookingModel !== "RECURRING_LEASE") throw new BadRequestException("Pesanan di loket hanya untuk sewa gudang.");
      const free = await listAvailableStorageAssets(tx, assetType.id, q.locationId, { startDate, termMonths: q.termMonths }, { blackoutMonths });
      const held = await this.untrackedHolds(tx, free.map((u) => u.id));
      return { assetTypeId: assetType.id, units: free.filter((u) => !held.has(u.id)) };
    });
  }

  /**
   * Units marked OCCUPIED or RESERVED with no booking behind them — held by a
   * rental order, an import or by hand, which the date-based availability rule
   * cannot see. The storefront and approval have the same blind spot (they
   * read bookings only); at the counter, where staff hand over a key, such a
   * unit is never offered.
   */
  private async untrackedHolds(tx: Prisma.TransactionClient, assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) return new Set();
    const rows = await tx.asset.findMany({
      where: { id: { in: assetIds }, status: { in: ["OCCUPIED", "RESERVED"] } },
      select: { id: true, _count: { select: { bookings: { where: { status: { in: [...UNIT_HOLDING_STATUSES] } } } } } },
    });
    return new Set(rows.filter((r) => r._count.bookings === 0).map((r) => r.id));
  }

  /**
   * PRD go-live 2 §14 — a walk-in entered at the counter. No storefront, no
   * OTP: staff vouch for the customer in person. The unit is the one staff
   * picked, checked for the window exactly as approval checks it.
   *
   * A creator who can approve (supervisor, admin — or staff when the branch's
   * `walkin_staff_auto_approve` flag is on, §12 Q11) gets an APPROVED booking
   * in the same transaction and one audit row "created and approved by";
   * anyone else leaves it in Persetujuan with that unit held, for a one-click
   * approval.
   */
  async createWalkIn(
    tenant: ResolvedTenant,
    actor: { id: string; roleAssignments: RoleAssignment[] },
    input: WalkInBookingRequest,
  ): Promise<WalkInBookingResponse> {
    const startDate = new Date(`${input.startDate}T00:00:00.000Z`);
    const termMonths = input.termMonths;
    const endDate = termEndDate(startDate, termMonths);
    const blackoutMonths = resolveBlackoutMonths(tenant.featureFlags);
    const autoApprove =
      can(actor.roleAssignments, "approve_booking", tenant.id) || tenant.featureFlags.walkin_staff_auto_approve === true;

    // 1. The customer: an existing one, or a new one registered here.
    let customerId = input.customerId;
    if (customerId) {
      const existing = await this.prisma.runInTenantContext(tenant.id, (tx) => tx.customer.findUnique({ where: { id: customerId! } }));
      if (!existing) throw new NotFoundException("Pelanggan tidak ditemukan.");
      if (existing.isBlocklisted) throw new ConflictException("Pelanggan ini diblokir — tidak dapat membuat pesanan baru.");
    } else {
      const phone = walkInPhone(input.customerPhone!);
      if (!phone) throw new BadRequestException("Nomor WhatsApp tidak valid. Contoh: 0812 3456 7890 atau +62 812 3456 7890.");
      const known = await this.prisma.runInTenantContext(tenant.id, (tx) => tx.customer.findUnique({ where: { tenantId_phone: { tenantId: tenant.id, phone } } }));
      const created = await this.crm.getOrCreateByPhone(tenant.id, phone, input.customerFullName, {
        type: input.customerType,
        companyName: input.companyName,
      });
      customerId = created.id;
      if (!known) {
        await this.prisma.runInTenantContext(tenant.id, (tx) =>
          tx.customer.update({
            where: { id: created.id },
            data: {
              createdByUserId: actor.id,
              ...(input.customerType === "BUSINESS" && input.pphWithheld !== undefined ? { pphWithheld: input.pphWithheld } : {}),
            },
          }),
        );
      }
    }
    if (input.doNotMessage !== undefined) {
      await this.prisma.runInTenantContext(tenant.id, (tx) => tx.customer.update({ where: { id: customerId! }, data: { doNotMessage: input.doNotMessage } }));
    }

    // 2. The booking, on the unit staff picked.
    const { booking, assetCode } = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const assetType = await tx.assetType.findUnique({ where: { id: input.assetTypeId } });
      if (!assetType || assetType.archivedAt) throw new NotFoundException("Ukuran unit tidak ditemukan.");
      if (assetType.bookingModel !== "RECURRING_LEASE") throw new BadRequestException("Pesanan di loket hanya untuk sewa gudang.");
      const asset = await tx.asset.findUnique({ where: { id: input.assetId } });
      if (!asset || asset.assetTypeId !== assetType.id) throw new BadRequestException("Unit yang dipilih bukan ukuran ini.");
      if (!asset.locationId) throw new BadRequestException("Unit ini belum punya lokasi cabang.");
      const check = await checkStorageAssetFree(tx, asset, { startDate, termMonths }, { blackoutMonths, customerId });
      const untracked = await this.untrackedHolds(tx, [asset.id, ...check.freeUnits.map((u) => u.id)]);
      check.freeUnits = check.freeUnits.filter((u) => !untracked.has(u.id));
      if (!check.free || untracked.has(asset.id)) {
        throw new ConflictException({
          code: "UNIT_NOT_FREE",
          message: `Unit ${asset.code} tidak tersedia untuk tanggal ini. Unit yang kosong: ${check.freeUnits.map((u) => u.code).join(", ") || "tidak ada"}.`,
          freeUnits: check.freeUnits,
        });
      }

      const fsm = bookingFsmFor("RECURRING_LEASE");
      const submitted = await fsm.fire("DRAFT", "SUBMIT", {} as BookingActivationContext);
      const status = autoApprove ? (await fsm.fire(submitted.to, "APPROVE", {} as BookingActivationContext)).to : submitted.to;
      const created = await tx.booking.create({
        data: {
          tenantId: tenant.id,
          customerId: customerId!,
          assetTypeId: assetType.id,
          assetId: asset.id,
          locationId: asset.locationId,
          bookingModel: "RECURRING_LEASE",
          rateTier: "MONTHLY",
          startDate,
          endDate,
          termMonths,
          priceSnapshot: assetType.pricing as Prisma.InputJsonValue,
          status,
          channel: "WALK_IN",
          createdByUserId: actor.id,
          approvedByUserId: autoApprove ? actor.id : null,
          // Waiting for approval holds the unit like a storefront request; approved needs no hold timer.
          reservedUntil: autoApprove ? null : new Date(Date.now() + DEFAULT_RESERVATION_TTL_HOURS * 60 * 60 * 1000),
        },
      });
      await this.softReserveAsset(tx, asset.id);
      await tx.bookingEvent.create({
        data: {
          tenantId: tenant.id,
          bookingId: created.id,
          fromStatus: null,
          toStatus: status,
          actorType: "USER",
          actorId: actor.id,
          reason: autoApprove ? "Pesanan di loket — dibuat dan disetujui oleh staf yang sama" : "Pesanan di loket — menunggu persetujuan",
        },
      });
      return { booking: created, assetCode: asset.code };
    });

    await this.audit.record({
      tenantId: tenant.id,
      actorUserId: actor.id,
      action: autoApprove ? "BOOKING_WALK_IN_CREATED_AND_APPROVED" : "BOOKING_WALK_IN_CREATED",
      entityType: "Booking",
      entityId: booking.id,
      metadata: { channel: "WALK_IN", assetCode, customerId, createdBy: actor.id, ...(autoApprove ? { approvedBy: actor.id } : {}) },
    });

    // 3. The usual messages, through notify (pause, test allowlist and "don't message" apply).
    const customer = await this.crm.getById(tenant.id, booking.customerId);
    if (autoApprove) {
      const kycRequired = Boolean(tenant.featureFlags.kyc_required) && !isKycVerified(customer.kycStatus);
      await this.notifications.notifyCustomer({
        tenantId: tenant.id,
        tenantSlug: tenant.slug,
        customer,
        templateKey: "booking_approved",
        variables: { customerName: customer.fullName ?? "Customer" },
        link: { purpose: kycRequired ? "KYC" : "BOOKING", next: kycRequired ? "/portal/kyc" : `/portal/bookings/${booking.id}` },
      });
    } else {
      const context = await this.bookingContext(tenant.id, booking.id);
      await this.notifications.notifyCustomer({
        tenantId: tenant.id,
        tenantSlug: tenant.slug,
        customer,
        templateKey: "booking_received",
        variables: {
          customerName: customer.fullName ?? "Customer",
          assetTypeName: context.assetTypeName,
          locationName: context.locationName ?? "",
          startDate: formatDateId(booking.startDate),
          termMonths: String(termMonths),
          position: "",
        },
        link: { purpose: "BOOKING", next: `/portal/bookings/${booking.id}` },
      });
    }

    return { id: booking.id, status: booking.status, customerId: booking.customerId, assetCode, approved: autoApprove };
  }

  /** PRD v2 §4.3/§4.4 — the storage path: term + branch, blackout-aware availability, waitlist instead of a dead end. */
  private async createStorageBooking(
    tenant: ResolvedTenant,
    customer: NotifiableCustomer & { isBlocklisted: boolean; kycStatus: string },
    input: CreateBookingInput,
  ): Promise<CreateBookingResponse> {
    if (input.rateTier && input.rateTier !== "MONTHLY") {
      throw new BadRequestException("Daily and weekly rentals are no longer offered — choose a 1, 3, 6, or 12 month term.");
    }
    if (!input.termMonths || !input.locationId) {
      throw new BadRequestException("A branch and a rental term (1, 3, 6, or 12 months) are required.");
    }
    const termMonths = input.termMonths;
    const locationId = input.locationId;
    const endDate = termEndDate(input.startDate, termMonths);
    const blackoutMonths = resolveBlackoutMonths(tenant.featureFlags);

    const { booking, assetCode, waitlistPosition } = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const assetType = await tx.assetType.findUniqueOrThrow({ where: { id: input.assetTypeId } });
      const location = await tx.location.findUnique({ where: { id: locationId } });
      if (!location) throw new NotFoundException("Location not found.");

      let preferredAssetId: string | undefined;
      let inheritedPrice: Record<string, unknown> | null = null;
      if (input.extendsBookingId) {
        const parent = await tx.booking.findUnique({ where: { id: input.extendsBookingId } });
        if (!parent || parent.customerId !== customer.id) throw new BadRequestException("The booking being extended was not found.");
        preferredAssetId = parent.assetId ?? undefined;
        // PRD go-live 2 §15.2.6 — an extension keeps the agreed rate, unless it was for the first months only.
        const n = negotiatedPrice(parent.priceSnapshot);
        if (n && n.overrideAppliesTo !== "FIRST_N_MONTHS" && parent.assetTypeId === assetType.id) inheritedPrice = n as unknown as Record<string, unknown>;
      }

      const assetId = await findAvailableStorageAsset(
        tx,
        assetType.id,
        locationId,
        { startDate: input.startDate, termMonths },
        { blackoutMonths, customerId: customer.id, extendsBookingId: input.extendsBookingId, preferredAssetId },
      );

      const fsm = bookingFsmFor("RECURRING_LEASE");
      const base = {
        tenantId: tenant.id,
        customerId: customer.id,
        assetTypeId: assetType.id,
        locationId,
        bookingModel: "RECURRING_LEASE" as const,
        rateTier: "MONTHLY" as const,
        startDate: input.startDate,
        endDate,
        termMonths,
        extendsBookingId: input.extendsBookingId,
        priceSnapshot: inheritedPriceSnapshot(assetType.pricing, inheritedPrice) as Prisma.InputJsonValue,
      };

      if (!assetId) {
        // Full is never a dead end (PRD v2 P3): park on the waitlist, hold nothing.
        //
        // Two rows, deliberately. The Booking is the customer-facing record —
        // same customer, same price snapshot, same WhatsApp thread, same
        // workbench card as any other request (P3's actual point). The
        // WaitlistEntry is the queue: it owns the position under a unique
        // (tenant, assetType, position) constraint, the ARMED/FIRED/EXPIRED
        // lifecycle and the payment TTL that stop one non-payer freezing a unit
        // (BUILD-SPEC C5 rules 1 and 3). Counting bookings, as this used to,
        // gives a position that silently renumbers whenever an earlier booking
        // changes status.
        const { to } = await fsm.fire("DRAFT", "WAITLIST", {} as BookingActivationContext);
        const created = await tx.booking.create({ data: { ...base, status: to, waitlistedAt: new Date() } });
        await tx.bookingEvent.create({
          data: { tenantId: tenant.id, bookingId: created.id, toStatus: to, actorType: "CUSTOMER", actorId: customer.id, reason: "No capacity for the requested dates — waitlisted" },
        });
        const lastArmed = await tx.waitlistEntry.findFirst({
          where: { assetTypeId: assetType.id },
          orderBy: { position: "desc" },
          select: { position: true },
        });
        const position = (lastArmed?.position ?? 0) + 1;
        await tx.waitlistEntry.create({
          data: {
            tenantId: tenant.id,
            assetTypeId: assetType.id,
            customerId: customer.id,
            bookingId: created.id,
            locationId,
            requestedStartDate: input.startDate,
            termMonths,
            position,
            status: "ARMED",
            kycVerified: isKycVerified(customer.kycStatus),
            priceSnapshot: assetType.pricing as Prisma.InputJsonValue,
          },
        });
        return { booking: created, assetCode: null as string | null, waitlistPosition: position };
      }

      const { to } = await fsm.fire("DRAFT", "SUBMIT", {} as BookingActivationContext);
      const reservedUntil = new Date(Date.now() + DEFAULT_RESERVATION_TTL_HOURS * 60 * 60 * 1000);
      const created = await tx.booking.create({ data: { ...base, status: to, assetId, reservedUntil } });
      await this.softReserveAsset(tx, assetId);
      await tx.bookingEvent.create({
        data: { tenantId: tenant.id, bookingId: created.id, toStatus: to, actorType: "CUSTOMER", actorId: customer.id, reason: "Booking submitted via storefront" },
      });
      const asset = await tx.asset.findUniqueOrThrow({ where: { id: assetId } });
      return { booking: created, assetCode: asset.code as string | null, waitlistPosition: null as number | null };
    });

    const context = await this.bookingContext(tenant.id, booking.id);
    await this.notifications.notifyCustomer({
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      customer,
      templateKey: waitlistPosition ? "booking_waitlisted" : "booking_received",
      variables: {
        customerName: customer.fullName ?? "Customer",
        assetTypeName: context.assetTypeName,
        locationName: context.locationName ?? "",
        startDate: formatDateId(booking.startDate),
        termMonths: String(termMonths),
        position: waitlistPosition ? String(waitlistPosition) : "",
      },
      link: { purpose: "BOOKING", next: `/portal/bookings/${booking.id}` },
    });

    return { id: booking.id, status: booking.status, waitlistPosition, assetCode };
  }

  /** Pre-v2 path for NIGHTLY / DURATION_ORDER — unchanged behavior. */
  private async createDatedBooking(
    tenant: ResolvedTenant,
    customer: NotifiableCustomer & { isBlocklisted: boolean; kycStatus: string },
    input: CreateBookingInput,
  ): Promise<CreateBookingResponse> {
    const booking = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const assetType = await tx.assetType.findUniqueOrThrow({ where: { id: input.assetTypeId } });
      const requiresEndDate = BOOKING_MODELS_REQUIRING_END_DATE.has(assetType.bookingModel);

      if (requiresEndDate) {
        if (!input.endDate) {
          throw new BadRequestException("An end date is required for this booking.");
        }
        if (input.endDate.getTime() <= input.startDate.getTime()) {
          throw new BadRequestException("End date must be after the start date.");
        }
      }

      // Pooled AssetTypes (isPooled: true, e.g. shared dorm beds) don't
      // hold one specific Asset per booking — capacity is checked as a
      // count over the requested date window instead, and a concrete
      // unit only gets assigned at approval time (see approve()). See
      // docs/HANDOFF.md Session 17.
      let availableAssetId: string | null = null;
      if (assetType.isPooled) {
        const capacity = await computePooledAvailableCount(tx, assetType, input.startDate, input.endDate!);
        if (capacity < 1) {
          throw new ConflictException("No units of this type are currently available for the requested dates.");
        }
      } else {
        const isNightly = assetType.bookingModel === "NIGHTLY";
        const otaWindowStart = isNightly ? input.startDate : null;
        const otaWindowEnd = isNightly ? (input.endDate ?? null) : null;
        const foundAssetId = await findAvailableNonPooledAsset(tx, assetType.id, otaWindowStart, otaWindowEnd);
        if (!foundAssetId) {
          throw new ConflictException("No units of this type are currently available.");
        }
        availableAssetId = foundAssetId;
      }

      const fsm = bookingFsmFor(assetType.bookingModel);
      const reservedUntil = new Date(Date.now() + DEFAULT_RESERVATION_TTL_HOURS * 60 * 60 * 1000);

      const created = await tx.booking.create({
        data: {
          tenantId: tenant.id,
          customerId: customer.id,
          assetTypeId: assetType.id,
          assetId: availableAssetId,
          bookingModel: assetType.bookingModel,
          rateTier: "MONTHLY",
          status: "DRAFT",
          startDate: input.startDate,
          endDate: requiresEndDate ? input.endDate : undefined,
          priceSnapshot: assetType.pricing as Prisma.InputJsonValue,
          reservedUntil,
        },
      });

      const { to } = await fsm.fire("DRAFT", "SUBMIT", {} as BookingActivationContext);
      if (availableAssetId) {
        await assetFsm.fire("AVAILABLE", "RESERVE", undefined);
        await tx.asset.update({ where: { id: availableAssetId }, data: { status: "RESERVED" } });
      }

      const updated = await tx.booking.update({ where: { id: created.id }, data: { status: to }, include: { asset: true } });
      await tx.bookingEvent.create({
        data: {
          tenantId: tenant.id,
          bookingId: created.id,
          toStatus: to,
          actorType: "CUSTOMER",
          actorId: customer.id,
          reason: "Booking submitted via storefront",
        },
      });
      return updated;
    });

    await this.notifications.notifyCustomer({
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      customer,
      templateKey: "booking_received_basic",
      variables: { customerName: customer.fullName ?? "Customer", startDate: formatDateId(booking.startDate) },
      link: { purpose: "BOOKING", next: `/portal/bookings/${booking.id}` },
    });

    return { id: booking.id, status: booking.status, waitlistPosition: null, assetCode: booking.asset?.code ?? null };
  }

  /** The physical floor state (PRD v2 P8): reserve only a unit that's actually free today — a future booking on an occupied unit leaves it OCCUPIED. */
  private async softReserveAsset(tx: Prisma.TransactionClient, assetId: string) {
    const asset = await tx.asset.findUniqueOrThrow({ where: { id: assetId } });
    if (asset.status === "AVAILABLE") {
      await assetFsm.fire("AVAILABLE", "RESERVE", undefined);
      await tx.asset.update({ where: { id: assetId }, data: { status: "RESERVED" } });
    }
  }

  /** Release a unit held by a booking that's leaving the pipeline — only if no other committed booking still holds it physically. */
  private async releaseAsset(tx: Prisma.TransactionClient, assetId: string, exceptBookingId: string) {
    const stillHeld = await tx.booking.count({
      where: { assetId, id: { not: exceptBookingId }, status: { in: ["ACTIVE", "RENEWING", "SUSPENDED", "NOTICE_GIVEN", "DEFAULT", "PAID", "CHECKED_IN", "PICKED_UP"] } },
    });
    if (stillHeld > 0) return;
    const asset = await tx.asset.findUniqueOrThrow({ where: { id: assetId } });
    if (asset.status === "RESERVED" || asset.status === "OCCUPIED") {
      await tx.asset.update({ where: { id: assetId }, data: { status: "AVAILABLE" } });
    }
  }

  private async bookingContext(tenantId: string, bookingId: string) {
    const b = await this.prisma.runInTenantContext(tenantId, (tx) =>
      tx.booking.findUniqueOrThrow({
        where: { id: bookingId },
        include: { assetType: { select: { name: true } }, asset: { select: { code: true } }, location: { select: { name: true, address: true } } },
      }),
    );
    return { assetTypeName: b.assetType.name, assetCode: b.asset?.code ?? null, locationName: b.location?.name ?? null, locationAddress: b.location?.address ?? null };
  }

  /**
   * Sidebar badge count. PENDING_APPROVAL only — NEEDS_INFO sits in the
   * same board column but is waiting on the customer, so badging it would
   * show a number staff cannot act on.
   */
  async countPendingApproval(tenantId: string): Promise<{ pendingApproval: number }> {
    const pendingApproval = await this.prisma.runInTenantContext(tenantId, (tx) => tx.booking.count({ where: { status: "PENDING_APPROVAL" } }));
    return { pendingApproval };
  }

  async listPendingApproval(tenantId: string) {
    return this.prisma.runInTenantContext(tenantId, (tx) =>
      tx.booking.findMany({
        where: { status: "PENDING_APPROVAL" },
        include: { customer: true, assetType: true, asset: true },
        orderBy: { createdAt: "asc" },
      }),
    );
  }

  /**
   * PRD v2 §5.1 — every booking still in the pipeline, with its derived
   * stage and the context each column's card needs (customer, unit,
   * branch, first invoice, contract). Waitlist position is read off the
   * WaitlistEntry queue rather than recomputed by counting cards, so the
   * number a customer was told in their message is the number staff see.
   */
  async listPipeline(tenant: ResolvedTenant): Promise<PipelineBookingDto[]> {
    const kycRequired = Boolean(tenant.featureFlags.kyc_required);
    return this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const bookings = await tx.booking.findMany({
        where: { status: { in: [...PIPELINE_STATUSES] } },
        include: {
          customer: { select: { id: true, fullName: true, phone: true, email: true, kycStatus: true, preferredChannel: true, kycDocuments: { where: { status: "PENDING_REVIEW" }, select: { id: true } } } },
          assetType: { select: { id: true, name: true } },
          asset: { select: { id: true, code: true } },
          location: { select: { id: true, name: true } },
          invoices: { orderBy: [{ scheduleIndex: "asc" }, { issueDate: "asc" }], take: 1, select: { id: true, invoiceNumber: true, status: true, totalAmount: true, dueDate: true } },
          contracts: { orderBy: { createdAt: "desc" }, take: 1, select: { id: true, signedAt: true, unsignedDocumentUrl: true, documentUrl: true } },
        },
        orderBy: { createdAt: "asc" },
      });

      // One query for the whole board: bookingId -> queue position.
      const waitlistPositions = new Map<string, number>(
        (
          await tx.waitlistEntry.findMany({
            where: { status: "ARMED", bookingId: { not: null } },
            select: { bookingId: true, position: true },
          })
        ).map((e) => [e.bookingId!, e.position]),
      );
      return bookings.map((b) => {
        const firstInvoice = b.invoices[0] ?? null;
        const contract = b.contracts[0] ?? null;
        const { stage, detail } = pipelineStageFor({
          status: b.status,
          kycRequired,
          customerKycStatus: b.customer.kycStatus,
          kycRequestedAt: b.kycRequestedAt,
          firstInvoice: firstInvoice ? { status: firstInvoice.status, dueDate: firstInvoice.dueDate } : null,
          contractGeneratedAt: b.contractGeneratedAt,
          pendingKycDocuments: b.customer.kycDocuments.length,
        });
        const waitlistPosition = b.status === "WAITLISTED" ? (waitlistPositions.get(b.id) ?? null) : null;
        return {
          id: b.id,
          status: b.status,
          bookingModel: b.bookingModel,
          assetTypeId: b.assetTypeId,
          assetId: b.assetId,
          customerId: b.customerId,
          startDate: b.startDate.toISOString(),
          endDate: b.endDate?.toISOString() ?? null,
          anchorDay: b.anchorDay,
          rateTier: b.rateTier,
          reservedUntil: b.reservedUntil?.toISOString() ?? null,
          locationId: b.locationId,
          termMonths: b.termMonths,
          extendsBookingId: b.extendsBookingId,
          kycRequestedAt: b.kycRequestedAt?.toISOString() ?? null,
          contractGeneratedAt: b.contractGeneratedAt?.toISOString() ?? null,
          waitlistedAt: b.waitlistedAt?.toISOString() ?? null,
          createdAt: b.createdAt.toISOString(),
          pipelineStage: stage,
          stageDetail: detail,
          waitlistPosition,
          customer: {
            id: b.customer.id,
            fullName: b.customer.fullName,
            phone: b.customer.phone,
            email: b.customer.email,
            kycStatus: b.customer.kycStatus,
            preferredChannel: b.customer.preferredChannel,
          },
          assetType: b.assetType,
          asset: b.asset,
          location: b.location,
          firstInvoice: firstInvoice
            ? { id: firstInvoice.id, invoiceNumber: firstInvoice.invoiceNumber, status: firstInvoice.status, totalAmount: firstInvoice.totalAmount.toString(), dueDate: firstInvoice.dueDate.toISOString() }
            : null,
          contract: contract ? { id: contract.id, signedAt: contract.signedAt?.toISOString() ?? null, hasDocument: Boolean(contract.unsignedDocumentUrl ?? contract.documentUrl) } : null,
          channel: b.channel,
        };
      });
    });
  }

  async getBooking(tenantId: string, bookingId: string) {
    const booking = await this.prisma.runInTenantContext(tenantId, (tx) =>
      tx.booking.findUnique({
        where: { id: bookingId },
        include: { customer: true, assetType: true, asset: true, location: true, events: { orderBy: { createdAt: "asc" } } },
      }),
    );
    if (!booking) throw new NotFoundException("Booking not found.");
    return booking;
  }

  listForCustomer(tenantId: string, customerId: string) {
    return this.prisma.runInTenantContext(tenantId, (tx) =>
      tx.booking.findMany({
        where: { customerId },
        include: { assetType: true, asset: true, location: true },
        orderBy: { createdAt: "desc" },
      }),
    );
  }

  /**
   * Approval workbench: approve (PRD §7.2.1).
   *
   * Term leases (PRD v2 §5.1) only move to APPROVED here — the invoice and
   * contract come later, at "Generate contract + proforma", after KYC. The
   * customer is told the next step (verify identity) with a magic link.
   *
   * NIGHTLY / DURATION_ORDER / legacy leases keep the pre-v2 behavior:
   * approval generates the first invoice + contract and sends the payment
   * link in one message (automation A3).
   */
  async approve(tenant: ResolvedTenant, bookingId: string, approverUserId: string, assetId?: string) {
    const probe = await this.prisma.runInTenantContext(tenant.id, (tx) => tx.booking.findUnique({ where: { id: bookingId } }));
    if (!probe) throw new NotFoundException("Booking not found.");
    if (probe.bookingModel === "RECURRING_LEASE" && probe.termMonths) {
      return this.approveTermLease(tenant, bookingId, approverUserId);
    }

    const { booking, invoice } = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const existing = await tx.booking.findUniqueOrThrow({ where: { id: bookingId } });

      const fsm = bookingFsmFor(existing.bookingModel);
      const { to } = await fsm.fire(existing.status as never, "APPROVE", {} as BookingActivationContext);

      let finalAssetId = assetId ?? existing.assetId;
      if (!finalAssetId) {
        // Pooled bookings never reserve a specific unit at submission
        // (see createBooking) — this is the first point a concrete
        // Asset gets attached. Auto-pick from the pool unless staff
        // passed an explicit assetId above.
        const assetType = await tx.assetType.findUnique({ where: { id: existing.assetTypeId } });
        if (assetType?.isPooled && existing.endDate) {
          const pooledAssetId = await findAvailablePooledAsset(tx, assetType, existing.startDate, existing.endDate);
          if (!pooledAssetId) {
            throw new ConflictException("No units of this type are available for the requested dates.");
          }
          finalAssetId = pooledAssetId;
          await assetFsm.fire("AVAILABLE", "RESERVE", undefined);
          await tx.asset.update({ where: { id: finalAssetId }, data: { status: "RESERVED" } });
        } else {
          throw new BadRequestException("An asset must be assigned before a booking can be approved.");
        }
      }

      const updated = await tx.booking.update({
        where: { id: bookingId },
        data: { status: to, assetId: finalAssetId, approvedByUserId: approverUserId },
      });

      const inv = await this.finance.generateInitialInvoice(tx, tenant.id, tenant.slug, tenant.isPkp, {
        id: updated.id,
        bookingModel: updated.bookingModel,
        customerId: updated.customerId,
        startDate: updated.startDate,
        endDate: updated.endDate,
        anchorDay: updated.anchorDay,
        rateTier: updated.rateTier,
        priceSnapshot: updated.priceSnapshot,
      });

      // Contract is always generated on approval (PRD §5.3) — whether signing it is a hard
      // gate before ACTIVATE depends on the tenant's contract_required feature flag, checked
      // at activation time, not here. Wet-sign PDF upload is v1 scope (PRD §11 ESignProvider).
      await tx.contract.create({
        data: { tenantId: tenant.id, bookingId, templateVersion: "v1", ...(await newContractFields(tx, tenant.id, updated.customerId)) },
      });

      await tx.bookingEvent.create({
        data: {
          tenantId: tenant.id,
          bookingId,
          fromStatus: existing.status,
          toStatus: to,
          actorType: "USER",
          actorId: approverUserId,
          reason: "Approved via console workbench",
        },
      });

      return { booking: updated, invoice: inv };
    });

    const customer = await this.crm.getById(tenant.id, booking.customerId);
    await this.notifications.notifyCustomer({
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      customer,
      templateKey: "booking_approved_payment_link",
      variables: { invoiceNumber: invoice.invoiceNumber, totalAmount: invoice.totalAmount.toString() },
      link: { purpose: "INVOICE", next: `/portal/invoices/${invoice.id}` },
    });
    await this.audit.record({
      tenantId: tenant.id,
      actorUserId: approverUserId,
      action: "BOOKING_APPROVED",
      entityType: "Booking",
      entityId: bookingId,
    });
    await this.webhooks.dispatch(tenant, "booking.approved", {
      bookingId: booking.id,
      bookingModel: booking.bookingModel,
      assetId: booking.assetId,
      customerId: booking.customerId,
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      totalAmount: invoice.totalAmount.toString(),
    });

    return { booking, invoice };
  }

  /** PRD v2 §5.1 stage 1 for term leases: APPROVE only; next step is KYC (or contract, if the tenant doesn't require KYC / it's already verified). */
  private async approveTermLease(tenant: ResolvedTenant, bookingId: string, approverUserId: string) {
    const booking = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const existing = await tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
      if (!existing.assetId) throw new BadRequestException("An asset must be assigned before a booking can be approved — offer the customer a unit first.");
      const fsm = bookingFsmFor(existing.bookingModel);
      const { to } = await fsm.fire(existing.status as never, "APPROVE", {} as BookingActivationContext);
      const updated = await tx.booking.update({ where: { id: bookingId }, data: { status: to, approvedByUserId: approverUserId, reservedUntil: null } });
      await tx.bookingEvent.create({
        data: { tenantId: tenant.id, bookingId, fromStatus: existing.status, toStatus: to, actorType: "USER", actorId: approverUserId, reason: "Approved via console workbench" },
      });
      return updated;
    });

    const customer = await this.crm.getById(tenant.id, booking.customerId);
    const kycRequired = Boolean(tenant.featureFlags.kyc_required) && !isKycVerified(customer.kycStatus);
    await this.notifications.notifyCustomer({
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      customer,
      templateKey: "booking_approved",
      variables: { customerName: customer.fullName ?? "Customer" },
      link: { purpose: kycRequired ? "KYC" : "BOOKING", next: kycRequired ? "/portal/kyc" : `/portal/bookings/${booking.id}` },
    });
    await this.audit.record({ tenantId: tenant.id, actorUserId: approverUserId, action: "BOOKING_APPROVED", entityType: "Booking", entityId: bookingId });
    return { booking, invoice: null };
  }

  /** PRD v2 §5.1 stage 2: send (or re-send) the KYC request with a magic link straight into the upload page. */
  async requestKyc(tenant: ResolvedTenant, bookingId: string, actorUserId: string) {
    let kycVariables: { documents: string; documentsEn: string } | undefined;
    const booking = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const existing = await tx.booking.findUnique({ where: { id: bookingId }, include: { customer: true } });
      if (!existing) throw new NotFoundException("Booking not found.");
      if (existing.status !== "APPROVED") throw new ConflictException(`Booking is ${existing.status} — KYC is requested after approval.`);
      if (isKycVerified(existing.customer.kycStatus)) throw new ConflictException("This customer is already KYC-verified — generate the contract instead.");
      await tx.bookingEvent.create({
        data: { tenantId: tenant.id, bookingId, fromStatus: existing.status, toStatus: existing.status, actorType: "USER", actorId: actorUserId, reason: existing.kycRequestedAt ? "KYC request re-sent" : "KYC requested" },
      });
      // PRD go-live 2 §5.2 — the ask becomes (or joins) the customer's KYC request,
      // and the message lists only what is not on file yet.
      const kyc = await openKycRequestForBooking(tx, {
        tenantId: tenant.id,
        customerId: existing.customerId,
        customerType: existing.customer.type,
        bookingId,
        requestedByUserId: actorUserId,
      });
      kycVariables = kyc.variables;
      return tx.booking.update({ where: { id: bookingId }, data: { kycRequestedAt: new Date() }, include: { customer: true } });
    });

    await this.notifications.notifyCustomer({
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      customer: booking.customer,
      templateKey: "kyc_requested",
      variables: { customerName: booking.customer.fullName ?? "Customer", ...kycVariables },
      link: { purpose: "KYC", next: "/portal/kyc" },
    });
    await this.audit.record({ tenantId: tenant.id, actorUserId, action: "KYC_REQUESTED", entityType: "Booking", entityId: bookingId });
    return booking;
  }

  /**
   * PRD v2 §5.1 stage 3: generate the rental agreement + the whole payment
   * schedule (proforma issued now, later cycles SCHEDULED), render both
   * PDFs, and send the customer a pay-now link. Requires KYC to be
   * satisfied (or not required by the tenant) and a unit assigned.
   */
  async generateContractAndProforma(tenant: ResolvedTenant, bookingId: string, actorUserId: string, options?: { signMethod?: SignMethodValue }) {
    // PRD go-live 2 §5.3 — staff pick how this contract is signed; the branch default otherwise.
    // §14.2 — a walk-in at the counter defaults to signing on paper at the office.
    const channelProbe = await this.prisma.runInTenantContext(tenant.id, (tx) => tx.booking.findUnique({ where: { id: bookingId }, select: { channel: true } }));
    const signMethod: SignMethodValue =
      options?.signMethod ?? (channelProbe?.channel === "WALK_IN" ? "OFFLINE" : resolveDefaultSignMethod(tenant.featureFlags));
    const signDeadlineAt = signMethod === "OFFLINE" ? new Date(Date.now() + resolveOfflineSignDays(tenant.featureFlags) * 86_400_000) : null;
    const blackoutMonths = resolveBlackoutMonths(tenant.featureFlags);
    const leadDays = resolveInvoiceLeadDays(tenant.featureFlags);
    const kycRequired = Boolean(tenant.featureFlags.kyc_required);

    const result = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: { customer: true, assetType: true, asset: true, location: true, invoices: { select: { id: true } } },
      });
      if (!booking) throw new NotFoundException("Booking not found.");
      if (booking.status !== "APPROVED") throw new ConflictException(`Booking is ${booking.status} — the contract is generated after approval.`);
      if (!booking.termMonths) throw new BadRequestException("Only term leases use the contract + proforma step.");
      if (!booking.assetId) throw new BadRequestException("Assign a unit before generating the contract.");
      if (kycRequired && !isKycVerified(booking.customer.kycStatus)) {
        throw new ConflictException("KYC is not verified yet — the contract can be generated once the customer's documents are approved.");
      }
      if (booking.invoices.length > 0) throw new ConflictException("This booking already has its payment schedule.");
      // PRD go-live 2 §15.1 — not while a negotiated price is waiting for its approver.
      const pricePending = await tx.changeRequest.findFirst({ where: { bookingId, type: "PRICE_ADJUSTMENT", status: "PENDING" }, select: { id: true } });
      if (pricePending) throw new ConflictException({ code: "PRICE_UNDER_REVIEW", message: PRICE_UNDER_REVIEW_MESSAGE });

      const contract =
        (await tx.contract.findFirst({ where: { bookingId }, orderBy: { createdAt: "desc" } })) ??
        (await tx.contract.create({
          data: { tenantId: tenant.id, bookingId, templateVersion: "v2-term", ...(await newContractFields(tx, tenant.id, booking.customerId)) },
        }));

      const { proforma, cycles } = await generateTermPaymentSchedule(
        tx,
        tenant.id,
        tenant.slug,
        tenant.isPkp,
        {
          id: booking.id,
          bookingModel: booking.bookingModel,
          customerId: booking.customerId,
          startDate: booking.startDate,
          endDate: booking.endDate,
          anchorDay: booking.anchorDay,
          rateTier: booking.rateTier,
          termMonths: booking.termMonths,
          priceSnapshot: booking.priceSnapshot,
        },
        { leadDays },
      );

      await tx.booking.update({ where: { id: bookingId }, data: { contractGeneratedAt: new Date() } });
      await tx.contract.update({ where: { id: contract.id }, data: { signMethod, signDeadlineAt } });
      await tx.bookingEvent.create({
        data: { tenantId: tenant.id, bookingId, fromStatus: booking.status, toStatus: booking.status, actorType: "USER", actorId: actorUserId, reason: `Contract + proforma ${proforma.invoiceNumber} generated (${1 + cycles.length} payments)` },
      });
      if (signMethod === "OFFLINE") {
        await tx.bookingEvent.create({
          data: { tenantId: tenant.id, bookingId, fromStatus: booking.status, toStatus: booking.status, actorType: "USER", actorId: actorUserId, reason: `Tanda tangan di kantor (offline) — batas ${formatDateId(signDeadlineAt!)}` },
        });
      }
      return { booking, contract, proforma, cycles };
    });

    // PDFs are rendered outside the DB transaction (I/O to storage), then the keys are attached.
    await this.documents.regenerateContract(tenant.id, result.contract.id);
    const proformaKey = await this.documents.store(
      `invoices/${tenant.id}/${result.proforma.id}/proforma.pdf`,
      await this.documents.invoicePdf(tenant.id, result.proforma.id),
    );
    await this.prisma.runInTenantContext(tenant.id, (tx) => tx.invoice.update({ where: { id: result.proforma.id }, data: { documentUrl: proformaKey } }));

    await this.notifications.notifyCustomer({
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      customer: result.booking.customer,
      templateKey: "contract_proforma_ready",
      variables: {
        customerName: result.booking.customer.fullName ?? "Customer",
        invoiceNumber: result.proforma.invoiceNumber,
        totalAmount: result.proforma.totalAmount.toString(),
        dueDate: formatDateId(result.proforma.dueDate),
        assetCode: result.booking.asset?.code ?? "",
      },
      link: { purpose: "INVOICE", next: `/portal/invoices/${result.proforma.id}` },
    });
    await this.audit.record({
      tenantId: tenant.id,
      actorUserId,
      action: "CONTRACT_PROFORMA_GENERATED",
      entityType: "Booking",
      entityId: bookingId,
      metadata: { contractId: result.contract.id, proformaInvoiceId: result.proforma.id, scheduledInvoices: result.cycles.length },
    });
    // The tenant-facing "booking.approved" webhook (Session 20) carries invoice fields, so for
    // term leases it fires here — the moment the invoice actually exists — not at approval.
    await this.webhooks.dispatch(tenant, "booking.approved", {
      bookingId: result.booking.id,
      bookingModel: result.booking.bookingModel,
      assetId: result.booking.assetId,
      customerId: result.booking.customerId,
      invoiceId: result.proforma.id,
      invoiceNumber: result.proforma.invoiceNumber,
      totalAmount: result.proforma.totalAmount.toString(),
    });

    if (signMethod === "OFFLINE") {
      // The customer is told where and by when to sign on paper (§5.3 B).
      await this.notifications.notifyCustomer({
        tenantId: tenant.id,
        tenantSlug: tenant.slug,
        customer: result.booking.customer,
        templateKey: "contract_sign_offline",
        variables: {
          customerName: result.booking.customer.fullName ?? "Customer",
          assetCode: result.booking.asset?.code ?? "-",
          locationName: result.booking.location?.name ?? tenant.name,
          deadline: formatDateId(signDeadlineAt!),
        },
        link: { purpose: "BOOKING", next: `/portal/bookings/${bookingId}` },
      });
    }

    return { contractId: result.contract.id, proformaInvoiceId: result.proforma.id, scheduledInvoices: result.cycles.length, signMethod, signDeadlineAt };
  }

  /** PRD v2 §5.1 waitlist column: staff offer a unit once capacity exists — re-checks availability, reserves, re-enters approval. */
  async offerUnit(tenant: ResolvedTenant, bookingId: string, actorUserId: string, assetId?: string) {
    const blackoutMonths = resolveBlackoutMonths(tenant.featureFlags);
    const booking = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const existing = await tx.booking.findUnique({ where: { id: bookingId }, include: { customer: true } });
      if (!existing) throw new NotFoundException("Booking not found.");
      if (existing.status !== "WAITLISTED") throw new ConflictException(`Booking is ${existing.status}, not waitlisted.`);
      if (!existing.termMonths) throw new BadRequestException("Only term leases can be waitlisted.");

      const chosen =
        assetId ??
        (await findAvailableStorageAsset(
          tx,
          existing.assetTypeId,
          existing.locationId ?? undefined,
          { startDate: existing.startDate, termMonths: existing.termMonths },
          { blackoutMonths, customerId: existing.customerId },
        ));
      if (!chosen) throw new ConflictException("Still no unit free for this customer's dates — try a different branch or date, or wait.");
      const asset = await tx.asset.findUnique({ where: { id: chosen } });
      if (!asset || asset.assetTypeId !== existing.assetTypeId) throw new BadRequestException("That unit is not of the requested type.");

      const fsm = bookingFsmFor(existing.bookingModel);
      const { to } = await fsm.fire(existing.status as never, "OFFER_UNIT", {} as BookingActivationContext);
      const reservedUntil = new Date(Date.now() + DEFAULT_RESERVATION_TTL_HOURS * 60 * 60 * 1000);
      const updated = await tx.booking.update({
        where: { id: bookingId },
        data: { status: to, assetId: chosen, reservedUntil },
        include: { customer: true, asset: true, assetType: true, location: true },
      });
      await this.softReserveAsset(tx, chosen);
      // The queue row leaves the queue with the booking. CONVERTED (not
      // CANCELLED) — this entry got what it was waiting for. Remaining ARMED
      // entries keep their positions; they are ordered relative to each other,
      // and resequencing them here would renumber every customer's "#n" on
      // every offer.
      await tx.waitlistEntry.updateMany({
        where: { bookingId, status: "ARMED" },
        data: { status: "CONVERTED", firedAt: new Date() },
      });
      await tx.bookingEvent.create({
        data: { tenantId: tenant.id, bookingId, fromStatus: existing.status, toStatus: to, actorType: "USER", actorId: actorUserId, reason: `Unit ${asset.code} offered from the waitlist` },
      });
      return updated;
    });

    await this.notifications.notifyCustomer({
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      customer: booking.customer,
      templateKey: "waitlist_unit_offered",
      variables: { customerName: booking.customer.fullName ?? "Customer", assetTypeName: booking.assetType.name, assetCode: booking.asset?.code ?? "", locationName: booking.location?.name ?? "" },
      link: { purpose: "BOOKING", next: `/portal/bookings/${booking.id}` },
    });
    await this.audit.record({ tenantId: tenant.id, actorUserId, action: "WAITLIST_UNIT_OFFERED", entityType: "Booking", entityId: bookingId, metadata: { assetId: booking.assetId } });
    return booking;
  }

  /**
   * Staff decline a request that was never approved (awaiting approval, or on
   * the waitlist). An APPROVED booking is NOT closed here any more (PRD
   * go-live 2 §4): cancelling it takes a change request and an approval — see
   * `cancelBooking`, which ChangeRequestService calls once it is approved.
   */
  async reject(tenant: ResolvedTenant, bookingId: string, approverUserId: string, reason: string) {
    return this.closeBooking(tenant, bookingId, approverUserId, reason, { allowApproved: false });
  }

  /**
   * PRD go-live 2 §4.2 — what an APPROVED cancellation request does: void the
   * unpaid invoices with their ledger reversal, release the unit, tell the
   * customer; 409 when money has moved. Only ChangeRequestService calls this,
   * after the approval policy and the maker-checker rule have been checked.
   */
  async cancelBooking(tenant: ResolvedTenant, bookingId: string, actorUserId: string, reason: string, changeRequestId?: string) {
    return this.closeBooking(tenant, bookingId, actorUserId, reason, { allowApproved: true, changeRequestId });
  }

  /**
   * Why this booking cannot be cancelled right now, or null. Asked when a
   * cancellation is REQUESTED (so staff hear it at once, not from the approver)
   * and again, inside the closing transaction, when it is approved.
   */
  async cancellationBlocker(tenantId: string, bookingId: string): Promise<string | null> {
    return this.prisma.runInTenantContext(tenantId, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: { status: true } });
      if (!booking) throw new NotFoundException("Booking not found.");
      if (!CANCELLABLE_STATUSES.includes(booking.status)) {
        return `Booking berstatus ${booking.status} — hanya booking yang belum aktif yang bisa dibatalkan.`;
      }
      const paid = await this.findInvoiceWithMoney(tx, bookingId);
      return paid ? `${PAYMENT_BLOCKS_CHANGE_MESSAGE} (invoice ${paid.invoiceNumber}).` : null;
    });
  }

  /** An invoice of this booking that money has touched: paid, or a payment recorded / awaiting verification. */
  private async findInvoiceWithMoney(tx: Prisma.TransactionClient, bookingId: string) {
    const invoices = await tx.invoice.findMany({ where: { bookingId }, include: { payments: { select: { status: true } } } });
    return (
      invoices.find(
        (i) => ["PAID", "PARTIALLY_REFUNDED", "REFUNDED", "CREDITED"].includes(i.status) || i.payments.some((p) => p.status === "SUCCEEDED" || p.status === "PENDING"),
      ) ?? null
    );
  }

  /** Void one unpaid invoice of a booking that is being cancelled or re-dated: status, ledger reversal, audit row. */
  private async voidUnpaidInvoice(
    tx: Prisma.TransactionClient,
    tenantId: string,
    invoice: { id: string; status: string; invoiceNumber: string },
    actorUserId: string,
    voidReason: string,
  ) {
    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        status: "VOID",
        voidedAt: new Date(),
        voidedByUserId: actorUserId,
        voidReason,
        // A SCHEDULED invoice only carries a provisional number (SCHEDULED/<booking>/<n>),
        // unique per tenant: free it, or the re-issued schedule could not reuse the slot.
        ...(invoice.status === "SCHEDULED" ? { invoiceNumber: `${invoice.invoiceNumber}/VOID-${invoice.id.slice(0, 8).toUpperCase()}` } : {}),
      },
    });
    // Reverses exactly what was posted at issue — nothing, for a SCHEDULED invoice.
    await recordInvoiceVoidedEntries(tx, tenantId, invoice.id);
    await tx.auditLog.create({
      data: { tenantId, actorUserId, action: "INVOICE_VOID", entityType: "Invoice", entityId: invoice.id, metadata: { reason: voidReason } },
    });
  }

  private async closeBooking(
    tenant: ResolvedTenant,
    bookingId: string,
    actorUserId: string,
    reason: string,
    options: { allowApproved: boolean; changeRequestId?: string },
  ) {
    const { booking, wasApproved } = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const existing = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!existing) throw new NotFoundException("Booking not found.");
      if (existing.status === "APPROVED" && !options.allowApproved) {
        throw new ConflictException({
          code: "CANCELLATION_NEEDS_APPROVAL",
          message: "Booking ini sudah disetujui — pembatalan harus diajukan dan disetujui (Ajukan pembatalan).",
        });
      }

      const fsm = bookingFsmFor(existing.bookingModel);
      const { to } = await fsm.fire(existing.status as never, "REJECT", {} as BookingActivationContext);

      // Cancelling after approval: the booking may already have its contract and
      // proforma. Money that came in is not ours to wave away — refuse, and let
      // finance refund it first (the refund options are PRD go-live 2 §4.2, P1).
      // Unpaid invoices are voided with the booking, so no bill is left open (or
      // reminded) for a rental that will not happen.
      const paid = await this.findInvoiceWithMoney(tx, bookingId);
      if (paid) {
        throw new ConflictException({ code: "PAYMENT_EXISTS", message: `${PAYMENT_BLOCKS_CHANGE_MESSAGE} (invoice ${paid.invoiceNumber}).` });
      }
      const unpaid = await tx.invoice.findMany({ where: { bookingId, status: { in: ["SCHEDULED", "ISSUED", "OVERDUE"] } } });
      for (const invoice of unpaid) {
        await this.voidUnpaidInvoice(tx, tenant.id, invoice, actorUserId, `Booking cancelled: ${reason}`);
      }

      const updated = await tx.booking.update({
        where: { id: bookingId },
        data: { status: to, rejectionReason: reason },
      });

      if (existing.assetId) {
        await this.releaseAsset(tx, existing.assetId, bookingId);
      }
      await tx.bookingEvent.create({
        data: {
          tenantId: tenant.id,
          bookingId,
          fromStatus: existing.status,
          toStatus: to,
          actorType: "USER",
          actorId: actorUserId,
          reason,
          ...(options.changeRequestId ? { metadata: { changeRequestId: options.changeRequestId } } : {}),
        },
      });
      return { booking: updated, wasApproved: existing.status === "APPROVED" };
    });

    const customer = await this.crm.getById(tenant.id, booking.customerId);
    await this.notifications.notifyCustomer({
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      customer,
      // An approved booking that is called off is a cancellation, not a declined request.
      templateKey: wasApproved ? "booking_cancelled" : "booking_rejected",
      variables: { reason },
    });
    await this.audit.record({
      tenantId: tenant.id,
      actorUserId,
      action: wasApproved ? "BOOKING_CANCELLED" : "BOOKING_REJECTED",
      entityType: "Booking",
      entityId: bookingId,
      metadata: { reason, ...(options.changeRequestId ? { changeRequestId: options.changeRequestId } : {}) },
    });
    return booking;
  }

  /**
   * Why this booking's start date cannot be moved right now, or null — the
   * checks that do not depend on the new date. Asked at request time and
   * again inside `changeStartDate`.
   */
  async startDateChangeBlocker(tenantId: string, bookingId: string): Promise<string | null> {
    return this.prisma.runInTenantContext(tenantId, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: { status: true, bookingModel: true, termMonths: true } });
      if (!booking) throw new NotFoundException("Booking not found.");
      return this.startDateChangeBlockerFor(tx, bookingId, booking);
    });
  }

  private async startDateChangeBlockerFor(
    tx: Prisma.TransactionClient,
    bookingId: string,
    booking: { status: string; bookingModel: string; termMonths: number | null },
  ): Promise<string | null> {
    if (!START_DATE_CHANGEABLE_STATUSES.includes(booking.status)) {
      return `Booking berstatus ${booking.status} — tanggal mulai hanya bisa diubah sebelum sewa aktif.`;
    }
    if (booking.bookingModel !== "RECURRING_LEASE" || !booking.termMonths) {
      return "Tanggal mulai hanya bisa diubah untuk sewa berjangka (1, 3, 6 atau 12 bulan).";
    }
    const paid = await this.findInvoiceWithMoney(tx, bookingId);
    return paid ? `${PAYMENT_BLOCKS_CHANGE_MESSAGE} (invoice ${paid.invoiceNumber}).` : null;
  }

  /**
   * Keep the files of a contract version that is about to be re-rendered:
   * copy them to `…-v<n>.pdf` and point that version's entry in
   * `previousVersions` at the copies.
   */
  private async archiveContractVersionFiles(tenantId: string, contractId: string, version: number) {
    const contract = await this.prisma.runInTenantContext(tenantId, (tx) => tx.contract.findUniqueOrThrow({ where: { id: contractId } }));
    const versions = (Array.isArray(contract.previousVersions) ? contract.previousVersions : []) as Array<Record<string, unknown>>;
    const entry = versions.find((v) => v.version === version);
    if (!entry) return;
    let changed = false;
    for (const field of ["unsignedDocumentUrl", "documentUrl"] as const) {
      const key = entry[field];
      if (typeof key !== "string" || !key) continue;
      const bytes = await this.documents.readBytes(key);
      if (!bytes) continue;
      entry[field] = await this.documents.store(key.replace(/\.pdf$/i, "") + `-v${version}.pdf`, bytes);
      changed = true;
    }
    if (changed) {
      await this.prisma.runInTenantContext(tenantId, (tx) => tx.contract.update({ where: { id: contractId }, data: { previousVersions: versions as Prisma.InputJsonValue } }));
    }
  }

  /** Units of the booking's type and branch that are free for it from `newStartDate` — its own hold left out. */
  async unitsFreeForStartDate(tenant: ResolvedTenant, bookingId: string, newStartDate: Date) {
    const blackoutMonths = resolveBlackoutMonths(tenant.featureFlags);
    return this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!booking) throw new NotFoundException("Booking not found.");
      if (!booking.termMonths) throw new BadRequestException("Tanggal mulai hanya bisa diubah untuk sewa berjangka.");
      const units = await listAvailableStorageAssets(
        tx,
        booking.assetTypeId,
        booking.locationId ?? undefined,
        { startDate: newStartDate, termMonths: booking.termMonths },
        { blackoutMonths, customerId: booking.customerId, extendsBookingId: booking.extendsBookingId ?? undefined, excludeBookingId: booking.id },
      );
      return {
        newStartDate: isoDay(newStartDate)!,
        currentUnitFree: units.some((u) => u.id === booking.assetId),
        units: units.map((u) => ({ id: u.id, code: u.code, current: u.id === booking.assetId })),
      };
    });
  }

  /**
   * A new version of the same agreement (same number) after its dates or its
   * price changed (PRD go-live 2 §4.3 step 4, §15.2.4). The superseded version
   * is listed in `previousVersions`. A signed contract: RESIGN clears the
   * signature, RECONFIRM keeps it and asks staff to confirm again. An offline
   * contract still to be signed gets a fresh signing window.
   */
  private async bumpContractVersion(
    tx: Prisma.TransactionClient,
    tenant: ResolvedTenant,
    contract: Prisma.ContractGetPayload<object>,
    opts: { reason: string; startDateIso: string; signedContract?: SignedContractHandling },
  ): Promise<ChangeStartDateResult["contract"]> {
    const contractSigned = Boolean(contract.signedAt);
    const previous = Array.isArray(contract.previousVersions) ? (contract.previousVersions as Prisma.JsonArray) : [];
    const archived = {
      version: contract.version,
      replacedAt: new Date().toISOString(),
      reason: opts.reason,
      startDate: opts.startDateIso,
      unsignedDocumentUrl: contract.unsignedDocumentUrl,
      documentUrl: contract.documentUrl,
      signedAt: contract.signedAt?.toISOString() ?? null,
      signedByName: contract.signedByName,
      confirmedAt: contract.confirmedAt?.toISOString() ?? null,
    };
    const resign = contractSigned && opts.signedContract === "RESIGN";
    const reconfirm = contractSigned && opts.signedContract === "RECONFIRM";
    await tx.contract.update({
      where: { id: contract.id },
      data: {
        version: contract.version + 1,
        previousVersions: [...previous, archived] as Prisma.InputJsonValue,
        ...(resign
          ? {
              // The customer signs the new version: the old signature does not carry over.
              signedAt: null,
              signedByName: null,
              signatureImageKey: null,
              signatureIp: null,
              signatureUserAgent: null,
              esignStatus: null,
              esignEnvelopeId: null,
              documentUrl: null,
              confirmedAt: null,
              confirmedByUserId: null,
            }
          : {}),
        // The signature stands; staff confirm the changed agreement again.
        ...(reconfirm ? { confirmedAt: null, confirmedByUserId: null } : {}),
        // Owner, 2026-11-23: an offline contract that still has to be signed gets a
        // fresh signing window from the moment the change is approved.
        ...(contract.signMethod === "OFFLINE" && (!contractSigned || resign)
          ? { signDeadlineAt: new Date(Date.now() + resolveOfflineSignDays(tenant.featureFlags) * 86_400_000) }
          : {}),
      },
    });
    return {
      id: contract.id,
      contractNumber: contract.contractNumber,
      version: contract.version + 1,
      signed: resign ? "RESIGN_REQUIRED" : reconfirm ? "RECONFIRM_REQUIRED" : "NOT_SIGNED",
    };
  }

  /** After a change: re-render the contract (its previous files kept aside) and the new proforma's PDF. */
  private async refreshChangedDocuments(
    tenantId: string,
    contract: ChangeStartDateResult["contract"],
    proforma: { id: string } | null,
  ) {
    if (contract) {
      // regenerateContract writes to the same storage keys, so the superseded
      // version's files are copied aside first — the signed one above all.
      await this.archiveContractVersionFiles(tenantId, contract.id, contract.version - 1);
      await this.documents.regenerateContract(tenantId, contract.id);
    }
    if (proforma) {
      const proformaKey = await this.documents.store(`invoices/${tenantId}/${proforma.id}/proforma.pdf`, await this.documents.invoicePdf(tenantId, proforma.id));
      await this.prisma.runInTenantContext(tenantId, (tx) => tx.invoice.update({ where: { id: proforma.id }, data: { documentUrl: proformaKey } }));
    }
  }

  // ------------------------------------------------------------------ §15 price

  /** Why this booking's price cannot be changed now, or null (PRD go-live 2 §15). */
  async priceChangeBlocker(tenantId: string, bookingId: string): Promise<string | null> {
    return this.prisma.runInTenantContext(tenantId, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: { status: true, bookingModel: true } });
      if (!booking) throw new NotFoundException("Booking not found.");
      return PRICE_CHANGEABLE_STATUSES.includes(booking.status) && booking.bookingModel === "RECURRING_LEASE"
        ? null
        : `Booking berstatus ${booking.status} — harga hanya bisa disesuaikan untuk sewa yang belum selesai.`;
    });
  }

  /**
   * PRD go-live 2 §15.2 — what an approved PRICE_ADJUSTMENT does.
   *
   *  1. The agreed price is written into `Booking.priceSnapshot` (the list
   *     rate stays as `basePrice`/`listPrice`, for reporting); every invoice
   *     generated from now on bills it (toPricingConfig honours it).
   *  2. No schedule yet (before the contract): nothing else — generation uses it.
   *  3. Unpaid issued/scheduled invoices are voided ("Harga disesuaikan") and
   *     their slots re-issued at the agreed price: an issued one with a real
   *     number in the same series, a scheduled one as scheduled. Paid invoices
   *     are never rewritten (a difference on them is a credit note, P1).
   *  4. A generated contract gets a new version, as a date change does.
   */
  async adjustPrice(tenant: ResolvedTenant, bookingId: string, actorUserId: string, params: AdjustPriceParams): Promise<AdjustPriceResult> {
    const leadDays = resolveInvoiceLeadDays(tenant.featureFlags);
    const depositNegotiable = tenant.featureFlags.depositNegotiable === true;
    const outcome = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId }, include: { customer: true, asset: true } });
      if (!booking) throw new NotFoundException("Booking not found.");
      if (!PRICE_CHANGEABLE_STATUSES.includes(booking.status) || booking.bookingModel !== "RECURRING_LEASE") {
        throw new ConflictException({ code: "PRICE_NOT_CHANGEABLE", message: `Booking berstatus ${booking.status} — harga tidak bisa disesuaikan lagi.` });
      }
      const contract = await tx.contract.findFirst({ where: { bookingId }, orderBy: { createdAt: "desc" } });
      const contractGenerated = Boolean(contract && (booking.contractGeneratedAt || contract.unsignedDocumentUrl || contract.documentUrl));
      if (contract?.signedAt && !params.signedContract) {
        throw new BadRequestException({
          code: "SIGNED_CONTRACT_DECISION_REQUIRED",
          message: "Kontrak sudah ditandatangani — pilih: tanda tangan ulang, atau konfirmasi ulang oleh staf.",
        });
      }

      // 1. The price.
      const before = (booking.priceSnapshot ?? {}) as Record<string, unknown>;
      const listPrice = Number(before.listPrice ?? before.basePrice ?? 0);
      const snapshot: Record<string, unknown> = {
        ...before,
        listPrice,
        overrideMonthlyRate: params.monthlyRate,
        overrideAppliesTo: params.appliesTo,
        overrideMonths: params.appliesTo === "FIRST_N_MONTHS" ? params.months : undefined,
        adminFeeOverride: params.adminFee,
        priceAdjustmentId: params.changeRequestId,
        depositFromAgreedRate: depositNegotiable || undefined,
      };
      for (const k of Object.keys(snapshot)) if (snapshot[k] === undefined) delete snapshot[k];
      const updated = await tx.booking.update({ where: { id: bookingId }, data: { priceSnapshot: snapshot as Prisma.InputJsonValue } });

      // 3. Unpaid invoices of the schedule, re-issued at the agreed price.
      const voidReason = `Harga disesuaikan: ${params.reason}`;
      const unpaid = await tx.invoice.findMany({
        where: { bookingId, status: { in: ["SCHEDULED", "ISSUED", "OVERDUE"] }, payments: { none: { status: { in: ["SUCCEEDED", "PENDING"] } } } },
        orderBy: { scheduleIndex: "asc" },
      });
      let reissued: Awaited<ReturnType<typeof reissueTermScheduleSlots>> = [];
      if (unpaid.length > 0 && booking.termMonths) {
        const slots = unpaid
          .filter((i) => i.scheduleIndex !== null)
          .map((i) => ({ scheduleIndex: i.scheduleIndex!, issued: i.status !== "SCHEDULED", dueDate: i.dueDate }));
        for (const invoice of unpaid.filter((i) => i.scheduleIndex !== null)) await this.voidUnpaidInvoice(tx, tenant.id, invoice, actorUserId, voidReason);
        reissued = await reissueTermScheduleSlots(
          tx,
          tenant.id,
          tenant.slug,
          tenant.isPkp,
          {
            id: updated.id,
            bookingModel: updated.bookingModel,
            customerId: updated.customerId,
            startDate: updated.startDate,
            endDate: updated.endDate,
            anchorDay: updated.anchorDay,
            rateTier: updated.rateTier,
            termMonths: booking.termMonths,
            priceSnapshot: updated.priceSnapshot,
          },
          slots,
          { leadDays },
        );
        const replacement = new Map(reissued.map((r) => [r.scheduleIndex, r.id] as const));
        for (const old of unpaid) {
          const by = replacement.get(old.scheduleIndex);
          if (by) await tx.invoice.update({ where: { id: old.id }, data: { supersededByInvoiceId: by } });
        }
      }

      // 4. The contract carries the agreed rate: a new version.
      const contractOutcome =
        contract && contractGenerated
          ? await this.bumpContractVersion(tx, tenant, contract, { reason: voidReason, startDateIso: isoDay(booking.startDate)!, signedContract: params.signedContract })
          : null;

      await tx.bookingEvent.create({
        data: {
          tenantId: tenant.id,
          bookingId,
          fromStatus: booking.status,
          toStatus: booking.status,
          actorType: "USER",
          actorId: actorUserId,
          reason: `Harga disesuaikan: Rp ${listPrice.toLocaleString("id-ID")} -> Rp ${params.monthlyRate.toLocaleString("id-ID")}/bulan${
            params.appliesTo === "FIRST_N_MONTHS" ? ` (${params.months} bulan pertama)` : ""
          }: ${params.reason}`,
          metadata: { changeRequestId: params.changeRequestId, listPrice, agreedPrice: params.monthlyRate, appliesTo: params.appliesTo, months: params.months ?? null },
        },
      });

      const row = (i: { id: string; invoiceNumber: string; status: string; totalAmount: Prisma.Decimal; periodStart: Date | null; periodEnd: Date | null; dueDate: Date }) => ({
        id: i.id,
        invoiceNumber: i.invoiceNumber,
        status: i.status,
        totalAmount: i.totalAmount.toString(),
        periodStart: isoDay(i.periodStart),
        periodEnd: isoDay(i.periodEnd),
        dueDate: isoDay(i.dueDate)!,
      });
      const result: AdjustPriceResult = {
        bookingId,
        listPrice,
        agreedPrice: params.monthlyRate,
        appliesTo: params.appliesTo,
        months: params.months ?? null,
        voidedInvoices: unpaid.filter((i) => i.scheduleIndex !== null).map((i) => ({ id: i.id, invoiceNumber: i.invoiceNumber, status: i.status, totalAmount: i.totalAmount.toString() })),
        issuedInvoices: reissued.map(row),
        contract: contractOutcome,
      };
      const proforma = reissued.find((r) => r.scheduleIndex === 0 && r.status !== "SCHEDULED") ?? null;
      return { result, proforma };
    });

    await this.refreshChangedDocuments(tenant.id, outcome.result.contract, outcome.proforma);
    await this.audit.record({
      tenantId: tenant.id,
      actorUserId,
      action: "BOOKING_PRICE_ADJUSTED",
      entityType: "Booking",
      entityId: bookingId,
      metadata: { ...outcome.result, reason: params.reason, changeRequestId: params.changeRequestId },
    });
    return outcome.result;
  }

  /**
   * PRD go-live 2 §4.3 — move a booking's start (check-in) date. Called by
   * ChangeRequestService once the request is approved.
   *
   *  1. `startDate` moves and the term end moves with it.
   *  2. The unit is re-checked for the new window, blackout included (the
   *     booking's own hold left out). Not free -> 409 UNIT_NOT_FREE carrying
   *     the units that are; nothing changes, so the request stays pending and
   *     the requester can pick another unit (`assetId`).
   *  3. Unpaid issued / scheduled invoices are voided (ledger reversal) and
   *     the schedule is issued again for the new periods — same amounts, new
   *     numbers from the branch's counters.
   *  4. A generated contract becomes a new version. If it was signed, the
   *     request says which: RESIGN (the signature is dropped, the customer
   *     signs the new version) or RECONFIRM (the signature stays, the staff
   *     confirmation is cleared and has to be given again).
   *  5. The customer is told: `booking_date_changed`.
   */
  async changeStartDate(tenant: ResolvedTenant, bookingId: string, actorUserId: string, params: ChangeStartDateParams): Promise<ChangeStartDateResult> {
    const blackoutMonths = resolveBlackoutMonths(tenant.featureFlags);
    const leadDays = resolveInvoiceLeadDays(tenant.featureFlags);
    const newStart = params.newStartDate;
    const newStartIso = isoDay(newStart)!;
    if (newStartIso < zonedDateString(new Date(), tenant.timezone || "Asia/Jakarta")) {
      throw new BadRequestException("Tanggal mulai yang baru tidak boleh sebelum hari ini.");
    }

    const outcome = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId }, include: { customer: true, asset: true } });
      if (!booking) throw new NotFoundException("Booking not found.");
      const blocker = await this.startDateChangeBlockerFor(tx, bookingId, booking);
      if (blocker) throw new ConflictException({ code: blocker.startsWith(PAYMENT_BLOCKS_CHANGE_MESSAGE) ? "PAYMENT_EXISTS" : "START_DATE_NOT_CHANGEABLE", message: blocker });
      const termMonths = booking.termMonths!;
      const previousStartIso = isoDay(booking.startDate)!;
      const targetAssetId = params.assetId ?? booking.assetId;
      const unitChanged = Boolean(params.assetId && params.assetId !== booking.assetId);
      if (newStartIso === previousStartIso && !unitChanged) throw new BadRequestException("Tanggal mulai yang baru sama dengan yang sekarang.");
      if (!targetAssetId) throw new BadRequestException("Booking ini belum punya unit — tawarkan unit dulu.");

      // 2. The unit, for the new window.
      const target = await tx.asset.findUnique({ where: { id: targetAssetId } });
      if (!target) throw new NotFoundException("Unit tidak ditemukan.");
      if (target.assetTypeId !== booking.assetTypeId || (booking.locationId && target.locationId !== booking.locationId)) {
        throw new BadRequestException("Unit pengganti harus bertipe dan bercabang sama dengan booking ini.");
      }
      const availability = await checkStorageAssetFree(
        tx,
        { id: target.id, assetTypeId: target.assetTypeId, locationId: booking.locationId },
        { startDate: newStart, termMonths },
        { blackoutMonths, customerId: booking.customerId, extendsBookingId: booking.extendsBookingId ?? undefined, excludeBookingId: booking.id },
      );
      if (!availability.free) {
        throw new ConflictException({
          code: "UNIT_NOT_FREE",
          message: `Unit ${target.code} tidak tersedia untuk ${termMonths} bulan mulai ${newStartIso}. Pilih unit lain atau tanggal lain.`,
          unit: { id: target.id, code: target.code },
          freeUnits: availability.freeUnits,
        });
      }

      // 4 (check first, change later). A signed contract needs a decision.
      const contract = await tx.contract.findFirst({ where: { bookingId }, orderBy: { createdAt: "desc" } });
      const contractGenerated = Boolean(contract && (booking.contractGeneratedAt || contract.unsignedDocumentUrl || contract.documentUrl));
      const contractSigned = Boolean(contract?.signedAt);
      if (contractSigned && !params.signedContract) {
        throw new BadRequestException({
          code: "SIGNED_CONTRACT_DECISION_REQUIRED",
          message: "Kontrak sudah ditandatangani — pilih: tanda tangan ulang, atau konfirmasi ulang oleh staf.",
        });
      }

      // 1. The dates (and the unit, when it changes).
      const newEnd = termEndDate(newStart, termMonths);
      if (unitChanged && booking.assetId) await this.releaseAsset(tx, booking.assetId, bookingId);
      const updated = await tx.booking.update({ where: { id: bookingId }, data: { startDate: newStart, endDate: newEnd, assetId: target.id } });
      if (unitChanged) await this.softReserveAsset(tx, target.id);
      // A deposit's refund falls due from the lease end, which just moved (PRD go-live 2 §3.1).
      await syncDepositRefundDue(tx, bookingId);

      // 3. The proforma and the schedule.
      const voidReason = `Tanggal mulai diubah ${previousStartIso} -> ${newStartIso}: ${params.reason}`;
      const unpaid = await tx.invoice.findMany({ where: { bookingId, status: { in: ["SCHEDULED", "ISSUED", "OVERDUE"] } }, orderBy: { scheduleIndex: "asc" } });
      for (const invoice of unpaid) await this.voidUnpaidInvoice(tx, tenant.id, invoice, actorUserId, voidReason);
      let reissued: Awaited<ReturnType<typeof generateTermPaymentSchedule>> | null = null;
      if (unpaid.length > 0) {
        reissued = await generateTermPaymentSchedule(
          tx,
          tenant.id,
          tenant.slug,
          tenant.isPkp,
          {
            id: updated.id,
            bookingModel: updated.bookingModel,
            customerId: updated.customerId,
            startDate: updated.startDate,
            endDate: updated.endDate,
            anchorDay: updated.anchorDay,
            rateTier: updated.rateTier,
            termMonths,
            priceSnapshot: updated.priceSnapshot,
          },
          { leadDays },
        );
        // Each voided invoice points at the one that replaced it (same slot of the schedule).
        const replacement = new Map<number | null, string>([[0, reissued.proforma.id], ...reissued.cycles.map((c) => [c.scheduleIndex, c.id] as [number | null, string])]);
        for (const old of unpaid) {
          const by = replacement.get(old.scheduleIndex ?? 0);
          if (by) await tx.invoice.update({ where: { id: old.id }, data: { supersededByInvoiceId: by } });
        }
      }

      // 4. The contract: a new version of the same agreement (same number).
      const contractOutcome: ChangeStartDateResult["contract"] =
        contract && contractGenerated
          ? await this.bumpContractVersion(tx, tenant, contract, { reason: voidReason, startDateIso: previousStartIso, signedContract: params.signedContract })
          : null;

      await tx.bookingEvent.create({
        data: {
          tenantId: tenant.id,
          bookingId,
          fromStatus: booking.status,
          toStatus: booking.status,
          actorType: "USER",
          actorId: actorUserId,
          reason: `Tanggal mulai diubah ${previousStartIso} -> ${newStartIso}${unitChanged ? `, unit ${booking.asset?.code ?? "-"} -> ${target.code}` : ""}: ${params.reason}`,
          metadata: { ...(params.changeRequestId ? { changeRequestId: params.changeRequestId } : {}), previousStartDate: previousStartIso, newStartDate: newStartIso },
        },
      });

      const invoiceRow = (i: { id: string; invoiceNumber: string; status: string; totalAmount: Prisma.Decimal; periodStart: Date | null; periodEnd: Date | null; dueDate: Date }) => ({
        id: i.id,
        invoiceNumber: i.invoiceNumber,
        status: i.status,
        totalAmount: i.totalAmount.toString(),
        periodStart: isoDay(i.periodStart),
        periodEnd: isoDay(i.periodEnd),
        dueDate: isoDay(i.dueDate)!,
      });
      const result: ChangeStartDateResult = {
        bookingId,
        previousStartDate: previousStartIso,
        newStartDate: newStartIso,
        newEndDate: isoDay(newEnd),
        previousAssetCode: booking.asset?.code ?? null,
        assetCode: target.code,
        unitChanged,
        voidedInvoices: unpaid.map((i) => ({ id: i.id, invoiceNumber: i.invoiceNumber, status: i.status, totalAmount: i.totalAmount.toString() })),
        issuedInvoices: reissued ? [invoiceRow(reissued.proforma), ...reissued.cycles.map(invoiceRow)] : [],
        contract: contractOutcome,
      };
      return { result, customer: booking.customer, previousStart: booking.startDate, proforma: reissued?.proforma ?? null };
    });

    // PDFs are rendered outside the DB transaction (I/O to storage), as in generateContractAndProforma.
    await this.refreshChangedDocuments(tenant.id, outcome.result.contract, outcome.proforma);

    const signed = outcome.result.contract?.signed;
    const next = outcome.proforma
      ? {
          id: `Tagihan baru ${outcome.proforma.invoiceNumber} sudah diterbitkan, jatuh tempo ${formatDateId(outcome.proforma.dueDate)}; tagihan lama tidak berlaku.`,
          en: `A new invoice ${outcome.proforma.invoiceNumber} has been issued, due ${isoDay(outcome.proforma.dueDate)}; the earlier one no longer applies.`,
        }
      : { id: "Tidak ada tagihan yang berubah.", en: "No invoice has changed." };
    const sign =
      signed === "RESIGN_REQUIRED"
        ? { id: " Mohon tanda tangani ulang perjanjian sewa yang baru.", en: " Please sign the updated rental agreement." }
        : signed === "RECONFIRM_REQUIRED"
          ? { id: " Perjanjian sewa Anda diperbarui dengan tanggal baru.", en: " Your rental agreement has been updated with the new date." }
          : { id: "", en: "" };
    await this.notifications.notifyCustomer({
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      customer: outcome.customer,
      templateKey: "booking_date_changed",
      variables: {
        customerName: outcome.customer.fullName ?? "Pelanggan",
        assetCode: outcome.result.assetCode ?? "",
        previousStartDate: formatDateId(outcome.previousStart),
        newStartDate: formatDateId(newStart),
        nextStep: `${next.id}${sign.id}`,
        nextStepEn: `${next.en}${sign.en}`,
      },
      link: { purpose: "BOOKING", next: `/portal/bookings/${bookingId}` },
    });
    await this.audit.record({
      tenantId: tenant.id,
      actorUserId,
      action: "BOOKING_START_DATE_CHANGED",
      entityType: "Booking",
      entityId: bookingId,
      metadata: { ...outcome.result, reason: params.reason, ...(params.changeRequestId ? { changeRequestId: params.changeRequestId } : {}) },
    });
    return outcome.result;
  }

  /**
   * The APPROVED -> ACTIVE triple-AND guard (PRD §8.1) has two independent
   * async gates that can complete in either order: payment and contract
   * signing. `contractRequired` reads the tenant's `contract_required`
   * feature flag (default off — v1 contract upload has no UI/gate unless a
   * tenant opts in); when it's on, `contractSigned` reflects whether this
   * booking's Contract row (created at approve() time) has a `signedAt`.
   */
  private async computeActivationContext(
    tx: Prisma.TransactionClient,
    tenant: ResolvedTenant,
    booking: TxBooking,
  ): Promise<BookingActivationContext> {
    const featureFlags = (tenant.featureFlags ?? {}) as Record<string, unknown>;
    const contractRequired = Boolean(featureFlags.contract_required);
    let contractSigned = true;
    if (contractRequired) {
      const contract = await tx.contract.findFirst({ where: { bookingId: booking.id }, orderBy: { createdAt: "desc" } });
      contractSigned = Boolean(contract?.signedAt);
    }
    return { contractRequired, contractSigned, firstInvoicePaid: true, unitAssigned: Boolean(booking.assetId) };
  }

  /** Shared tail once an APPROVED -> ACTIVE transition is confirmed legal: move-in, deposit, audit trail. */
  private async finalizeActivation(
    tx: Prisma.TransactionClient,
    tenant: ResolvedTenant,
    booking: TxBooking,
    to: BookingStatus,
    depositLine?: { amount: Prisma.Decimal | string },
  ) {
    // Fixed-term (DAILY/WEEKLY rateTier) bookings never get an anchorDay:
    // that's what excludes them from the recurring-invoice worker job's
    // `anchorDay: { not: null } }` cycle-generation query — they're a
    // one-invoice booking, not an indefinite lease. Only MONTHLY tier
    // (the original indefinite lease, and v2 term leases) gets one.
    let anchorDay: number | null = null;
    if (booking.rateTier === "MONTHLY") {
      const priceSnapshot = booking.priceSnapshot as { prorationRule?: "ANCHOR_DATE" | "FULL_FIRST_PERIOD" };
      anchorDay = priceSnapshot.prorationRule === "FULL_FIRST_PERIOD" ? 1 : booking.startDate.getDate();
    }
    await tx.booking.update({ where: { id: booking.id }, data: { status: to, anchorDay } });

    if (booking.assetId) {
      const asset = await tx.asset.findUniqueOrThrow({ where: { id: booking.assetId } });
      if (asset.status === "RESERVED") await assetFsm.fire("RESERVED", "MOVE_IN", undefined);
      await tx.asset.update({ where: { id: booking.assetId }, data: { status: "OCCUPIED" } });
    }

    if (depositLine) {
      await this.recordDepositIfNeeded(tx, tenant.id, booking.id, depositLine.amount.toString());
    }

    await tx.bookingEvent.create({
      data: { tenantId: tenant.id, bookingId: booking.id, toStatus: to, actorType: "SYSTEM", reason: "Activation gates satisfied" },
    });
  }

  /**
   * Fired when an invoice tied to this booking gets paid (payments module
   * calls this after confirming payment — see PaymentsService). Dispatches
   * to the correct FSM event based on current status: first payment
   * activates the lease (triple-AND guard) — UNLESS the tenant requires a
   * signed contract and it isn't signed yet, in which case this is a
   * legitimate non-error outcome: the invoice is still marked PAID by the
   * caller, the booking just stays APPROVED until
   * tryActivateAfterContractSigned() completes the other gate. A cycle
   * payment un-suspends or completes a renewal (no contract gate there —
   * that's only checked on first activation).
   */
  async handleInvoicePaid(tenant: ResolvedTenant, bookingId: string, invoiceHasDeposit: boolean, depositAmount?: string) {
    await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!booking) throw new NotFoundException("Booking not found.");

      // RECURRING_LEASE has the triple-AND-gated APPROVED -> ACTIVE transition.
      // NIGHTLY/DURATION_ORDER have no such gate — first payment just moves
      // APPROVED -> PAID; a separate staff check-in action moves the unit
      // into service later (see checkIn()).
      const isFirstPaymentActivation = booking.status === "APPROVED";
      let event: "ACTIVATE" | "CYCLE_PAYMENT_RECEIVED" | "PAYMENT_RECEIVED";
      if (isFirstPaymentActivation) {
        event = booking.bookingModel === "RECURRING_LEASE" ? "ACTIVATE" : "PAYMENT_RECEIVED";
      } else if (booking.status === "RENEWING") event = "CYCLE_PAYMENT_RECEIVED";
      else if (booking.status === "SUSPENDED") event = "PAYMENT_RECEIVED";
      else return; // idempotent no-op for statuses that don't expect a payment transition

      const fsm = bookingFsmFor(booking.bookingModel);
      const ctx =
        event === "ACTIVATE"
          ? await this.computeActivationContext(tx, tenant, booking)
          : ({ contractRequired: false, contractSigned: true, firstInvoicePaid: true, unitAssigned: true } as BookingActivationContext);

      let to: BookingStatus;
      try {
        ({ to } = await fsm.fire(booking.status as never, event, ctx));
      } catch (err) {
        if (err instanceof GuardFailedError && event === "ACTIVATE") {
          return; // contract not signed yet — payment is still recorded by the caller; activation resumes once it is
        }
        throw err;
      }

      if (event === "ACTIVATE") {
        await this.finalizeActivation(
          tx,
          tenant,
          booking,
          to,
          invoiceHasDeposit && depositAmount ? { amount: depositAmount } : undefined,
        );
        return;
      }

      await tx.booking.update({ where: { id: bookingId }, data: { status: to } });
      // NIGHTLY/DURATION_ORDER's first payment (APPROVED -> PAID) is the
      // equivalent "money landed" moment RECURRING_LEASE's finalizeActivation
      // handles for ACTIVATE — deposit locks in here, the unit stays RESERVED
      // until check-in.
      if (isFirstPaymentActivation && invoiceHasDeposit && depositAmount) {
        await this.recordDepositIfNeeded(tx, tenant.id, bookingId, depositAmount);
      }
      await tx.bookingEvent.create({
        data: { tenantId: tenant.id, bookingId, fromStatus: booking.status, toStatus: to, actorType: "WEBHOOK", reason: "Payment confirmed" },
      });
    });
  }

  private async recordDepositIfNeeded(tx: Prisma.TransactionClient, tenantId: string, bookingId: string, amount: string) {
    const existingDeposit = await tx.deposit.findFirst({ where: { bookingId } });
    if (existingDeposit) return;
    // PRD go-live 2 §3.1 — the row with its report dates (customer, received
    // now, refund due) and its HELD event, beside the ledger entries.
    const deposit = await createHeldDeposit(tx, { tenantId, bookingId, amount });
    await recordDepositHeldEntries(tx, tenantId, deposit.id, amount);
  }

  /**
   * Staff check-in action (PRD Appendix B, NIGHTLY): PAID -> CHECKED_IN,
   * moves the unit into service. DURATION_ORDER has its own equivalent
   * lifecycle methods below (pickUp/returnEquipment/completeInspection) —
   * its FSM shape differs (an extra INSPECTION step), so it isn't reused
   * here.
   */
  async checkIn(tenant: ResolvedTenant, bookingId: string, actorUserId: string) {
    return this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!booking) throw new NotFoundException("Booking not found.");
      if (booking.bookingModel !== "NIGHTLY") {
        throw new BadRequestException(`Check-in is not implemented for ${booking.bookingModel} bookings yet.`);
      }

      const fsm = bookingFsmFor(booking.bookingModel);
      const { to } = await fsm.fire(booking.status as never, "ACTIVATE", {} as BookingActivationContext);

      const updated = await tx.booking.update({ where: { id: bookingId }, data: { status: to } });

      if (booking.assetId) {
        await assetFsm.fire("RESERVED", "MOVE_IN", undefined);
        await tx.asset.update({ where: { id: booking.assetId }, data: { status: "OCCUPIED" } });
      }

      await tx.bookingEvent.create({
        data: { tenantId: tenant.id, bookingId, fromStatus: booking.status, toStatus: to, actorType: "USER", actorId: actorUserId, reason: "Checked in" },
      });

      return updated;
    });
  }

  /**
   * Staff check-out action: CHECKED_IN -> CHECKED_OUT -> CLOSED in one
   * call — NIGHTLY's stay is paid in full upfront (no final settlement
   * invoice), so there's nothing to wait on between the two transitions.
   * Deposit refund, if any, is a separate manual staff action via the
   * existing deposits workflow (DepositsService) — not automated here.
   */
  async checkOut(tenant: ResolvedTenant, bookingId: string, actorUserId: string) {
    return this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!booking) throw new NotFoundException("Booking not found.");
      if (booking.bookingModel !== "NIGHTLY") {
        throw new BadRequestException(`Check-out is not implemented for ${booking.bookingModel} bookings yet.`);
      }

      const fsm = bookingFsmFor(booking.bookingModel);
      const { to: checkedOut } = await fsm.fire(booking.status as never, "SETTLE", {} as BookingActivationContext);
      const { to: closed } = await fsm.fire(checkedOut, "END_DATE_REACHED", {} as BookingActivationContext);

      const updated = await tx.booking.update({ where: { id: bookingId }, data: { status: closed } });

      if (booking.assetId) {
        await assetFsm.fire("OCCUPIED", "MOVE_OUT", undefined);
        await tx.asset.update({ where: { id: booking.assetId }, data: { status: "AVAILABLE" } });
      }

      await tx.bookingEvent.create({
        data: { tenantId: tenant.id, bookingId, fromStatus: booking.status, toStatus: closed, actorType: "USER", actorId: actorUserId, reason: "Checked out" },
      });

      return updated;
    });
  }

  /**
   * Staff pickup action (PRD Appendix B, DURATION_ORDER — equipment
   * rental): PAID -> PICKED_UP, moves the unit into service. Mirrors
   * checkIn() but kept as its own method since the two booking models'
   * FSMs diverge from here.
   */
  async pickUp(tenant: ResolvedTenant, bookingId: string, actorUserId: string) {
    return this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!booking) throw new NotFoundException("Booking not found.");
      if (booking.bookingModel !== "DURATION_ORDER") {
        throw new BadRequestException(`Pickup is not implemented for ${booking.bookingModel} bookings yet.`);
      }

      const fsm = bookingFsmFor(booking.bookingModel);
      const { to } = await fsm.fire(booking.status as never, "ACTIVATE", {} as BookingActivationContext);

      const updated = await tx.booking.update({ where: { id: bookingId }, data: { status: to } });

      if (booking.assetId) {
        await assetFsm.fire("RESERVED", "MOVE_IN", undefined);
        await tx.asset.update({ where: { id: booking.assetId }, data: { status: "OCCUPIED" } });
      }

      await tx.bookingEvent.create({
        data: { tenantId: tenant.id, bookingId, fromStatus: booking.status, toStatus: to, actorType: "USER", actorId: actorUserId, reason: "Picked up" },
      });

      return updated;
    });
  }

  /**
   * Staff return action: PICKED_UP -> RETURNED -> INSPECTION in one call
   * — the equipment physically arrives back and immediately needs
   * inspection before it can be re-listed, so there's nothing real to
   * wait on between those two FSM states (same reasoning as checkOut()
   * collapsing SETTLE + END_DATE_REACHED for NIGHTLY). The unit goes to
   * MAINTENANCE (not straight back to AVAILABLE) so it can't be re-booked
   * while inspection is pending — see completeInspection() for the step
   * that clears it.
   */
  async returnEquipment(tenant: ResolvedTenant, bookingId: string, actorUserId: string) {
    return this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!booking) throw new NotFoundException("Booking not found.");
      if (booking.bookingModel !== "DURATION_ORDER") {
        throw new BadRequestException(`Return is not implemented for ${booking.bookingModel} bookings yet.`);
      }

      const fsm = bookingFsmFor(booking.bookingModel);
      const { to: returned } = await fsm.fire(booking.status as never, "SETTLE", {} as BookingActivationContext);
      const { to: inspection } = await fsm.fire(returned, "CYCLE_INVOICE_ISSUED", {} as BookingActivationContext);

      const updated = await tx.booking.update({ where: { id: bookingId }, data: { status: inspection } });

      if (booking.assetId) {
        await assetFsm.fire("OCCUPIED", "MOVE_OUT", undefined);
        await assetFsm.fire("AVAILABLE", "SET_MAINTENANCE", undefined);
        await tx.asset.update({ where: { id: booking.assetId }, data: { status: "MAINTENANCE" } });
      }

      await tx.bookingEvent.create({
        data: { tenantId: tenant.id, bookingId, fromStatus: booking.status, toStatus: inspection, actorType: "USER", actorId: actorUserId, reason: "Returned — inspection pending" },
      });

      return updated;
    });
  }

  /**
   * Staff inspection-complete action: INSPECTION -> CLOSED, returns the
   * unit to the available pool. Damage deductions against the deposit
   * (if any) are a separate manual action via the existing
   * `DepositsService.applyToDamages` workflow (Session 12) — staff make
   * that call before or after this one, whichever suits their process;
   * it isn't automated here.
   */
  async completeInspection(tenant: ResolvedTenant, bookingId: string, actorUserId: string) {
    return this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!booking) throw new NotFoundException("Booking not found.");
      if (booking.bookingModel !== "DURATION_ORDER") {
        throw new BadRequestException(`Completing inspection is not implemented for ${booking.bookingModel} bookings yet.`);
      }

      const fsm = bookingFsmFor(booking.bookingModel);
      const { to } = await fsm.fire(booking.status as never, "END_DATE_REACHED", {} as BookingActivationContext);

      const updated = await tx.booking.update({ where: { id: bookingId }, data: { status: to } });

      if (booking.assetId) {
        await assetFsm.fire("MAINTENANCE", "RETURN_TO_SERVICE", undefined);
        await tx.asset.update({ where: { id: booking.assetId }, data: { status: "AVAILABLE" } });
      }

      await tx.bookingEvent.create({
        data: { tenantId: tenant.id, bookingId, fromStatus: booking.status, toStatus: to, actorType: "USER", actorId: actorUserId, reason: "Inspection complete" },
      });

      return updated;
    });
  }

  /**
   * Called after a contract is signed (see ContractsService.sign) — the
   * mirror image of handleInvoicePaid's guard: if payment already landed
   * first, this is what actually fires ACTIVATE. A no-op if the booking
   * isn't APPROVED or the invoice still isn't paid — signing alone never
   * activates a lease on its own.
   */
  async tryActivateAfterContractSigned(tenant: ResolvedTenant, bookingId: string) {
    await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!booking || booking.status !== "APPROVED") return;

      const paidInvoice = await tx.invoice.findFirst({
        where: { bookingId, status: "PAID" },
        include: { lines: true },
        orderBy: { createdAt: "asc" },
      });
      if (!paidInvoice) return; // still waiting on payment

      const fsm = bookingFsmFor(booking.bookingModel);
      const ctx = await this.computeActivationContext(tx, tenant, booking);

      let to: BookingStatus;
      try {
        ({ to } = await fsm.fire("APPROVED", "ACTIVATE", ctx));
      } catch (err) {
        if (err instanceof GuardFailedError) return; // still not eligible for some other reason
        throw err;
      }

      const depositLine = paidInvoice.lines.find((l) => l.lineType === "DEPOSIT");
      await this.finalizeActivation(tx, tenant, booking, to, depositLine ? { amount: depositLine.amount } : undefined);
    });
  }

  /**
   * Self-service portal: give notice (PRD §7.1.4).
   *
   * Term leases (PRD v2 P7): the remaining SCHEDULED cycles on/after the
   * effective date are voided — never billed — and no prorated final
   * invoice is generated ("no more proration"); already-issued invoices
   * stand. The worker's term-lifecycle job moves the booking to MOVED_OUT
   * on the effective date. Legacy indefinite leases keep the pre-v2
   * prorated final settlement.
   */
  async giveNotice(tenant: ResolvedTenant, bookingId: string, customerId: string, noticeEffectiveDate: Date) {
    const { booking, finalInvoice, voided } = await this.prisma.runInTenantContext(tenant.id, async (tx) => {
      const existing = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!existing) throw new NotFoundException("Booking not found.");
      if (existing.customerId !== customerId) throw new BadRequestException("This booking does not belong to you.");
      if (existing.rateTier === "DAILY" || existing.rateTier === "WEEKLY") {
        throw new BadRequestException(
          "This booking has a fixed end date and does not support giving notice. Contact support to modify it.",
        );
      }
      if (existing.termMonths && existing.endDate && noticeEffectiveDate.getTime() >= existing.endDate.getTime()) {
        throw new BadRequestException("Your term already ends on or before that date — no notice is needed.");
      }

      const fsm = bookingFsmFor(existing.bookingModel);
      const { to } = await fsm.fire(existing.status as never, "GIVE_NOTICE", {} as BookingActivationContext);

      const updated = await tx.booking.update({
        where: { id: bookingId },
        data: { status: to, noticeGivenAt: new Date(), noticeEffectiveDate },
      });
      // The lease now has (or has a new) end date: the deposit's refund is due 30 days after it.
      await syncDepositRefundDue(tx, bookingId);

      if (existing.termMonths) {
        const count = await voidScheduledInvoices(tx, bookingId, noticeEffectiveDate);
        await tx.bookingEvent.create({
          data: { tenantId: tenant.id, bookingId, fromStatus: existing.status, toStatus: to, actorType: "CUSTOMER", actorId: customerId, reason: `Termination notice given via portal — ${count} scheduled invoice(s) voided` },
        });
        return { booking: updated, finalInvoice: null, voided: count };
      }

      const invoice = await this.finance.generateFinalSettlement(
        tx,
        tenant.id,
        tenant.slug,
        tenant.isPkp,
        {
          id: updated.id,
          bookingModel: updated.bookingModel,
          customerId: updated.customerId,
          startDate: updated.startDate,
          anchorDay: updated.anchorDay,
          priceSnapshot: updated.priceSnapshot,
        },
        noticeEffectiveDate,
      );

      await tx.bookingEvent.create({
        data: {
          tenantId: tenant.id,
          bookingId,
          fromStatus: existing.status,
          toStatus: to,
          actorType: "CUSTOMER",
          actorId: customerId,
          reason: "Termination notice given via portal",
        },
      });

      return { booking: updated, finalInvoice: invoice, voided: 0 };
    });

    const customer = await this.crm.getById(tenant.id, customerId);
    await this.notifications.notifyCustomer({
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      customer,
      templateKey: "notice_confirmed",
      variables: { noticeEffectiveDate: formatDateId(noticeEffectiveDate), finalInvoiceNumber: finalInvoice?.invoiceNumber ?? "", voidedInvoices: String(voided) },
      link: { purpose: "BOOKING", next: `/portal/bookings/${booking.id}` },
    });

    return { booking, finalInvoice };
  }
}
