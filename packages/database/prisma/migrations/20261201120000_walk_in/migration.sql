-- PRD go-live 2 §14 — walk-in bookings entered at the counter.

CREATE TYPE "BookingChannel" AS ENUM ('STOREFRONT', 'WALK_IN', 'LEGACY');

ALTER TABLE "bookings" ADD COLUMN "channel" "BookingChannel" NOT NULL DEFAULT 'STOREFRONT';
ALTER TABLE "bookings" ADD COLUMN "created_by_user_id" UUID;
-- Imported rentals came from Booqable; everything else so far came through the storefront.
UPDATE "bookings" SET "channel" = 'LEGACY' WHERE "legacy_booking_number" IS NOT NULL;
CREATE INDEX "bookings_tenant_id_channel_idx" ON "bookings"("tenant_id", "channel");

-- §14.3 "Jangan kirim WhatsApp", and who registered a customer at the counter.
ALTER TABLE "customers" ADD COLUMN "do_not_message" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "customers" ADD COLUMN "created_by_user_id" UUID;
