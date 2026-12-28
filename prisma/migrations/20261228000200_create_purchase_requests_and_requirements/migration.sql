BEGIN;

CREATE TYPE "requirement_priority" AS ENUM ('mandatory', 'preferred');

CREATE TABLE "purchase_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID NOT NULL,
    "created_by" UUID NOT NULL,
    "title" TEXT NOT NULL CHECK (btrim("title") <> ''),
    "currency" VARCHAR(3) CHECK ("currency" ~ '^[A-Z]{3}$'),
    "requirements_revision" INTEGER NOT NULL DEFAULT 1 CHECK ("requirements_revision" > 0),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "purchase_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "purchase_requests_organization_id_fkey"
        FOREIGN KEY ("organization_id") REFERENCES "organizations" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "purchase_requests_created_by_fkey"
        FOREIGN KEY ("created_by") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "requirements" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "purchase_request_id" UUID NOT NULL,
    "field" TEXT NOT NULL CHECK (btrim("field") <> ''),
    "operator" TEXT NOT NULL CHECK (btrim("operator") <> ''),
    "expected_value" JSONB NOT NULL CHECK (jsonb_typeof("expected_value") IN ('number', 'string', 'boolean')),
    "unit" TEXT CHECK (btrim("unit") <> ''),
    "priority" "requirement_priority" NOT NULL,
    CONSTRAINT "requirements_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "requirements_purchase_request_id_fkey"
        FOREIGN KEY ("purchase_request_id") REFERENCES "purchase_requests" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "purchase_requests_organization_id_idx" ON "purchase_requests" ("organization_id");
CREATE INDEX "purchase_requests_created_by_idx" ON "purchase_requests" ("created_by");
CREATE INDEX "requirements_purchase_request_id_idx" ON "requirements" ("purchase_request_id");

COMMIT;
