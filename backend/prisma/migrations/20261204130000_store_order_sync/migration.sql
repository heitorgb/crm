ALTER TYPE "StoreOrderStatus" ADD VALUE 'EXCLUIDO';
CREATE TYPE "StoreOrderCommandKind" AS ENUM ('REFRESH', 'EDIT_QUANTITIES', 'CANCEL');

ALTER TABLE "store_orders" ADD COLUMN "store_revision" INTEGER;
CREATE UNIQUE INDEX "store_orders_tenant_id_store_id_id_key" ON "store_orders"("tenant_id", "store_id", "id");

CREATE TABLE "store_order_sync_commands" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "store_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "actor_membership_id" UUID NOT NULL,
    "kind" "StoreOrderCommandKind" NOT NULL,
    "expected_revision" INTEGER,
    "items" JSONB,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),
    CONSTRAINT "store_order_sync_commands_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "store_order_sync_commands_tenant_id_store_id_order_id_fkey"
        FOREIGN KEY ("tenant_id", "store_id", "order_id") REFERENCES "store_orders"("tenant_id", "store_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "store_order_sync_commands_tenant_id_store_id_completed_at_c_idx" ON "store_order_sync_commands"("tenant_id", "store_id", "completed_at", "created_at");
CREATE INDEX "store_order_sync_commands_tenant_id_store_id_order_id_crea_idx" ON "store_order_sync_commands"("tenant_id", "store_id", "order_id", "created_at");
CREATE UNIQUE INDEX "store_order_sync_commands_pending_key" ON "store_order_sync_commands"("tenant_id", "order_id") WHERE "completed_at" IS NULL;
