CREATE UNIQUE INDEX "webhook_integrations_id_tenant_id_key"
    ON "webhook_integrations"("id", "tenant_id");

CREATE TABLE "webhook_integration_groups" (
    "tenant_id" UUID NOT NULL,
    "webhook_id" UUID NOT NULL,
    "group_jid" TEXT NOT NULL,
    "group_name" TEXT,
    "position" INTEGER NOT NULL,
    CONSTRAINT "webhook_integration_groups_pkey" PRIMARY KEY ("webhook_id", "group_jid"),
    CONSTRAINT "webhook_integration_groups_webhook_id_tenant_id_fkey"
        FOREIGN KEY ("webhook_id", "tenant_id") REFERENCES "webhook_integrations"("id", "tenant_id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "webhook_executions" ADD COLUMN "deliveries" JSONB NOT NULL DEFAULT '[]';
