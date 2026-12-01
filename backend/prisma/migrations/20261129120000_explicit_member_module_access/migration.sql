BEGIN;

ALTER TABLE "tenant_users" ADD COLUMN "module_access_restricted" BOOLEAN NOT NULL DEFAULT false;

UPDATE "tenant_users" AS member
SET "module_access_restricted" = true
WHERE EXISTS (
    SELECT 1
    FROM "tenant_user_modules" AS access
    WHERE access."tenant_id" = member."tenant_id"
      AND access."tenant_user_id" = member."id"
);

COMMIT;
