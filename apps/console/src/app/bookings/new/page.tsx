"use client";

import type { ClientListResponse, QuoteResponse, WalkInBookingResponse } from "@rentos/contracts";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";

import { ConsoleShell } from "@/components/ConsoleShell";
import { apiFetch, ApiError } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { canDo } from "@/lib/capabilities";
import { useT } from "@/lib/i18n";
import { notifyPendingApprovalsChanged } from "@/lib/pending-approvals";

/**
 * PRD go-live 2 §14 — "Pesanan baru": a walk-in entered at the counter.
 *
 *   1. the customer — search, or register a new one (no OTP: staff vouch);
 *   2. the unit and the term — a free unit of the size, the list price,
 *      admin fee, deposit and first payment from the storefront's own quote;
 *   3. optionally a special price — filed as a request after saving (§15);
 *   4. save — approved at once when the creator may approve, otherwise it
 *      waits in Persetujuan with this unit held;
 *   5. continue on the booking page, which lists what is left at the counter.
 *
 * `?customerId=` (from a client page) and `?assetId=` (from the unit map) prefill.
 */

interface Location {
  id: string;
  name: string;
}
interface AssetTypeRow {
  id: string;
  name: string;
  bookingModel: string;
  archivedAt?: string | null;
  pricing: { basePrice?: number | string } | null;
}
interface AssetRow {
  id: string;
  code: string;
  assetTypeId: string;
  locationId: string | null;
}
interface CustomerPick {
  id: string;
  fullName: string | null;
  phone: string | null;
  customerNumber?: number | null;
  doNotMessage?: boolean;
}

const TERMS = [1, 3, 6, 12] as const;

function formatIDR(amount: string | number): string {
  return new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", maximumFractionDigits: 0 }).format(Number(amount));
}

function todayJakarta(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function NewBookingForm() {
  const { t } = useT();
  const router = useRouter();
  const params = useSearchParams();
  const presetCustomerId = params?.get("customerId") ?? null;
  const presetAssetId = params?.get("assetId") ?? null;

  const [canApprove, setCanApprove] = useState(false);
  const [canCreate, setCanCreate] = useState(true);
  useEffect(() => {
    const u = authClient.getUser();
    setCanApprove(canDo(u, "approve_booking"));
    setCanCreate(canDo(u, "create_booking"));
  }, []);

  // ── 1. customer ───────────────────────────────────────────────────────────
  const [mode, setMode] = useState<"search" | "new">("search");
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<CustomerPick[]>([]);
  const [customer, setCustomer] = useState<CustomerPick | null>(null);
  const [phone, setPhone] = useState("");
  const [fullName, setFullName] = useState("");
  const [customerType, setCustomerType] = useState<"INDIVIDUAL" | "BUSINESS">("INDIVIDUAL");
  const [companyName, setCompanyName] = useState("");
  const [pphWithheld, setPphWithheld] = useState<"" | "yes" | "no">("");
  const [doNotMessage, setDoNotMessage] = useState(false);

  // ── 2. unit and term ──────────────────────────────────────────────────────
  const [locations, setLocations] = useState<Location[]>([]);
  const [types, setTypes] = useState<AssetTypeRow[]>([]);
  const [locationId, setLocationId] = useState("");
  const [assetTypeId, setAssetTypeId] = useState("");
  const [startDate, setStartDate] = useState(todayJakarta());
  const [termMonths, setTermMonths] = useState<number>(1);
  const [units, setUnits] = useState<Array<{ id: string; code: string }> | null>(null);
  const [assetId, setAssetId] = useState("");
  const [quote, setQuote] = useState<QuoteResponse | null>(null);

  // ── 3. special price (§15) ────────────────────────────────────────────────
  const [askPrice, setAskPrice] = useState(false);
  const [priceMode, setPriceMode] = useState<"rate" | "percent" | "amount">("rate");
  const [priceValue, setPriceValue] = useState("");
  const [appliesTo, setAppliesTo] = useState<"WHOLE_TERM" | "FIRST_N_MONTHS">("WHOLE_TERM");
  const [priceMonths, setPriceMonths] = useState("1");
  const [adminFee, setAdminFee] = useState("");
  const [priceReason, setPriceReason] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const token = () => authClient.getToken();

  useEffect(() => {
    const tk = token();
    if (!tk) {
      router.push("/login");
      return;
    }
    Promise.all([
      apiFetch<Location[]>("/catalog/locations", { token: tk }),
      apiFetch<AssetTypeRow[]>("/catalog/asset-types/all", { token: tk }),
      presetAssetId ? apiFetch<AssetRow[]>("/catalog/assets", { token: tk }) : Promise.resolve([] as AssetRow[]),
    ])
      .then(([locs, all, assets]) => {
        setLocations(locs);
        const storage = all.filter((a) => a.bookingModel === "RECURRING_LEASE" && !a.archivedAt);
        setTypes(storage);
        const preset = assets.find((a) => a.id === presetAssetId);
        if (preset) {
          setAssetTypeId(preset.assetTypeId);
          setLocationId(preset.locationId ?? locs[0]?.id ?? "");
          setAssetId(preset.id);
        } else {
          setLocationId(locs[0]?.id ?? "");
          setAssetTypeId(storage[0]?.id ?? "");
        }
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : t("walkIn.loadFailed")));
    if (presetCustomerId) {
      apiFetch<CustomerPick>(`/customers/${presetCustomerId}`, { token: tk })
        .then((c) => {
          setCustomer(c);
          setDoNotMessage(Boolean(c.doNotMessage));
        })
        .catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetAssetId, presetCustomerId]);

  // Customer search, debounced.
  useEffect(() => {
    if (mode !== "search" || search.trim().length < 2) {
      setResults([]);
      return;
    }
    const handle = setTimeout(() => {
      apiFetch<ClientListResponse>(`/customers/clients?page=1&pageSize=8&search=${encodeURIComponent(search.trim())}`, { token: token() })
        .then((r) => setResults(r.items.map((i) => ({ id: i.id, fullName: i.fullName, phone: i.phone, customerNumber: i.customerNumber ?? null }))))
        .catch(() => setResults([]));
    }, 300);
    return () => clearTimeout(handle);
  }, [search, mode]);

  // Free units and the quote, whenever the size / branch / dates change.
  useEffect(() => {
    if (!assetTypeId || !startDate) return;
    const tk = token();
    setUnits(null);
    const q = `assetTypeId=${assetTypeId}${locationId ? `&locationId=${locationId}` : ""}&startDate=${startDate}&termMonths=${termMonths}`;
    apiFetch<{ units: Array<{ id: string; code: string }> }>(`/bookings/walk-in/units?${q}`, { token: tk })
      .then((r) => {
        setUnits(r.units);
        setAssetId((current) => (r.units.some((u) => u.id === current) ? current : (r.units[0]?.id ?? "")));
      })
      .catch((err) => {
        setUnits([]);
        setError(err instanceof ApiError ? err.message : t("walkIn.loadFailed"));
      });
    apiFetch<QuoteResponse>(`/catalog/asset-types/${assetTypeId}/quote?startDate=${startDate}T00:00:00.000Z&termMonths=${termMonths}&rateTier=MONTHLY`, { token: tk })
      .then(setQuote)
      .catch(() => setQuote(null));
  }, [assetTypeId, locationId, startDate, termMonths]);

  const listPrice = useMemo(() => {
    const p = types.find((x) => x.id === assetTypeId)?.pricing?.basePrice;
    return p !== undefined && p !== null ? Number(p) : null;
  }, [types, assetTypeId]);
  const lineSum = (type: string) => (quote ? quote.lines.filter((l) => l.lineType === type).reduce((n, l) => n + Number(l.amount), 0) : 0);

  // The agreed monthly rate, whichever way staff typed it.
  const agreedRate = useMemo(() => {
    const v = Number(priceValue.replace(/[^\d.]/g, ""));
    if (!priceValue.trim() || !Number.isFinite(v) || listPrice === null) return null;
    if (priceMode === "rate") return Math.round(v);
    if (priceMode === "percent") return Math.round(listPrice * (1 - v / 100));
    return Math.round(listPrice - v);
  }, [priceValue, priceMode, listPrice]);

  const customerReady = mode === "search" ? Boolean(customer) : phone.trim().length >= 8 && fullName.trim().length > 0 && (customerType === "INDIVIDUAL" || companyName.trim().length > 0);
  const priceReady = !askPrice || (agreedRate !== null && agreedRate > 0 && priceReason.trim().length >= 5 && (appliesTo === "WHOLE_TERM" || Number(priceMonths) >= 1));
  const ready = canCreate && customerReady && Boolean(assetId) && priceReady && !busy;

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const body = {
        ...(mode === "search" && customer
          ? { customerId: customer.id }
          : {
              customerPhone: phone.trim(),
              customerFullName: fullName.trim(),
              customerType,
              ...(customerType === "BUSINESS" ? { companyName: companyName.trim(), ...(pphWithheld ? { pphWithheld: pphWithheld === "yes" } : {}) } : {}),
            }),
        doNotMessage,
        assetTypeId,
        assetId,
        startDate,
        termMonths,
        rateTier: "MONTHLY",
      };
      const created = await apiFetch<WalkInBookingResponse>("/bookings/walk-in", { token: token(), method: "POST", body });
      notifyPendingApprovalsChanged();
      let priceNote = "";
      if (askPrice && agreedRate !== null) {
        try {
          await apiFetch("/change-requests", {
            token: token(),
            method: "POST",
            body: {
              type: "PRICE_ADJUSTMENT",
              bookingId: created.id,
              reason: priceReason.trim(),
              price: {
                monthlyRate: agreedRate,
                appliesTo,
                ...(appliesTo === "FIRST_N_MONTHS" ? { months: Number(priceMonths) } : {}),
                ...(adminFee.trim() ? { adminFee: Math.round(Number(adminFee.replace(/[^\d]/g, ""))) } : {}),
              },
            },
          });
          priceNote = "price=requested";
        } catch (err) {
          // The booking stands; the special price can be asked again from the booking page.
          priceNote = `price=failed&priceError=${encodeURIComponent(err instanceof ApiError ? err.message : "")}`;
        }
      }
      router.push(`/bookings/${created.id}?walkIn=${created.approved ? "approved" : "pending"}${priceNote ? `&${priceNote}` : ""}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t("walkIn.saveFailed"));
      setBusy(false);
    }
  }

  const input = "w-full rounded border border-brand-600/20 px-3 py-2 text-sm";
  const label = "flex flex-col gap-1 text-sm";

  return (
    <ConsoleShell>
      <Link href="/bookings" className="text-sm text-brand-700/60 hover:underline">
        {t("walkIn.back")}
      </Link>
      <h1 className="mt-2 text-2xl font-semibold">{t("walkIn.title")}</h1>
      <p className="mt-1 max-w-3xl text-sm text-brand-700/60">{canApprove ? t("walkIn.introApprover") : t("walkIn.introStaff")}</p>
      {!canCreate && <p className="mt-4 text-sm text-red-600">{t("walkIn.noPermission")}</p>}
      {error && (
        <p role="alert" className="mt-4 rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      )}

      <div className="mt-6 grid max-w-4xl gap-6">
        {/* 1. Customer */}
        <section className="rounded-lg border border-brand-600/10 bg-white p-6" data-testid="walkin-customer">
          <h2 className="text-lg font-semibold">{t("walkIn.step1")}</h2>
          <div className="mt-3 flex gap-2" role="group">
            <button type="button" onClick={() => setMode("search")} aria-pressed={mode === "search"} className={`rounded px-3 py-1.5 text-sm ${mode === "search" ? "bg-brand-700 text-white" : "border border-brand-600/15"}`}>
              {t("walkIn.existingCustomer")}
            </button>
            <button
              type="button"
              onClick={() => {
                setMode("new");
                setCustomer(null);
              }}
              aria-pressed={mode === "new"}
              className={`rounded px-3 py-1.5 text-sm ${mode === "new" ? "bg-brand-700 text-white" : "border border-brand-600/15"}`}
            >
              {t("walkIn.newCustomer")}
            </button>
          </div>

          {mode === "search" ? (
            <div className="mt-4">
              {customer ? (
                <div className="flex items-center justify-between rounded border border-brand-600/15 px-3 py-2 text-sm" data-testid="walkin-picked">
                  <span>
                    <b>{customer.fullName ?? "—"}</b> · {customer.phone ?? "—"}
                    {customer.customerNumber ? ` · #${customer.customerNumber}` : ""}
                  </span>
                  <button type="button" onClick={() => setCustomer(null)} className="text-brand-700/60 hover:underline">
                    {t("walkIn.change")}
                  </button>
                </div>
              ) : (
                <>
                  <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t("walkIn.searchPlaceholder")} className={input} data-testid="walkin-search" />
                  {results.length > 0 && (
                    <ul className="mt-2 divide-y divide-brand-600/10 rounded border border-brand-600/10">
                      {results.map((r) => (
                        <li key={r.id}>
                          <button
                            type="button"
                            onClick={() => {
                              setCustomer(r);
                              apiFetch<CustomerPick>(`/customers/${r.id}`, { token: token() })
                                .then((c) => setDoNotMessage(Boolean(c.doNotMessage)))
                                .catch(() => undefined);
                            }}
                            className="block w-full px-3 py-2 text-left text-sm hover:bg-brand-700/5"
                          >
                            <b>{r.fullName ?? "—"}</b> · {r.phone ?? "—"}
                            {r.customerNumber ? ` · #${r.customerNumber}` : ""}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {search.trim().length >= 2 && results.length === 0 && <p className="mt-2 text-xs text-brand-700/60">{t("walkIn.noMatch")}</p>}
                </>
              )}
            </div>
          ) : (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className={label}>
                <span>{t("walkIn.phone")}</span>
                <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="0812 3456 7890" className={input} data-testid="walkin-phone" />
              </label>
              <label className={label}>
                <span>{t("walkIn.fullName")}</span>
                <input value={fullName} onChange={(e) => setFullName(e.target.value)} className={input} data-testid="walkin-name" />
              </label>
              <label className={label}>
                <span>{t("walkIn.customerType")}</span>
                <select value={customerType} onChange={(e) => setCustomerType(e.target.value as "INDIVIDUAL" | "BUSINESS")} className={input}>
                  <option value="INDIVIDUAL">{t("walkIn.individual")}</option>
                  <option value="BUSINESS">{t("walkIn.business")}</option>
                </select>
              </label>
              {customerType === "BUSINESS" && (
                <>
                  <label className={label}>
                    <span>{t("walkIn.companyName")}</span>
                    <input value={companyName} onChange={(e) => setCompanyName(e.target.value)} className={input} />
                  </label>
                  <label className={label}>
                    <span>{t("walkIn.pphQuestion")}</span>
                    <select value={pphWithheld} onChange={(e) => setPphWithheld(e.target.value as "" | "yes" | "no")} className={input}>
                      <option value="">{t("walkIn.pphUnknown")}</option>
                      <option value="yes">{t("walkIn.pphYes")}</option>
                      <option value="no">{t("walkIn.pphNo")}</option>
                    </select>
                  </label>
                </>
              )}
              <p className="text-xs text-brand-700/60 sm:col-span-2">{t("walkIn.noOtp")}</p>
            </div>
          )}

          <label className="mt-4 flex items-start gap-2 text-sm">
            <input type="checkbox" checked={doNotMessage} onChange={(e) => setDoNotMessage(e.target.checked)} className="mt-0.5" data-testid="walkin-dnm" />
            <span>
              {t("walkIn.doNotMessage")}
              <span className="block text-xs text-brand-700/60">{t("walkIn.doNotMessageHint")}</span>
            </span>
          </label>
        </section>

        {/* 2. Unit and term */}
        <section className="rounded-lg border border-brand-600/10 bg-white p-6" data-testid="walkin-unit">
          <h2 className="text-lg font-semibold">{t("walkIn.step2")}</h2>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            {locations.length > 1 && (
              <label className={label}>
                <span>{t("walkIn.location")}</span>
                <select value={locationId} onChange={(e) => setLocationId(e.target.value)} className={input}>
                  {locations.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className={label}>
              <span>{t("walkIn.size")}</span>
              <select value={assetTypeId} onChange={(e) => setAssetTypeId(e.target.value)} className={input} data-testid="walkin-type">
                {types.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className={label}>
              <span>{t("walkIn.startDate")}</span>
              <input type="date" value={startDate} min={todayJakarta()} onChange={(e) => setStartDate(e.target.value)} className={input} />
            </label>
            <label className={label}>
              <span>{t("walkIn.term")}</span>
              <select value={termMonths} onChange={(e) => setTermMonths(Number(e.target.value))} className={input}>
                {TERMS.map((m) => (
                  <option key={m} value={m}>
                    {t("walkIn.months", { count: m })}
                  </option>
                ))}
              </select>
            </label>
            <label className={label}>
              <span>{t("walkIn.rateTier")}</span>
              <select value="MONTHLY" disabled className={input}>
                <option value="MONTHLY">{t("walkIn.monthly")}</option>
              </select>
            </label>
            <label className={label}>
              <span>{t("walkIn.unit")}</span>
              <select value={assetId} onChange={(e) => setAssetId(e.target.value)} className={input} data-testid="walkin-asset" disabled={!units || units.length === 0}>
                {units === null && <option value="">{t("walkIn.loadingUnits")}</option>}
                {units?.length === 0 && <option value="">{t("walkIn.noUnits")}</option>}
                {units?.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.code}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {quote && (
            <dl className="mt-5 grid gap-2 rounded bg-brand-700/5 p-4 text-sm sm:grid-cols-2" data-testid="walkin-quote">
              <div className="flex justify-between gap-4">
                <dt>{t("walkIn.listPrice")}</dt>
                <dd className="tabular-nums">{listPrice !== null ? `${formatIDR(listPrice)} ${t("walkIn.perMonth")}` : "—"}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt>{t("walkIn.adminFee")}</dt>
                <dd className="tabular-nums">{formatIDR(lineSum("ADMIN_FEE"))}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt>{t("walkIn.deposit")}</dt>
                <dd className="tabular-nums">{formatIDR(lineSum("DEPOSIT"))}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt>{t("walkIn.tax")}</dt>
                <dd className="tabular-nums">{formatIDR(quote.taxAmount)}</dd>
              </div>
              <div className="flex justify-between gap-4 font-semibold sm:col-span-2">
                <dt>{t("walkIn.firstPayment")}</dt>
                <dd className="tabular-nums">{formatIDR(quote.totalAmount)}</dd>
              </div>
            </dl>
          )}
        </section>

        {/* 3. Special price */}
        <section className="rounded-lg border border-brand-600/10 bg-white p-6" data-testid="walkin-price">
          <label className="flex items-center gap-2 text-lg font-semibold">
            <input type="checkbox" checked={askPrice} onChange={(e) => setAskPrice(e.target.checked)} data-testid="walkin-askprice" />
            {t("walkIn.step3")}
          </label>
          <p className="mt-1 text-sm text-brand-700/60">{t("walkIn.priceIntro")}</p>
          {askPrice && (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className={label}>
                <span>{t("walkIn.priceAs")}</span>
                <select value={priceMode} onChange={(e) => setPriceMode(e.target.value as "rate" | "percent" | "amount")} className={input} data-testid="walkin-pricemode">
                  <option value="rate">{t("walkIn.priceAsRate")}</option>
                  <option value="percent">{t("walkIn.priceAsPercent")}</option>
                  <option value="amount">{t("walkIn.priceAsAmount")}</option>
                </select>
              </label>
              <label className={label}>
                <span>{priceMode === "rate" ? t("walkIn.agreedRate") : priceMode === "percent" ? t("walkIn.percentOff") : t("walkIn.amountOff")}</span>
                <input value={priceValue} onChange={(e) => setPriceValue(e.target.value)} inputMode="numeric" className={input} data-testid="walkin-pricevalue" />
              </label>
              <label className={label}>
                <span>{t("walkIn.appliesTo")}</span>
                <select value={appliesTo} onChange={(e) => setAppliesTo(e.target.value as "WHOLE_TERM" | "FIRST_N_MONTHS")} className={input}>
                  <option value="WHOLE_TERM">{t("walkIn.wholeTerm")}</option>
                  <option value="FIRST_N_MONTHS">{t("walkIn.firstMonths")}</option>
                </select>
              </label>
              {appliesTo === "FIRST_N_MONTHS" && (
                <label className={label}>
                  <span>{t("walkIn.monthsCount")}</span>
                  <input value={priceMonths} onChange={(e) => setPriceMonths(e.target.value)} inputMode="numeric" className={input} />
                </label>
              )}
              <label className={label}>
                <span>{t("walkIn.adminFeeOptional")}</span>
                <input value={adminFee} onChange={(e) => setAdminFee(e.target.value)} inputMode="numeric" placeholder={t("walkIn.adminFeeKeep")} className={input} />
              </label>
              <label className={`${label} sm:col-span-2`}>
                <span>{t("walkIn.priceReason")}</span>
                <input value={priceReason} onChange={(e) => setPriceReason(e.target.value)} placeholder={t("walkIn.priceReasonPlaceholder")} className={input} data-testid="walkin-pricereason" />
              </label>
              {agreedRate !== null && listPrice !== null && (
                <p className="text-sm sm:col-span-2" data-testid="walkin-pricesummary">
                  {t("walkIn.priceSummary", {
                    list: formatIDR(listPrice),
                    agreed: formatIDR(agreedRate),
                    discount: formatIDR(listPrice - agreedRate),
                    percent: listPrice > 0 ? (((listPrice - agreedRate) / listPrice) * 100).toFixed(1) : "0",
                  })}
                </p>
              )}
              <p className="text-xs text-brand-700/60 sm:col-span-2">{t("walkIn.priceNote")}</p>
            </div>
          )}
        </section>

        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => void save()} disabled={!ready} className="rounded bg-brand-700 px-5 py-2.5 text-sm font-medium text-white disabled:opacity-40" data-testid="walkin-save">
            {busy ? t("walkIn.saving") : canApprove ? t("walkIn.saveApprove") : t("walkIn.saveRequest")}
          </button>
          <span className="text-xs text-brand-700/60">{canApprove ? t("walkIn.saveApproveHint") : t("walkIn.saveRequestHint")}</span>
        </div>
      </div>
    </ConsoleShell>
  );
}

export default function NewBookingPage() {
  return (
    <Suspense fallback={null}>
      <NewBookingForm />
    </Suspense>
  );
}
