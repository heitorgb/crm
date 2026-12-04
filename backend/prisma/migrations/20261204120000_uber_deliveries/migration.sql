ALTER TABLE "store_orders" ADD COLUMN "uber_delivery" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "tenant_users" ADD COLUMN "can_view_uber_deliveries" BOOLEAN NOT NULL DEFAULT true;
