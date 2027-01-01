import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { findOrganizationMembership, type AuthenticatedActor } from "../auth/organization-access.ts";
import { claimIdempotencyKey, completeIdempotencyKey } from "../db/idempotency.ts";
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

  const scope = { organizationId: membership.organizationId, userId: membership.userId, operation, key };
  const claim = await claimIdempotencyKey<PurchaseRequestSummary>(client, scope, fingerprint(input));
  if (claim.state === "forbidden") {
    return { result: null, replayed: false };
  }
  if (claim.state === "conflict") {
    return { conflict: true };
  }
  if (claim.state === "replayed") {
    return { result: claim.result, replayed: true };
  }

  const result = await createPurchaseRequest(client, actor, organizationId, input);
  if (!result) {
    return { result: null, replayed: false };
  }

  await completeIdempotencyKey(client, scope, result);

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
