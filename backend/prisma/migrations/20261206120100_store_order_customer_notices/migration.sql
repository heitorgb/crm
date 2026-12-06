BEGIN;

CREATE TYPE "StoreOrderNoticeStatus" AS ENUM ('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'DISCARDED');

CREATE TABLE "store_order_customer_notices" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "order_id" UUID NOT NULL,
  "status_change_id" UUID NOT NULL,
  "order_status" "StoreOrderStatus" NOT NULL,
  "contact_id" UUID NOT NULL,
  "whatsapp_instance_id" UUID NOT NULL,
  "status" "StoreOrderNoticeStatus" NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "queued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "claimed_until" TIMESTAMP(3),
  "message_id" UUID,
  "error_code" TEXT,
  "sent_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "store_order_customer_notices_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "store_order_notice_slots" (
  "whatsapp_instance_id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "next_send_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "busy_until" TIMESTAMP(3),

  CONSTRAINT "store_order_notice_slots_pkey" PRIMARY KEY ("whatsapp_instance_id")
);

CREATE INDEX "store_order_customer_notices_status_next_attempt_at_idx"
  ON "store_order_customer_notices"("status", "next_attempt_at");

CREATE INDEX "store_order_customer_notices_instance_status_next_idx"
  ON "store_order_customer_notices"("tenant_id", "whatsapp_instance_id", "status", "next_attempt_at");

CREATE INDEX "store_order_customer_notices_tenant_id_order_id_created_at_idx"
  ON "store_order_customer_notices"("tenant_id", "order_id", "created_at");

CREATE UNIQUE INDEX "store_order_customer_notices_tenant_id_status_change_id_con_key"
  ON "store_order_customer_notices"("tenant_id", "status_change_id", "contact_id");

ALTER TABLE "store_order_customer_notices"
  ADD CONSTRAINT "store_order_customer_notices_tenant_id_order_id_fkey"
  FOREIGN KEY ("tenant_id", "order_id") REFERENCES "store_orders"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "store_order_customer_notices"
  ADD CONSTRAINT "store_order_customer_notices_status_change_id_fkey"
  FOREIGN KEY ("status_change_id") REFERENCES "store_order_status_changes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "store_order_customer_notices"
  ADD CONSTRAINT "store_order_customer_notices_tenant_id_contact_id_fkey"
  FOREIGN KEY ("tenant_id", "contact_id") REFERENCES "contacts"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "store_order_customer_notices"
  ADD CONSTRAINT "store_order_customer_notices_whatsapp_instance_id_fkey"
  FOREIGN KEY ("whatsapp_instance_id") REFERENCES "whatsapp_instances"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "store_order_notice_slots"
  ADD CONSTRAINT "store_order_notice_slots_whatsapp_instance_id_fkey"
  FOREIGN KEY ("whatsapp_instance_id") REFERENCES "whatsapp_instances"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
