BEGIN;

ALTER TABLE "whatsapp_instances"
  ADD COLUMN "store_order_notice_interval_seconds" INTEGER NOT NULL DEFAULT 10;

COMMIT;
