"use client";

import Link from "next/link";

import { useT } from "@/lib/i18n";

/**
 * PRD go-live 2 §14.2 step 5 — what is left at the counter for a walk-in,
 * computed from the booking's real state (nothing is ticked by hand):
 *
 *   1. KYC uploaded and verified
 *   2. contract generated, printed, signed on materai and scanned
 *   3. proforma issued (printed or sent)
 *   4. payment recorded, and verified by finance
 *   5. check-in — a storage lease moves in (unit OCCUPIED, booking ACTIVE)
 *      by itself once the contract is signed and the first payment verified.
 */

export interface WalkInChecklistProps {
  bookingStatus: string;
  kycStatus: string;
  contract: { id: string; signedAt: string | null; hasDocument: boolean } | null;
  proforma: { id: string; invoiceNumber: string; status: string } | null;
  /** Payments on the proforma: any recorded, any still awaiting finance. */
  paymentRecorded: boolean;
  paymentPendingVerification: boolean;
}

type StepState = "done" | "current" | "todo";

export function WalkInChecklist(p: WalkInChecklistProps) {
  const { t } = useT();
  const approved = !["PENDING_APPROVAL", "NEEDS_INFO", "WAITLISTED", "DRAFT"].includes(p.bookingStatus);
  const active = ["ACTIVE", "RENEWING", "NOTICE_GIVEN", "SUSPENDED", "MOVED_OUT", "CLOSED"].includes(p.bookingStatus);
  const kycDone = ["VERIFIED", "VERIFIED_LEGACY"].includes(p.kycStatus);
  const contractSigned = Boolean(p.contract?.signedAt);
  const proformaDone = Boolean(p.proforma);
  const paid = p.proforma?.status === "PAID" || active;

  const steps: Array<{ key: string; done: boolean; detail: string; href?: string; linkLabel?: string }> = [
    {
      key: "kyc",
      done: kycDone,
      detail: kycDone ? t("walkIn.check.kycDone") : t("walkIn.check.kycTodo"),
      href: kycDone ? undefined : "#kyc",
      linkLabel: t("walkIn.check.kycLink"),
    },
    {
      key: "contract",
      done: contractSigned,
      detail: contractSigned ? t("walkIn.check.contractSigned") : p.contract?.hasDocument ? t("walkIn.check.contractPrint") : t("walkIn.check.contractTodo"),
      href: contractSigned ? undefined : "#contract",
      linkLabel: t("walkIn.check.contractLink"),
    },
    {
      key: "proforma",
      done: proformaDone,
      detail: p.proforma ? t("walkIn.check.proformaDone", { number: p.proforma.invoiceNumber }) : t("walkIn.check.proformaTodo"),
      href: p.proforma ? `/invoices/${p.proforma.id}` : "#contract",
      linkLabel: p.proforma ? t("walkIn.check.proformaOpen") : t("walkIn.check.contractLink"),
    },
    {
      key: "payment",
      done: paid,
      detail: paid ? t("walkIn.check.paymentDone") : p.paymentPendingVerification ? t("walkIn.check.paymentPending") : t("walkIn.check.paymentTodo"),
      href: p.proforma && !paid ? `/invoices/${p.proforma.id}` : undefined,
      linkLabel: p.paymentRecorded ? t("walkIn.check.paymentVerifyLink") : t("walkIn.check.paymentLink"),
    },
    {
      key: "checkin",
      done: active,
      detail: active ? t("walkIn.check.checkinDone") : t("walkIn.check.checkinTodo"),
    },
  ];
  const firstOpen = steps.findIndex((s) => !s.done);
  const state = (i: number): StepState => (steps[i]!.done ? "done" : i === firstOpen ? "current" : "todo");

  return (
    <div className="mt-6 rounded-lg border border-brand-600/10 bg-white p-5" data-testid="walkin-checklist">
      <h2 className="font-medium">{t("walkIn.check.title")}</h2>
      {!approved && <p className="mt-1 text-sm text-amber-700">{t("walkIn.check.waitingApproval")}</p>}
      <ol className="mt-3 space-y-2">
        {steps.map((s, i) => (
          <li key={s.key} className="flex items-start gap-3 text-sm" data-testid={`walkin-step-${s.key}`} data-state={state(i)}>
            <span
              aria-hidden
              className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                state(i) === "done" ? "bg-green-600 text-white" : state(i) === "current" ? "bg-brand-700 text-white" : "bg-brand-700/10 text-brand-700/60"
              }`}
            >
              {state(i) === "done" ? "✓" : i + 1}
            </span>
            <div>
              <p className={state(i) === "todo" ? "text-brand-700/60" : "font-medium"}>{t(`walkIn.check.step.${s.key}`)}</p>
              <p className="text-xs text-brand-700/60">
                {s.detail}
                {s.href && approved && !s.done && (
                  <>
                    {" "}
                    <Link href={s.href} className="text-accent-500 underline">
                      {s.linkLabel}
                    </Link>
                  </>
                )}
              </p>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
