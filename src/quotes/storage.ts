import type { Pool } from "pg";
import { isUuid, type AuthenticatedActor } from "../auth/organization-access.ts";

export type InitialQuoteInput = {
  supplierName: string;
  supplierReference?: string;
  fileKey: string;
  contentHash: string;
};

export type SavedQuote = {
  quoteId: string;
  quoteVersionId: string;
  jobId: string;
};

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
     new_job AS (
       INSERT INTO processing_jobs (quote_version_id, generation)
       SELECT id, processing_generation FROM new_version
       RETURNING id, quote_version_id
     )
     SELECT version.quote_id AS "quoteId", version.id AS "quoteVersionId", job.id AS "jobId"
     FROM new_version AS version
     JOIN new_job AS job ON job.quote_version_id = version.id`,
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
