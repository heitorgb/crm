BEGIN;

CREATE TYPE "StoreOrderWhatsAppReminderKind" AS ENUM ('OVERDUE', 'NEW_ORDER');

ALTER TABLE "store_order_whatsapp_reminders"
  ADD COLUMN "kind" "StoreOrderWhatsAppReminderKind" NOT NULL DEFAULT 'OVERDUE',
  DROP CONSTRAINT "store_order_whatsapp_reminders_pkey",
  ADD CONSTRAINT "store_order_whatsapp_reminders_pkey" PRIMARY KEY ("tenant_id", "order_id", "recipient", "kind");

COMMIT;
