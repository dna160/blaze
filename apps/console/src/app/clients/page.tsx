"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

import { ClientList } from "@/components/ClientList";
import { ConsoleShell } from "@/components/ConsoleShell";
import { NewBookingButton } from "@/components/NewBookingButton";
import { authClient } from "@/lib/auth-client";
import { useT } from "@/lib/i18n";

/** PRD v2 §5.2 / PRD §7.2.5 customer directory — same component as the Reports page section, full width and 25 per page. */
export default function ClientsPage() {
  const { t } = useT();
  const router = useRouter();
  useEffect(() => {
    if (!authClient.getToken()) router.push("/login");
  }, [router]);

  return (
    <ConsoleShell>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">{t("clients.title")}</h1>
          <p className="mt-1 text-sm text-brand-700/60">{t("clients.legend")}</p>
        </div>
        <NewBookingButton />
      </div>
      <div className="mt-6">
        <ClientList />
      </div>
    </ConsoleShell>
  );
}
