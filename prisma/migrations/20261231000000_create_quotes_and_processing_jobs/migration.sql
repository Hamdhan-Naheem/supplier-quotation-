BEGIN;

CREATE TYPE "quote_version_status" AS ENUM ('processing', 'ready', 'needs_review', 'failed');
CREATE TYPE "processing_job_state" AS ENUM ('queued', 'running', 'completed', 'failed');

CREATE TABLE "quotes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "purchase_request_id" UUID NOT NULL,
    "supplier_name" TEXT NOT NULL CHECK (btrim("supplier_name") <> ''),
    "supplier_reference" TEXT CHECK (btrim("supplier_reference") <> ''),
    CONSTRAINT "quotes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "quotes_purchase_request_id_fkey"
        FOREIGN KEY ("purchase_request_id") REFERENCES "purchase_requests" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "quote_versions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "quote_id" UUID NOT NULL,
    "version_number" INTEGER NOT NULL CHECK ("version_number" > 0),
    "supersedes_version_id" UUID CHECK ("supersedes_version_id" <> "id"),
    "file_key" TEXT NOT NULL CHECK (btrim("file_key") <> ''),
    "content_hash" VARCHAR(64) NOT NULL CHECK ("content_hash" ~ '^[a-f0-9]{64}$'),
    "status" "quote_version_status" NOT NULL DEFAULT 'processing',
    "issue_details" JSONB,
    "facts_revision" INTEGER NOT NULL DEFAULT 0 CHECK ("facts_revision" >= 0),
    "processing_generation" INTEGER NOT NULL DEFAULT 1 CHECK ("processing_generation" > 0),
    "issued_at" DATE,
    "valid_until" DATE,
    CONSTRAINT "quote_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "quote_versions_quote_id_fkey"
        FOREIGN KEY ("quote_id") REFERENCES "quotes" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "quote_versions_quote_id_version_number_key" UNIQUE ("quote_id", "version_number"),
    CONSTRAINT "quote_versions_id_quote_id_key" UNIQUE ("id", "quote_id"),
    CONSTRAINT "quote_versions_supersedes_version_id_quote_id_fkey"
        FOREIGN KEY ("supersedes_version_id", "quote_id") REFERENCES "quote_versions" ("id", "quote_id")
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE "processing_jobs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "quote_version_id" UUID NOT NULL,
    "generation" INTEGER NOT NULL CHECK ("generation" > 0),
    "state" "processing_job_state" NOT NULL DEFAULT 'queued',
    "attempt_count" INTEGER NOT NULL DEFAULT 0 CHECK ("attempt_count" >= 0),
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease_owner" TEXT,
    "lease_expires_at" TIMESTAMPTZ(6),
    "last_error" JSONB,
    CONSTRAINT "processing_jobs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "processing_jobs_quote_version_id_fkey"
        FOREIGN KEY ("quote_version_id") REFERENCES "quote_versions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "quotes_purchase_request_id_idx" ON "quotes" ("purchase_request_id");
CREATE INDEX "quote_versions_supersedes_version_id_quote_id_idx" ON "quote_versions" ("supersedes_version_id", "quote_id");
CREATE INDEX "processing_jobs_quote_version_id_generation_idx" ON "processing_jobs" ("quote_version_id", "generation");
CREATE INDEX "processing_jobs_state_next_attempt_at_idx" ON "processing_jobs" ("state", "next_attempt_at");

-- Completed and failed jobs remain available for inspection.
CREATE UNIQUE INDEX "processing_jobs_one_active_per_generation_idx"
    ON "processing_jobs" ("quote_version_id", "generation")
    WHERE "state" IN ('queued', 'running');

COMMIT;
