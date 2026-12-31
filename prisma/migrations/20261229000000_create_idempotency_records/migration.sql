BEGIN;

CREATE TYPE "idempotency_state" AS ENUM ('pending', 'completed');

CREATE TABLE "idempotency_records" (
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "operation" VARCHAR(64) NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "request_fingerprint" VARCHAR(64) NOT NULL CHECK ("request_fingerprint" ~ '^[a-f0-9]{64}$'),
    "result" JSONB,
    "state" "idempotency_state" NOT NULL DEFAULT 'pending',
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("organization_id", "user_id", "operation", "idempotency_key"),
    CONSTRAINT "idempotency_records_organization_id_fkey"
        FOREIGN KEY ("organization_id") REFERENCES "organizations" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "idempotency_records_user_id_fkey"
        FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "idempotency_records_state_result_check" CHECK (
        ("state" = 'pending' AND "result" IS NULL)
        OR ("state" = 'completed' AND "result" IS NOT NULL AND jsonb_typeof("result") = 'object')
    )
);

CREATE INDEX "idempotency_records_user_id_idx" ON "idempotency_records" ("user_id");
CREATE INDEX "idempotency_records_expires_at_idx" ON "idempotency_records" ("expires_at");

COMMIT;
