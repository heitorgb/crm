ALTER TABLE "stores" ADD COLUMN "separation_reminder_whatsapp_recipients" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
