import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { AuthenticatedActor } from "../auth/organization-access.ts";
import { claimIdempotencyKey, completeIdempotencyKey } from "../db/idempotency.ts";
import { removeQuoteOriginal, storeQuoteOriginal, type ValidatedQuoteOriginal } from "./original-files.ts";
import {
  createQuoteRevisionWithProcessingJob,
  createQuoteWithProcessingJob,
  lockQuoteRevisionTarget,
  type SavedQuote,
} from "./storage.ts";

export type AcceptedQuoteUpload = SavedQuote & { status: "Processing" };

type UploadInput = {
  organizationId: string;
  purchaseRequestId: string;
  supplierName: string;
  original: ValidatedQuoteOriginal;
  storageDirectory: string;
  idempotencyKey?: string;
  supersedesQuoteVersionId?: string;
};

export type UploadRejection = "not_found" | "conflict" | "version_not_found" | "version_superseded" | "supplier_mismatch";

type UploadOutcome =
  | { state: "accepted"; result: AcceptedQuoteUpload; replayed: boolean }
  | { state: UploadRejection };

export async function uploadQuote(
  database: Pick<Pool, "connect">,
  actor: AuthenticatedActor,
  input: UploadInput,
): Promise<UploadOutcome> {
  const client = await database.connect();
  let fileKey: string | undefined;
  let commitAttempted = false;
  let discardConnection = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const { rows: [request] } = await client.query<{ id: string; organizationId: string; userId: string }>(
      `SELECT request.id, request.organization_id AS "organizationId", membership.user_id AS "userId"
       FROM purchase_requests AS request
       JOIN memberships AS membership
         ON membership.organization_id = request.organization_id AND membership.user_id = $1
       WHERE request.organization_id = $2 AND request.id = $3
       FOR KEY SHARE OF request, membership`,
      [actor.userId, input.organizationId, input.purchaseRequestId],
    );
    if (!request) {
      await client.query("ROLLBACK");
      return { state: "not_found" };
    }

    const scope = input.idempotencyKey === undefined ? undefined : {
      organizationId: request.organizationId,
      userId: request.userId,
      operation: "quote.upload",
      key: input.idempotencyKey,
    };
    if (scope) {
      const fingerprintParts = [request.id, input.supplierName, input.original.extension, input.original.contentHash];
      if (input.supersedesQuoteVersionId) {
        fingerprintParts.push(input.supersedesQuoteVersionId.toLowerCase());
      }
      const fingerprint = createHash("sha256")
        .update(JSON.stringify(fingerprintParts))
        .digest("hex");
      const claim = await claimIdempotencyKey<AcceptedQuoteUpload>(client, scope, fingerprint);
      if (claim.state !== "claimed") {
        await client.query("ROLLBACK");
        if (claim.state === "replayed") {
          return { state: "accepted", result: claim.result, replayed: true };
        }
        return { state: claim.state === "conflict" ? "conflict" : "not_found" };
      }
    }

    const supersedesId = input.supersedesQuoteVersionId;
    const revision = supersedesId ? await lockQuoteRevisionTarget(client, request.id, supersedesId) : null;
    if (supersedesId) {
      if (!revision) {
        await client.query("ROLLBACK");
        return { state: "version_not_found" };
      }
      if (!revision.isLatest || revision.supplierName !== input.supplierName) {
        await client.query("ROLLBACK");
        return { state: revision.isLatest ? "supplier_mismatch" : "version_superseded" };
      }
    }

    const original = await storeQuoteOriginal(input.original, input.storageDirectory);
    fileKey = original.fileKey;
    const storedFile = { fileKey, contentHash: original.contentHash };
    const quote = revision
      ? await createQuoteRevisionWithProcessingJob(client, revision, storedFile)
      : await createQuoteWithProcessingJob(client, actor, request.organizationId, request.id, {
        ...storedFile,
        supplierName: input.supplierName,
      });
    if (!quote) {
      throw new Error("Could not save the authorized quotation.");
    }

    const result: AcceptedQuoteUpload = { ...quote, status: "Processing" };
    if (scope) {
      await completeIdempotencyKey(client, scope, result);
    }
    commitAttempted = true;
    await client.query("COMMIT");
    return { state: "accepted", result, replayed: false };
  } catch (error) {
    discardConnection = commitAttempted;
    try {
      await client.query("ROLLBACK");
    } catch {
      discardConnection = true;
    }
    // A connection failure during COMMIT can leave the outcome unknown.
    // Keep the file in that case so a committed quote still has its original.
    if (fileKey && !commitAttempted) {
      try {
        await removeQuoteOriginal(input.storageDirectory, fileKey);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Quotation upload and file cleanup failed.");
      }
    }
    throw error;
  } finally {
    client.release(discardConnection);
  }
}
