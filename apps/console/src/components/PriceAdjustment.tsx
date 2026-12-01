"use client";

import { useEffect, useMemo, useState } from "react";
import type { ChangeRequestDto, ChangeRequestOptionsDto, PriceAdjustmentSummaryDto } from "@rentos/contracts";

import { apiFetch, ApiError } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { notifyChangeRequestsChanged } from "@/lib/change-requests";
import { getLocale, tr, useT } from "@/lib/i18n";

/**
 * PRD go-live 2 §15 — "Ajukan harga khusus / Request special price": the form,
 * and the figures block the request card and the price-adjustments page show.
 * Staff may type the agreed rate, a % off or a Rp amount off; the form turns
 * it into the monthly rate the API takes.
 */

export function rupiah(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return `Rp ${Math.round(n).toLocaleString(getLocale() === "en" ? "en-US" : "id-ID")}`;
}

type Mode = "RATE" | "PCT" | "AMOUNT";

/** The agreed monthly rate a form entry means, or null while it is not a usable number. */
export function agreedRateFrom(mode: Mode, value: string, listPrice: number): number | null {
  const n = Number(value.replace(/[^\d.,-]/g, "").replace(/\./g, "").replace(",", "."));
  if (!value.trim() || !Number.isFinite(n)) return null;
  const rate = mode === "RATE" ? n : mode === "PCT" ? listPrice * (1 - n / 100) : listPrice - n;
  const rounded = Math.round(rate);
  return rounded > 0 ? rounded : null;
}

/** list / agreed / discount Rp and % / total over the term / who asked — for the form preview, the request card and the list. */
export function PriceFigures({ price, requestedBy }: { price: PriceAdjustmentSummaryDto; requestedBy?: string | null }) {
  const { t } = useT();
  return (
    <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-3" data-testid="price-figures">
      <div>
        <dt className="text-xs text-brand-700/60">{t("price.figures.list")}</dt>
        <dd>{t("price.figures.perMonth", { amount: rupiah(price.listPrice) })}</dd>
      </div>
      <div>
        <dt className="text-xs text-brand-700/60">{t("price.figures.agreed")}</dt>
        <dd className="font-semibold">{t("price.figures.perMonth", { amount: rupiah(price.agreedPrice) })}</dd>
      </div>
      <div>
        <dt className="text-xs text-brand-700/60">{t("price.figures.discount")}</dt>
        <dd className={price.discountPerMonth > 0 ? "text-accent-600" : ""}>
          {t("price.figures.discountValue", { amount: rupiah(price.discountPerMonth), pct: price.discountPct })}
        </dd>
      </div>
      <div>
        <dt className="text-xs text-brand-700/60">{t("price.figures.appliesTo")}</dt>
        <dd>
          {price.appliesTo === "FIRST_N_MONTHS"
            ? t("price.figures.firstMonths", { months: price.months ?? 0 })
            : price.termMonths
              ? t("price.figures.wholeTerm", { months: price.termMonths })
              : t("price.figures.wholeLease")}
        </dd>
      </div>
      {price.totalAgreed !== null && (
        <div>
          <dt className="text-xs text-brand-700/60">{t("price.figures.totalTerm")}</dt>
          <dd>{t("price.figures.totalValue", { agreed: rupiah(price.totalAgreed), list: rupiah(price.totalAtList), discount: rupiah(price.totalDiscount) })}</dd>
        </div>
      )}
      {price.adminFee !== null && (
        <div>
          <dt className="text-xs text-brand-700/60">{t("price.figures.adminFee")}</dt>
          <dd>{t("price.figures.adminFeeValue", { agreed: rupiah(price.adminFee), standard: rupiah(price.standardAdminFee) })}</dd>
        </div>
      )}
      {requestedBy && (
        <div>
          <dt className="text-xs text-brand-700/60">{t("price.figures.requestedBy")}</dt>
          <dd>{requestedBy}</dd>
        </div>
      )}
      {price.aboveLimit && (
        <p className="col-span-full rounded bg-amber-50 px-3 py-1.5 text-xs text-amber-800">{t("price.figures.aboveLimit", { max: price.maxDiscountPct })}</p>
      )}
    </dl>
  );
}

export function PriceAdjustmentForm({ bookingId, onDone, onCancel }: { bookingId: string; onDone: (created: ChangeRequestDto) => void; onCancel: () => void }) {
  const { t } = useT();
  const [options, setOptions] = useState<ChangeRequestOptionsDto | null>(null);
  const [mode, setMode] = useState<Mode>("RATE");
  const [value, setValue] = useState("");
  const [appliesTo, setAppliesTo] = useState<"WHOLE_TERM" | "FIRST_N_MONTHS">("WHOLE_TERM");
  const [months, setMonths] = useState("1");
  const [adminFee, setAdminFee] = useState("");
  const [signedContract, setSignedContract] = useState<"RESIGN" | "RECONFIRM" | "">("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiFetch<ChangeRequestOptionsDto & { termMonths: number | null }>(`/change-requests/options/${bookingId}`, { token: authClient.getToken() })
      .then(setOptions)
      .catch((e) => setError(e instanceof ApiError ? e.message : tr("common.errorGeneric")));
  }, [bookingId]);

  const listPrice = options?.listPrice ?? 0;
  const agreed = options ? agreedRateFrom(mode, value, listPrice) : null;
  const termMonths = options?.termMonths ?? null;
  const preview = useMemo<PriceAdjustmentSummaryDto | null>(() => {
    if (!options || agreed === null) return null;
    const pct = listPrice > 0 ? Math.round(((listPrice - agreed) / listPrice) * 10_000) / 100 : 0;
    const n = appliesTo === "FIRST_N_MONTHS" ? Number(months) || 0 : termMonths;
    const atAgreed = n === null ? null : termMonths === null ? n : Math.min(n, termMonths);
    const totalAtList = termMonths === null ? null : listPrice * termMonths;
    const totalAgreed = termMonths === null || atAgreed === null ? null : agreed * atAgreed + listPrice * (termMonths - atAgreed);
    const fee = adminFee.trim() === "" ? null : Number(adminFee.replace(/\D/g, ""));
    return {
      listPrice,
      agreedPrice: agreed,
      discountPerMonth: listPrice - agreed,
      discountPct: pct,
      appliesTo,
      months: n,
      termMonths,
      totalAtList,
      totalAgreed,
      totalDiscount: totalAtList !== null && totalAgreed !== null ? totalAtList - totalAgreed : null,
      standardAdminFee: options.standardAdminFee,
      adminFee: fee,
      aboveLimit: pct > options.maxDiscountPct,
      maxDiscountPct: options.maxDiscountPct,
    };
  }, [options, agreed, appliesTo, months, termMonths, listPrice, adminFee]);

  const needsSignedChoice = Boolean(options?.contractSigned);
  const monthsOk = appliesTo === "WHOLE_TERM" || (Number(months) >= 1 && (termMonths === null || Number(months) < termMonths));
  const ready = Boolean(options?.canAdjustPrice && agreed !== null && reason.trim().length >= 5 && monthsOk && (!needsSignedChoice || signedContract));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ready || agreed === null) return;
    setBusy(true);
    setError(null);
    try {
      const created = await apiFetch<ChangeRequestDto>("/change-requests", {
        token: authClient.getToken(),
        method: "POST",
        body: {
          type: "PRICE_ADJUSTMENT",
          bookingId,
          reason: reason.trim(),
          price: {
            monthlyRate: agreed,
            appliesTo,
            ...(appliesTo === "FIRST_N_MONTHS" ? { months: Number(months) } : {}),
            ...(adminFee.trim() !== "" ? { adminFee: Number(adminFee.replace(/\D/g, "")) } : {}),
            ...(needsSignedChoice && signedContract ? { signedContract } : {}),
          },
        },
      });
      notifyChangeRequestsChanged();
      onDone(created);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : tr("common.errorGeneric"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3 rounded border border-brand-600/15 bg-brand-50/40 p-3 text-sm" data-testid="price-adjustment-form">
      <div className="flex items-center justify-between">
        <p className="font-semibold">{t("price.form.title")}</p>
        <button type="button" onClick={onCancel} className="text-xs text-brand-700/60 hover:underline">
          {t("common.close")}
        </button>
      </div>
      {!options && !error && <p className="text-brand-700/60">{t("common.loading")}</p>}
      {options && !options.canAdjustPrice && <p className="rounded bg-amber-50 px-3 py-2 text-amber-800">{options.adjustPriceBlockedReason}</p>}
      {options && options.canAdjustPrice && (
        <>
          <p className="text-brand-700/70">
            {t("price.form.listLine", { amount: rupiah(listPrice) })}
            {options.agreedPrice !== null ? <> · {t("price.form.currentAgreed", { amount: rupiah(options.agreedPrice) })}</> : null}
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-brand-700/60">{t("price.form.mode")}</span>
              <select value={mode} onChange={(e) => setMode(e.target.value as Mode)} className="rounded border border-brand-600/20 px-2 py-1.5">
                <option value="RATE">{t("price.form.modeRate")}</option>
                <option value="PCT">{t("price.form.modePct")}</option>
                <option value="AMOUNT">{t("price.form.modeAmount")}</option>
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-brand-700/60">{mode === "RATE" ? t("price.form.rateLabel") : mode === "PCT" ? t("price.form.pctLabel") : t("price.form.amountLabel")}</span>
              <input value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" className="w-40 rounded border border-brand-600/20 px-2 py-1.5" data-testid="price-value" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-brand-700/60">{t("price.form.appliesTo")}</span>
              <select value={appliesTo} onChange={(e) => setAppliesTo(e.target.value as "WHOLE_TERM" | "FIRST_N_MONTHS")} className="rounded border border-brand-600/20 px-2 py-1.5">
                <option value="WHOLE_TERM">{t("price.form.wholeTerm")}</option>
                <option value="FIRST_N_MONTHS">{t("price.form.firstMonths")}</option>
              </select>
            </label>
            {appliesTo === "FIRST_N_MONTHS" && (
              <label className="flex flex-col gap-1">
                <span className="text-xs text-brand-700/60">{t("price.form.monthsLabel")}</span>
                <input type="number" min={1} max={termMonths ? termMonths - 1 : 120} value={months} onChange={(e) => setMonths(e.target.value)} className="w-20 rounded border border-brand-600/20 px-2 py-1.5" />
              </label>
            )}
            <label className="flex flex-col gap-1">
              <span className="text-xs text-brand-700/60">{t("price.form.adminFeeLabel")}</span>
              <input
                value={adminFee}
                onChange={(e) => setAdminFee(e.target.value)}
                inputMode="numeric"
                placeholder={options.standardAdminFee !== null ? rupiah(options.standardAdminFee) : ""}
                className="w-36 rounded border border-brand-600/20 px-2 py-1.5"
              />
            </label>
          </div>
          {preview && <PriceFigures price={preview} />}
          {preview && preview.discountPerMonth <= 0 && <p className="text-xs text-amber-800">{t("price.form.notADiscount")}</p>}
          {needsSignedChoice && (
            <fieldset className="space-y-1">
              <legend className="text-xs text-brand-700/60">{t("price.form.signedQuestion")}</legend>
              <label className="flex items-center gap-2">
                <input type="radio" name="price-signed" checked={signedContract === "RESIGN"} onChange={() => setSignedContract("RESIGN")} />
                <span>{t("requests.form.resign")}</span>
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="price-signed" checked={signedContract === "RECONFIRM"} onChange={() => setSignedContract("RECONFIRM")} />
                <span>{t("requests.form.reconfirm")}</span>
              </label>
            </fieldset>
          )}
          <label className="flex flex-col gap-1">
            <span className="text-xs text-brand-700/60">{t("requests.form.reason")}</span>
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} required placeholder={t("price.form.reasonPlaceholder")} className="rounded border border-brand-600/20 px-2 py-1.5" />
          </label>
          <p className="text-xs text-brand-700/60">{options.priceIsImmediate ? t("price.form.immediate") : t("price.form.needsApproval", { max: options.maxDiscountPct })}</p>
          <button type="submit" disabled={!ready || busy} className="rounded bg-brand-700 px-3 py-1.5 font-medium text-white disabled:opacity-40" data-testid="price-submit">
            {busy ? t("common.sending") : options.priceIsImmediate ? t("price.form.applyNow") : t("requests.form.send")}
          </button>
        </>
      )}
      {error && <p className="text-red-600">{error}</p>}
    </form>
  );
}
