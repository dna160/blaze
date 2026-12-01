-- PRD go-live 2 §15 — a negotiated price is a booking change request that needs approval.
-- (ALTER TYPE ... ADD VALUE cannot run inside a transaction block that later uses it; nothing here uses it.)
ALTER TYPE "ChangeRequestType" ADD VALUE IF NOT EXISTS 'PRICE_ADJUSTMENT';
