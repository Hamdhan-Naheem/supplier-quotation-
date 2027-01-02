import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { writeQuoteExtraction } from "../documents/extraction/extraction-storage.ts";
import type { ExtractedQuoteDocument, SourceLocation } from "../documents/parsing/blocks.ts";

export const quoteJobLeaseMs = 60_000;

export type ClaimedQuoteJob = {
  jobId: string;
  quoteVersionId: string;
  generation: number;
  attemptCount: number;
  leaseOwner: string;
  fileKey: string;
  contentHash: string;
};

export type QuoteProcessingIssue = { code: string; message: string; source?: SourceLocation };

export type QuoteJobOutcome =
  | { document: ExtractedQuoteDocument; issues: readonly QuoteProcessingIssue[]; modelOutput?: unknown }
  | { failure: QuoteProcessingIssue };

type JobResult = "completed" | "needs_review" | "failed" | "lease_lost";

const activeLease = `
  job.id = $1 AND job.lease_owner = $2 AND job.quote_version_id = $3 AND job.generation = $4
  AND job.state = 'running' AND job.lease_expires_at > clock_timestamp()`;

export async function claimNextQuoteJob(client: Pick<PoolClient, "query">): Promise<ClaimedQuoteJob | null> {
  const { rows: [job] } = await client.query<ClaimedQuoteJob>(
    `WITH candidate AS (
       SELECT job.id, version.file_key, version.content_hash
       FROM processing_jobs AS job
       JOIN quote_versions AS version ON version.id = job.quote_version_id
         AND version.processing_generation = job.generation AND version.status = 'processing'
       WHERE (job.state = 'queued' AND job.next_attempt_at <= CURRENT_TIMESTAMP)
          OR (job.state = 'running' AND job.lease_expires_at <= CURRENT_TIMESTAMP)
       ORDER BY job.next_attempt_at, job.id
       LIMIT 1
       FOR UPDATE OF job SKIP LOCKED
     )
     UPDATE processing_jobs AS job
     SET state = 'running', attempt_count = job.attempt_count + 1,
         lease_owner = $1, lease_expires_at = clock_timestamp() + $2::integer * INTERVAL '1 millisecond'
     FROM candidate
     WHERE job.id = candidate.id
     RETURNING job.id AS "jobId", job.quote_version_id AS "quoteVersionId", job.generation,
       job.attempt_count AS "attemptCount", job.lease_owner AS "leaseOwner",
       candidate.file_key AS "fileKey", candidate.content_hash AS "contentHash"`,
    [randomUUID(), quoteJobLeaseMs],
  );
  return job ?? null;
}

export async function renewQuoteJobLease(client: Pick<PoolClient, "query">, job: ClaimedQuoteJob): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE processing_jobs AS job
     SET lease_expires_at = clock_timestamp() + $5::integer * INTERVAL '1 millisecond'
     FROM quote_versions AS version
     WHERE ${activeLease}
       AND version.id = job.quote_version_id AND version.processing_generation = job.generation
       AND version.status = 'processing'`,
    [job.jobId, job.leaseOwner, job.quoteVersionId, job.generation, quoteJobLeaseMs],
  );
  return rowCount === 1;
}

// Check the claim and publish the extraction and job outcome in a single transaction.
export async function finishQuoteJob(
  client: PoolClient,
  job: ClaimedQuoteJob,
  outcome: QuoteJobOutcome,
): Promise<JobResult> {
  if ("document" in outcome && outcome.document.quoteVersionId !== job.quoteVersionId) {
    throw new Error("The extraction belongs to a different quote version.");
  }

  await client.query("BEGIN");
  try {
    const version = await client.query(
      `SELECT id FROM quote_versions
       WHERE id = $1 AND processing_generation = $2 AND status = 'processing'
       FOR NO KEY UPDATE`,
      [job.quoteVersionId, job.generation],
    );
    if (version.rowCount !== 1) {
      await client.query("ROLLBACK");
      return "lease_lost";
    }

    const failure = "failure" in outcome ? outcome.failure : null;
    const finished = await client.query(
      `UPDATE processing_jobs AS job
       SET state = $5::processing_job_state, lease_owner = NULL, lease_expires_at = NULL, last_error = $6::jsonb
       WHERE ${activeLease}`,
      [job.jobId, job.leaseOwner, job.quoteVersionId, job.generation,
        failure ? "failed" : "completed", failure ? JSON.stringify(failure) : null],
    );
    if (finished.rowCount !== 1) {
      await client.query("ROLLBACK");
      return "lease_lost";
    }

    if ("document" in outcome) {
      await writeQuoteExtraction(client, outcome.document, job.generation, outcome.modelOutput);
    }
    const issues = "failure" in outcome ? [outcome.failure] : outcome.issues;
    const status = failure ? "failed" : issues.length > 0 ? "needs_review" : "processing";
    await client.query(
      "UPDATE quote_versions SET status = $2::quote_version_status, issue_details = $3::jsonb WHERE id = $1",
      [job.quoteVersionId, status, issues.length > 0 ? JSON.stringify(issues) : null],
    );
    await client.query("COMMIT");
    return status === "processing" ? "completed" : status;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
