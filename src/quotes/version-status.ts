import type { Pool } from "pg";
import type { AuthenticatedActor } from "../auth/organization-access.ts";

const statusLabels = {
  processing: "Processing",
  ready: "Ready",
  needs_review: "Needs review",
  failed: "Failed",
} as const;

type StoredStatus = keyof typeof statusLabels;
type JobState = "queued" | "running" | "completed" | "failed";
type ReviewIssue = { code: string; message: string };

type QuoteVersionStatusRow = {
  quoteVersionId: string;
  quoteId: string;
  versionNumber: number;
  status: StoredStatus;
  issueDetails: unknown;
  jobState: JobState | null;
  attemptCount: number | null;
  nextAttemptAt: Date | null;
};

export type QuoteVersionStatus = {
  quoteVersionId: string;
  quoteId: string;
  versionNumber: number;
  status: (typeof statusLabels)[StoredStatus];
  progress: { state: JobState; attemptCount: number; nextAttemptAt: string | null } | null;
  reviewIssues: ReviewIssue[];
};

const scopedVersionSource = `FROM quote_versions AS version
     JOIN quotes AS quote ON quote.id = version.quote_id
     JOIN purchase_requests AS request ON request.id = quote.purchase_request_id AND request.organization_id = $2
     JOIN memberships AS membership ON membership.organization_id = request.organization_id AND membership.user_id = $3`;

function publicReviewIssues(details: unknown): ReviewIssue[] {
  if (!Array.isArray(details)) {
    return [];
  }

  return details.flatMap((issue: unknown) => {
    if (
      typeof issue !== "object" || issue === null ||
      !("code" in issue) || typeof issue.code !== "string" || !issue.code.trim() ||
      !("message" in issue) || typeof issue.message !== "string" || !issue.message.trim()
    ) {
      return [];
    }
    return [{ code: issue.code, message: issue.message }];
  });
}

export async function readQuoteVersionStatus(
  database: Pick<Pool, "query">,
  actor: AuthenticatedActor,
  organizationId: string,
  versionId: string,
): Promise<QuoteVersionStatus | null> {
  const { rows: [version] } = await database.query<QuoteVersionStatusRow>(
    `SELECT version.id AS "quoteVersionId", quote.id AS "quoteId", version.version_number AS "versionNumber",
            version.status, version.issue_details AS "issueDetails", job.state AS "jobState",
            job.attempt_count AS "attemptCount", job.next_attempt_at AS "nextAttemptAt"
     ${scopedVersionSource}
     LEFT JOIN LATERAL (
       SELECT state, attempt_count, next_attempt_at
       FROM processing_jobs
       WHERE quote_version_id = version.id AND generation = version.processing_generation
       ORDER BY (state IN ('queued', 'running')) DESC, next_attempt_at DESC, id DESC
       LIMIT 1
     ) AS job ON TRUE
     WHERE version.id = $1`,
    [versionId, organizationId, actor.userId],
  );
  if (!version) {
    return null;
  }

  const { quoteVersionId, quoteId, versionNumber, status, jobState, attemptCount, nextAttemptAt, issueDetails } = version;
  const progress = jobState === null || attemptCount === null ? null : {
    state: jobState,
    attemptCount,
    nextAttemptAt: jobState === "queued" ? nextAttemptAt?.toISOString() ?? null : null,
  };
  return { quoteVersionId, quoteId, versionNumber, status: statusLabels[status], progress, reviewIssues: publicReviewIssues(issueDetails) };
}

export async function readQuoteVersionOriginal(
  database: Pick<Pool, "query">,
  actor: AuthenticatedActor,
  organizationId: string,
  versionId: string,
): Promise<{ fileKey: string; versionNumber: number } | null> {
  const { rows: [version] } = await database.query<{ fileKey: string; versionNumber: number }>(
    `SELECT version.file_key AS "fileKey", version.version_number AS "versionNumber"
     ${scopedVersionSource}
     WHERE version.id = $1`,
    [versionId, organizationId, actor.userId],
  );
  return version ?? null;
}
