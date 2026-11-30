CREATE TABLE "store_order_whatsapp_reminders" (
    "tenant_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "recipient" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),

    CONSTRAINT "store_order_whatsapp_reminders_pkey" PRIMARY KEY ("tenant_id", "order_id", "recipient"),
    CONSTRAINT "store_order_whatsapp_reminders_tenant_id_order_id_fkey"
        FOREIGN KEY ("tenant_id", "order_id") REFERENCES "store_orders"("tenant_id", "id")
        ON DELETE CASCADE ON UPDATE CASCADE
);
