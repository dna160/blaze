"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { authClient } from "@/lib/auth-client";
import { canDo } from "@/lib/capabilities";
import { useT } from "@/lib/i18n";

/**
 * PRD go-live 2 §14.2 — "Pesanan baru" (a walk-in at the counter), on the
 * workbench, the client list, a client page (customer prefilled) and the unit
 * map (unit prefilled). Shown to whoever holds create_booking; the session is
 * read after mount so the server render and the first client render match.
 */
export function NewBookingButton({ customerId, assetId, size = "md" }: { customerId?: string; assetId?: string; size?: "sm" | "md" }) {
  const { t } = useT();
  const [allowed, setAllowed] = useState(false);
  useEffect(() => setAllowed(canDo(authClient.getUser(), "create_booking")), []);
  if (!allowed) return null;
  const q = new URLSearchParams();
  if (customerId) q.set("customerId", customerId);
  if (assetId) q.set("assetId", assetId);
  const href = `/bookings/new${q.toString() ? `?${q.toString()}` : ""}`;
  return (
    <Link
      href={href}
      data-testid="new-booking"
      className={`inline-flex items-center gap-1 rounded bg-brand-700 font-medium text-white hover:opacity-90 ${size === "sm" ? "px-3 py-1.5 text-xs" : "px-4 py-2 text-sm"}`}
    >
      <span aria-hidden>+</span> {t("walkIn.button")}
    </Link>
  );
}
