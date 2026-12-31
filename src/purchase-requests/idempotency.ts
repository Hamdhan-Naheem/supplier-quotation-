import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { findOrganizationMembership, type AuthenticatedActor } from "../auth/organization-access.ts";
import { createPurchaseRequest, type PurchaseRequestInput, type PurchaseRequestSummary } from "./storage.ts";

type PurchaseRequestOutcome =
  | { conflict: true }
  | { result: PurchaseRequestSummary | null; replayed: boolean };

const operation = "purchase_request.create";

function fingerprint(input: PurchaseRequestInput): string {
  const normalized = {
    title: input.title,
    currency: input.currency ?? null,
    requirements: input.requirements.map(({ field, operator, value, unit, priority }) => ({
      field,
      operator,
      value,
      unit: unit ?? null,
      priority,
    })),
  };

  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

async function createOrReplay(
  client: PoolClient,
  actor: AuthenticatedActor,
  organizationId: string,
  key: string,
  input: PurchaseRequestInput,
): Promise<PurchaseRequestOutcome> {
  const membership = await findOrganizationMembership(client, actor, organizationId);
  if (!membership) {
    return { result: null, replayed: false };
  }

  const scope = [membership.organizationId, membership.userId, operation, key];
  const requestFingerprint = fingerprint(input);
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
    [...scope, requestFingerprint],
  );

  if (claim.rowCount === 0) {
    // A concurrent create can finish while the claim waits. Check current membership before replaying.
    const { rows: [existing] } = await client.query<{
      requestFingerprint: string;
      result: PurchaseRequestSummary | null;
    }>(
      `SELECT record.request_fingerprint AS "requestFingerprint", record.result
       FROM idempotency_records AS record
       JOIN memberships AS membership
         ON membership.organization_id = record.organization_id AND membership.user_id = record.user_id
       WHERE record.organization_id = $1 AND record.user_id = $2
         AND record.operation = $3 AND record.idempotency_key = $4
       FOR KEY SHARE OF membership`,
      scope,
    );

    if (!existing) {
      return { result: null, replayed: false };
    }
    if (existing.requestFingerprint !== requestFingerprint) {
      return { conflict: true };
    }
    if (!existing.result) {
      throw new Error("The idempotency record has no completed purchase request.");
    }

    return { result: existing.result, replayed: true };
  }

  const result = await createPurchaseRequest(client, actor, organizationId, input);
  if (!result) {
    return { result: null, replayed: false };
  }

  const completion = await client.query(
    `UPDATE idempotency_records
     SET result = $5::jsonb, state = 'completed'
     WHERE organization_id = $1 AND user_id = $2 AND operation = $3 AND idempotency_key = $4`,
    [...scope, JSON.stringify(result)],
  );
  if (completion.rowCount !== 1) {
    throw new Error("Could not record the purchase request result.");
  }

  return { result, replayed: false };
}

export async function createIdempotentPurchaseRequest(
  database: Pick<Pool, "connect">,
  actor: AuthenticatedActor,
  organizationId: string,
  key: string,
  input: PurchaseRequestInput,
): Promise<PurchaseRequestOutcome> {
  const client = await database.connect();
  let discardConnection = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const outcome = await createOrReplay(client, actor, organizationId, key, input);
    await client.query("result" in outcome && outcome.result ? "COMMIT" : "ROLLBACK");
    return outcome;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discardConnection = true;
    }
    throw error;
  } finally {
    client.release(discardConnection);
  }
}
