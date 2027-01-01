import type { PoolClient } from "pg";

export type IdempotencyScope = {
  organizationId: string;
  userId: string;
  operation: string;
  key: string;
};

type Claim<Result> =
  | { state: "claimed" | "conflict" | "forbidden" }
  | { state: "replayed"; result: Result };

export async function claimIdempotencyKey<Result extends object>(
  client: PoolClient,
  scope: IdempotencyScope,
  fingerprint: string,
): Promise<Claim<Result>> {
  const values = [scope.organizationId, scope.userId, scope.operation, scope.key];
  const claim = await client.query(
    `INSERT INTO idempotency_records (organization_id, user_id, operation, idempotency_key, request_fingerprint, expires_at)
     VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP + INTERVAL '24 hours')
     ON CONFLICT (organization_id, user_id, operation, idempotency_key) DO UPDATE
     SET request_fingerprint = EXCLUDED.request_fingerprint,
         result = NULL,
         state = 'pending',
         expires_at = EXCLUDED.expires_at
     WHERE idempotency_records.expires_at <= CURRENT_TIMESTAMP
     RETURNING idempotency_key`,
    [...values, fingerprint],
  );
  if (claim.rowCount) {
    return { state: "claimed" };
  }

  // Recheck membership after waiting for a concurrent transaction to finish.
  const { rows: [existing] } = await client.query<{ requestFingerprint: string; result: Result | null }>(
    `SELECT record.request_fingerprint AS "requestFingerprint", record.result
     FROM idempotency_records AS record
     JOIN memberships AS membership
       ON membership.organization_id = record.organization_id AND membership.user_id = record.user_id
     WHERE record.organization_id = $1 AND record.user_id = $2
       AND record.operation = $3 AND record.idempotency_key = $4
     FOR KEY SHARE OF membership`,
    values,
  );
  if (!existing) {
    return { state: "forbidden" };
  }
  if (existing.requestFingerprint !== fingerprint) {
    return { state: "conflict" };
  }
  if (!existing.result) {
    throw new Error("The idempotency record has no completed result.");
  }

  return { state: "replayed", result: existing.result };
}

export async function completeIdempotencyKey(
  client: PoolClient,
  scope: IdempotencyScope,
  result: object,
): Promise<void> {
  const completion = await client.query(
    `UPDATE idempotency_records
     SET result = $5::jsonb, state = 'completed'
     WHERE organization_id = $1 AND user_id = $2 AND operation = $3 AND idempotency_key = $4`,
    [scope.organizationId, scope.userId, scope.operation, scope.key, JSON.stringify(result)],
  );
  if (completion.rowCount !== 1) {
    throw new Error("Could not record the idempotency result.");
  }
}
