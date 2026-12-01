import {
  findOrCreateCustomerAccessToken,
  getPrismaClient,
  customerOptOutBlock,
  outboundBlock,
  recordSuppressed,
  resolveMessagingConfig,
  waBridgeSendText,
  withTenantContext,
} from "@rentos/database";
import { buildMagicLinkUrl, buildWhatsAppTemplatePayload, renderMessage } from "@rentos/domain";

/**
 * Standalone counterpart to apps/api's NotificationsService — same
 * QUEUED -> SENT/FAILED persistence discipline, same MESSAGING_PROVIDER /
 * EMAIL_PROVIDER env switches, same channel routing by
 * Customer.preferredChannel (PRD v2 D3) and the same magic links (PRD v2
 * §9), deliberately without NestJS: the worker is a plain BullMQ process
 * (PRD §11 "BullMQ workers"), not a second Nest app, so pulling in the DI
 * container here would buy nothing.
 */
export async function notify(params: {
  tenantId: string;
  customerId?: string;
  channel?: "WHATSAPP" | "EMAIL";
  templateKey: string;
  recipient: string;
  variables: Record<string, string>;
  /** #42 — CUSTOMER (default) or ADMIN, so a reminder can fan out to both. */
  recipientRole?: "CUSTOMER" | "ADMIN";
}): Promise<void> {
  const prisma = getPrismaClient();
  const channel = params.channel ?? "WHATSAPP";

  // PRD go-live §9.1 — same kill switch as apps/api's NotificationsService.notify.
  // PRD go-live 2 §8.1 — and the test allowlist, which is why it is told the recipient.
  const blocked =
    (await outboundBlock(prisma, params.tenantId, params.recipient)) ??
    // PRD go-live 2 §14.3 — a customer who asked not to be messaged.
    (await customerOptOutBlock(prisma, params.tenantId, params.customerId, params.recipientRole));
  if (blocked) {
    await withTenantContext(prisma, params.tenantId, (tx) =>
      recordSuppressed(tx, {
        tenantId: params.tenantId,
        customerId: params.customerId,
        channel,
        templateKey: params.templateKey,
        recipient: params.recipient,
        recipientRole: params.recipientRole,
        payload: params.variables,
        reason: blocked,
      }),
    );
    console.log(`[suppressed] ${params.templateKey} -> ${params.recipient}: ${blocked.message}`);
    return;
  }

  const record = await withTenantContext(prisma, params.tenantId, (tx) =>
    tx.notification.create({
      data: {
        tenantId: params.tenantId,
        customerId: params.customerId,
        channel,
        templateKey: params.templateKey,
        recipientRole: params.recipientRole ?? "CUSTOMER",
        recipient: params.recipient,
        payload: params.variables,
        status: "QUEUED",
      },
    }),
  );

  try {
    const providerRef =
      channel === "EMAIL"
        ? await sendEmail(params.recipient, params.templateKey, params.variables)
        : await sendWhatsApp(params.tenantId, params.templateKey, params.recipient, params.variables);
    await withTenantContext(prisma, params.tenantId, (tx) =>
      tx.notification.update({ where: { id: record.id }, data: { status: "SENT", providerRef, sentAt: new Date() } }),
    );
  } catch (err) {
    await withTenantContext(prisma, params.tenantId, (tx) =>
      tx.notification.update({
        where: { id: record.id },
        data: { status: "FAILED", error: (err as Error).message },
      }),
    );
  }
}

/** Channel-aware send with a magic link — mirrors NotificationsService.notifyCustomer exactly. */
export async function notifyCustomer(params: {
  tenantId: string;
  tenantSlug: string;
  customer: { id: string; phone: string | null; email: string | null; fullName?: string | null; preferredChannel: "WHATSAPP" | "EMAIL" };
  templateKey: string;
  variables: Record<string, string>;
  link?: { purpose: string; next: string };
}): Promise<void> {
  const { customer } = params;
  const wantsEmail = customer.preferredChannel === "EMAIL";
  const channel: "WHATSAPP" | "EMAIL" = wantsEmail && customer.email ? "EMAIL" : !wantsEmail && customer.phone ? "WHATSAPP" : customer.email ? "EMAIL" : "WHATSAPP";
  const recipient = channel === "EMAIL" ? customer.email : customer.phone;
  if (!recipient) {
    console.warn(`Customer ${customer.id} has neither phone nor email — ${params.templateKey} not sent.`);
    return;
  }
  const variables = { ...params.variables };
  if (!variables.customerName) variables.customerName = customer.fullName ?? "Pelanggan";
  if (params.link) {
    const prisma = getPrismaClient();
    const { token } = await withTenantContext(prisma, params.tenantId, (tx) =>
      findOrCreateCustomerAccessToken(tx, params.tenantId, customer.id, params.link!.purpose),
    );
    variables.link = buildMagicLinkUrl(await storefrontBaseUrl(params.tenantId, params.tenantSlug), token, params.link.next);
  }
  await notify({ tenantId: params.tenantId, customerId: customer.id, channel, templateKey: params.templateKey, recipient, variables });
}

async function storefrontBaseUrl(tenantId: string, tenantSlug: string): Promise<string> {
  const prisma = getPrismaClient();
  const primary = await prisma.tenantDomain.findFirst({ where: { tenantId, isPrimary: true } });
  const domain = primary?.domain;
  if (domain && !/\.(local|test|localhost)$/.test(domain) && domain !== "localhost") return `https://${domain}`;
  const envBase = process.env.STOREFRONT_BASE_URL;
  if (envBase) return envBase.replace("{tenant}", tenantSlug);
  return "http://localhost:3000";
}

/**
 * The worker's own WhatsApp sender — same wire format as apps/api's
 * WhatsAppCloudMessagingProvider, but resolved per tenant: since #40 the
 * number belongs to the organization and is set from the console, so a cron
 * job sending a dunning reminder must look the credentials up for the tenant
 * it is currently iterating, not read one pair of env vars for the whole
 * process. resolveMessagingConfig falls back to those env vars, then to
 * console_log, so a half-onboarded org still produces an auditable log line
 * instead of throwing inside a batch and skipping the rest of the tenants.
 */
async function sendWhatsApp(tenantId: string, templateKey: string, to: string, variables: Record<string, string>): Promise<string> {
  const config = await resolveMessagingConfig(getPrismaClient(), tenantId);
  if (config.provider === "whatsapp_linked" && config.linked) {
    // Linked device (apps/wa-bridge): the rendered copy as plain text, exactly
    // as apps/api's WhatsAppLinkedMessagingProvider sends it. The bridge paces
    // sends per number, so a batch job's loop simply waits its turn here.
    const { id } = await waBridgeSendText(config.linked, to, renderMessage(templateKey, variables).text);
    return id;
  }
  if (config.provider !== "whatsapp_cloud" || !config.whatsapp) {
    console.log(`[WA -> ${to}] ${templateKey} ${JSON.stringify(variables)}`);
    return `console-${Date.now()}`;
  }

  const { accessToken, phoneNumberId } = config.whatsapp;
  // Same shared registry as apps/api's provider — one wire format, two senders.
  const payload = buildWhatsAppTemplatePayload(templateKey, to, variables);
  const graphBase = process.env.WHATSAPP_GRAPH_BASE_URL ?? "https://graph.facebook.com/v21.0";
  const response = await fetch(`${graphBase}/${phoneNumberId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`WhatsApp Cloud API error ${response.status}: ${(await response.text()).slice(0, 300)}`);
  const json = (await response.json()) as { messages?: Array<{ id: string }> };
  return json.messages?.[0]?.id ?? "unknown";
}

async function sendEmail(to: string, templateKey: string, variables: Record<string, string>): Promise<string> {
  const { subject, text } = renderMessage(templateKey, variables);
  if (process.env.EMAIL_PROVIDER !== "resend") {
    console.log(`[EMAIL -> ${to}] ${subject}\n${text}`);
    return `console-${Date.now()}`;
  }
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!apiKey || !from) throw new Error("RESEND_API_KEY / EMAIL_FROM are not configured.");
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, text }),
  });
  if (!response.ok) throw new Error(`Resend API error ${response.status}`);
  const json = (await response.json()) as { id?: string };
  return json.id ?? "unknown";
}
