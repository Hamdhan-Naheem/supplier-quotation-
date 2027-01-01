import type { Pool, PoolClient } from "pg";
import { isUuid, type AuthenticatedActor } from "../auth/organization-access.ts";

type QuoteOriginal = {
  fileKey: string;
  contentHash: string;
};

export type InitialQuoteInput = QuoteOriginal & {
  supplierName: string;
  supplierReference?: string;
};

export type SavedQuote = {
  quoteId: string;
  quoteVersionId: string;
  jobId: string;
};

type QuoteRevisionTarget = {
  quoteId: string;
  versionId: string;
  versionNumber: number;
  supplierName: string;
};

type LockedQuoteRevision = QuoteRevisionTarget & { isLatest: boolean };

const insertJobForNewVersion = `new_job AS (
       INSERT INTO processing_jobs (quote_version_id, generation)
       SELECT id, processing_generation FROM new_version
       RETURNING id, quote_version_id
     )
     SELECT version.quote_id AS "quoteId", version.id AS "quoteVersionId", job.id AS "jobId"
     FROM new_version AS version
     JOIN new_job AS job ON job.quote_version_id = version.id`;

export async function createQuoteWithProcessingJob(
  database: Pick<Pool, "query">,
  actor: AuthenticatedActor,
  organizationId: string,
  purchaseRequestId: string,
  input: InitialQuoteInput,
): Promise<SavedQuote | null> {
  if (!isUuid(actor.userId) || !isUuid(organizationId) || !isUuid(purchaseRequestId)) {
    return null;
  }

  // One PostgreSQL statement keeps all three writes atomic, including the authorization check.
  const { rows } = await database.query<SavedQuote>(
    `WITH accessible_request AS (
       SELECT request.id
       FROM purchase_requests AS request
       JOIN memberships AS membership
         ON membership.organization_id = request.organization_id AND membership.user_id = $1
       WHERE request.organization_id = $2 AND request.id = $3
       FOR KEY SHARE OF request, membership
     ),
     new_quote AS (
       INSERT INTO quotes (purchase_request_id, supplier_name, supplier_reference)
       SELECT id, $4, $5 FROM accessible_request
       RETURNING id
     ),
     new_version AS (
       INSERT INTO quote_versions (quote_id, version_number, file_key, content_hash)
       SELECT id, 1, $6, $7 FROM new_quote
       RETURNING id, quote_id, processing_generation
     ),
     ${insertJobForNewVersion}`,
    [
      actor.userId,
      organizationId,
      purchaseRequestId,
      input.supplierName,
      input.supplierReference ?? null,
      input.fileKey,
      input.contentHash,
    ],
  );

  return rows[0] ?? null;
}

export async function lockQuoteRevisionTarget(
  client: PoolClient,
  purchaseRequestId: string,
  versionId: string,
): Promise<LockedQuoteRevision | null> {
  const { rows: [target] } = await client.query<QuoteRevisionTarget>(
    `SELECT quote.id AS "quoteId", version.id AS "versionId", version.version_number AS "versionNumber",
            quote.supplier_name AS "supplierName"
     FROM quotes AS quote
     JOIN quote_versions AS version ON version.quote_id = quote.id
     WHERE quote.purchase_request_id = $1 AND version.id = $2
     FOR UPDATE OF quote`,
    [purchaseRequestId, versionId],
  );
  if (!target) {
    return null;
  }

  // Read the latest version in a new statement after any competing writer releases the quote lock.
  const { rows: [latest] } = await client.query<{ id: string }>(
    "SELECT id FROM quote_versions WHERE quote_id = $1 ORDER BY version_number DESC LIMIT 1",
    [target.quoteId],
  );
  return { ...target, isLatest: latest?.id === target.versionId };
}

export async function createQuoteRevisionWithProcessingJob(
  client: PoolClient,
  target: LockedQuoteRevision,
  original: QuoteOriginal,
): Promise<SavedQuote> {
  const { rows: [result] } = await client.query<SavedQuote>(
    `WITH new_version AS (
       INSERT INTO quote_versions (quote_id, version_number, supersedes_version_id, file_key, content_hash)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, quote_id, processing_generation
     ),
     ${insertJobForNewVersion}`,
    [target.quoteId, target.versionNumber + 1, target.versionId, original.fileKey, original.contentHash],
  );
  if (!result) {
    throw new Error("Could not store the quotation revision and processing job.");
  }
  return result;
}
