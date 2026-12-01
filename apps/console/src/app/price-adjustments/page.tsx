"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, Suspense, useCallback, useEffect, useState } from "react";
import type { PriceAdjustmentListDto } from "@rentos/contracts";

import { ConsoleShell } from "@/components/ConsoleShell";
import { PriceFigures, rupiah } from "@/components/PriceAdjustment";
import { rangeQuery, ReportRange, useReportRange } from "@/components/ReportRange";
import { apiDownload, apiFetch, ApiError } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { CHANGE_STATUS_STYLE, changeStatusLabel, fmtDateTime } from "@/lib/change-requests";
import { tr, useT } from "@/lib/i18n";

const STATUSES = ["ALL", "PENDING", "APPROVED", "REJECTED", "WITHDRAWN"] as const;

/**
 * PRD go-live 2 §15.4 — "Harga khusus / Price adjustments": every negotiated
 * price requested in the range (by request date, WIB), who asked, who decided,
 * and the discount given — with a CSV of exactly what is on screen.
 */
function PriceAdjustmentsReport() {
  const { t } = useT();
  const router = useRouter();
  const [userId, setUserId] = useState<string | null>(null);
  useEffect(() => setUserId(authClient.getUser()?.id ?? null), []);
  const { range, setRange, timeZone } = useReportRange({ userId });
  const [status, setStatus] = useState<(typeof STATUSES)[number]>("ALL");
  const [requestedBy, setRequestedBy] = useState("");
  const [decidedBy, setDecidedBy] = useState("");
  const [data, setData] = useState<PriceAdjustmentListDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const query = range
    ? `${rangeQuery(range)}&status=${status}${requestedBy ? `&requestedBy=${requestedBy}` : ""}${decidedBy ? `&decidedBy=${decidedBy}` : ""}`
    : null;

  const load = useCallback(async () => {
    if (!query) return;
    const token = authClient.getToken();
    if (!token) {
      router.push("/login");
      return;
    }
    try {
      setData(await apiFetch<PriceAdjustmentListDto>(`/change-requests/price-adjustments?${query}`, { token }));
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : tr("price.list.loadFailed"));
    }
  }, [query, router]);

  useEffect(() => {
    void load();
  }, [load]);

  async function download() {
    if (!query || !range) return;
    setDownloading(true);
    try {
      await apiDownload(`/change-requests/price-adjustments.csv?${query}`, authClient.getToken(), `price-adjustments_${range.from}_${range.to}.csv`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : tr("common.errorGeneric"));
    } finally {
      setDownloading(false);
    }
  }

  return (
    <ConsoleShell>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">{t("price.list.title")}</h1>
          <p className="mt-1 max-w-2xl text-sm text-brand-700/60">{t("price.list.intro")}</p>
        </div>
        <button type="button" onClick={download} disabled={!data || downloading} className="rounded border border-brand-600/20 bg-white px-3 py-1.5 text-sm font-medium disabled:opacity-40" data-testid="price-csv">
          {downloading ? t("common.downloading") : t("common.downloadCsv")}
        </button>
      </div>

      <div className="mt-4">{range && <ReportRange value={range} onChange={setRange} timeZone={timeZone} />}</div>

      <div className="mt-3 flex flex-wrap items-end gap-3 text-sm">
        <label className="flex flex-col gap-1">
          <span className="text-xs text-brand-700/60">{t("common.status")}</span>
          <select value={status} onChange={(e) => setStatus(e.target.value as (typeof STATUSES)[number])} className="rounded border border-brand-600/20 bg-white px-2 py-1.5">
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s === "ALL" ? t("common.all") : changeStatusLabel(s)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-brand-700/60">{t("price.list.requester")}</span>
          <select value={requestedBy} onChange={(e) => setRequestedBy(e.target.value)} className="rounded border border-brand-600/20 bg-white px-2 py-1.5">
            <option value="">{t("common.all")}</option>
            {data?.people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-brand-700/60">{t("price.list.approver")}</span>
          <select value={decidedBy} onChange={(e) => setDecidedBy(e.target.value)} className="rounded border border-brand-600/20 bg-white px-2 py-1.5">
            <option value="">{t("common.all")}</option>
            {data?.people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {data && (
        <div className="mt-4 grid gap-3 sm:grid-cols-3" data-testid="price-totals">
          <div className="rounded-lg border border-brand-600/10 bg-white p-3">
            <p className="text-xs text-brand-700/60">{t("price.list.totalRequests")}</p>
            <p className="mt-1 text-lg font-semibold">{data.totals.count}</p>
          </div>
          <div className="rounded-lg border border-brand-600/10 bg-white p-3">
            <p className="text-xs text-brand-700/60">{t("price.list.totalApproved")}</p>
            <p className="mt-1 text-lg font-semibold">{data.totals.approved}</p>
          </div>
          <div className="rounded-lg border border-brand-600/10 bg-white p-3">
            <p className="text-xs text-brand-700/60">{t("price.list.totalDiscount")}</p>
            <p className="mt-1 text-lg font-semibold">{rupiah(data.totals.approvedDiscount)}</p>
            <p className="mt-0.5 text-xs text-brand-700/60">{t("price.list.totalDiscountHint")}</p>
          </div>
        </div>
      )}

      {error && <p className="mt-4 text-sm text-red-600">{error}</p>}
      {!data && !error && <p className="mt-4 text-sm text-brand-700/60">{t("common.loading")}</p>}
      {data && data.rows.length === 0 && <p className="mt-6 text-sm text-brand-700/60">{t("price.list.empty")}</p>}
      {data && data.rows.length > 0 && (
        <div className="mt-4 overflow-x-auto rounded-lg border border-brand-600/10 bg-white">
          <table className="w-full text-left text-sm" data-testid="price-table">
            <thead className="bg-brand-50 text-xs text-brand-700/70">
              <tr>
                <th className="px-3 py-2">{t("price.list.requestedAt")}</th>
                <th className="px-3 py-2">{t("common.customer")}</th>
                <th className="px-3 py-2">{t("common.unit")}</th>
                <th className="px-3 py-2 text-right">{t("price.figures.list")}</th>
                <th className="px-3 py-2 text-right">{t("price.figures.agreed")}</th>
                <th className="px-3 py-2 text-right">{t("price.figures.discount")}</th>
                <th className="px-3 py-2">{t("price.list.requester")}</th>
                <th className="px-3 py-2">{t("price.list.approver")}</th>
                <th className="px-3 py-2">{t("common.status")}</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <Fragment key={r.id}>
                  <tr className="cursor-pointer border-t border-brand-600/10 hover:bg-brand-50/50" onClick={() => setOpenId(openId === r.id ? null : r.id)}>
                    <td className="px-3 py-2 whitespace-nowrap">{fmtDateTime(r.requestedAt)}</td>
                    <td className="px-3 py-2">
                      <Link href={`/bookings/${r.bookingId}`} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
                        {r.customerName}
                      </Link>
                      {r.customerNumber ? <span className="text-brand-700/60"> · #{r.customerNumber}</span> : null}
                    </td>
                    <td className="px-3 py-2">{r.assetCode ?? "—"}</td>
                    <td className="px-3 py-2 text-right">{rupiah(r.price.listPrice)}</td>
                    <td className="px-3 py-2 text-right font-medium">{rupiah(r.price.agreedPrice)}</td>
                    <td className="px-3 py-2 text-right">
                      {rupiah(r.price.discountPerMonth)} <span className="text-xs text-brand-700/60">({r.price.discountPct}%)</span>
                    </td>
                    <td className="px-3 py-2">{r.requestedBy.name}</td>
                    <td className="px-3 py-2">{r.decidedBy?.name ?? "—"}</td>
                    <td className="px-3 py-2">
                      <span className={`rounded-full px-2 py-0.5 text-xs ${CHANGE_STATUS_STYLE[r.status]}`}>{changeStatusLabel(r.status)}</span>
                    </td>
                  </tr>
                  {openId === r.id && (
                    <tr className="border-t border-brand-600/10 bg-brand-50/30">
                      <td colSpan={9} className="px-3 py-3">
                        <PriceFigures price={r.price} requestedBy={r.requestedBy.name} />
                        <p className="mt-2 text-sm">{t("requests.card.reason", { reason: r.reason })}</p>
                        {r.decisionNote && <p className="mt-1 text-xs text-brand-700/60">{r.decisionNote}</p>}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </ConsoleShell>
  );
}

// useReportRange reads the URL (useSearchParams), which Next requires to sit under a Suspense boundary.
export default function PriceAdjustmentsPage() {
  return (
    <Suspense fallback={null}>
      <PriceAdjustmentsReport />
    </Suspense>
  );
}
