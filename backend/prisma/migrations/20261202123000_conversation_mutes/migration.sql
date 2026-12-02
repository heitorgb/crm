CREATE UNIQUE INDEX "conversations_tenant_id_id_key" ON "conversations"("tenant_id", "id");

CREATE TABLE "conversation_mutes" (
    "tenant_id" UUID NOT NULL,
    "tenant_user_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "muted_until" TIMESTAMP(3),

    CONSTRAINT "conversation_mutes_pkey" PRIMARY KEY ("tenant_id", "tenant_user_id", "conversation_id"),
    CONSTRAINT "conversation_mutes_tenant_id_tenant_user_id_fkey"
        FOREIGN KEY ("tenant_id", "tenant_user_id") REFERENCES "tenant_users"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "conversation_mutes_tenant_id_conversation_id_fkey"
        FOREIGN KEY ("tenant_id", "conversation_id") REFERENCES "conversations"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "conversation_mutes_tenant_id_conversation_id_idx" ON "conversation_mutes"("tenant_id", "conversation_id");
