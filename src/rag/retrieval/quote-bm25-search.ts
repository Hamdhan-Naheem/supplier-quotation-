import type { Pool } from "pg";
import { isUuid, type AuthenticatedActor } from "../../auth/organization-access.ts";
import type { Bm25Scope, createQdrantBm25 } from "./qdrant-bm25.ts";

type SearchInput = {
  organizationId: string;
  purchaseRequestId: string;
  quoteVersionIds: readonly string[];
  text: string;
  limit?: number;
};

type VisibleChunk = {
  chunkId: string;
  quoteVersionId: string;
  generation: number;
  contentHash: string;
  text: string;
  sourceLocators: unknown;
};

const visibleVersions = `
  SELECT version.id AS "quoteVersionId", version.processing_generation AS generation
  FROM quote_versions AS version
  JOIN quotes AS quote ON quote.id = version.quote_id
  JOIN purchase_requests AS purchase ON purchase.id = quote.purchase_request_id
  JOIN memberships AS membership ON membership.organization_id = purchase.organization_id AND membership.user_id = $1
  WHERE purchase.organization_id = $2 AND purchase.id = $3
    AND version.id = ANY($4::uuid[]) AND version.status = ANY($5::quote_version_status[])`;

export class QuoteSearchError extends Error {}

export async function searchQuoteBm25(
  database: Pick<Pool, "query">,
  actor: AuthenticatedActor,
  input: SearchInput,
  qdrant: Pick<ReturnType<typeof createQdrantBm25>, "search">,
  { allowProcessing = false }: { allowProcessing?: boolean } = {},
) {
  const { organizationId, purchaseRequestId, quoteVersionIds, limit = 10 } = input;
  const text = input.text.trim();
  if (!text || !Number.isSafeInteger(limit) || limit < 1) throw new QuoteSearchError("Supply search text and a positive result limit.");
  if (quoteVersionIds.length === 0 || ![actor.userId, organizationId, purchaseRequestId, ...quoteVersionIds].every(isUuid)) {
    throw new QuoteSearchError("Supply valid organization, purchase request, and selected quote version IDs.");
  }

  const selected = [...new Set(quoteVersionIds.map((id) => id.toLowerCase()))];
  const statuses = allowProcessing ? ["ready", "processing"] : ["ready"];
  const params = [actor.userId, organizationId, purchaseRequestId, selected, statuses];
  const { rows: versions } = await database.query<Bm25Scope["versions"][number]>(visibleVersions, params);
  if (versions.length !== selected.length) {
    throw new QuoteSearchError("One or more selected quote versions are unavailable for this buyer and purchase request.");
  }

  const candidates = await qdrant.search(text, {
    organizationId: organizationId.toLowerCase(), purchaseRequestId: purchaseRequestId.toLowerCase(), versions,
  }, limit);
  if (candidates.length === 0) return [];

  const { rows: chunks } = await database.query<VisibleChunk>(
    `WITH allowed AS (${visibleVersions})
     SELECT chunk.id AS "chunkId", chunk.quote_version_id AS "quoteVersionId", chunk.generation,
            chunk.content_hash AS "contentHash", chunk.text, chunk.source_locators AS "sourceLocators"
     FROM chunk_records AS chunk
     JOIN allowed ON allowed."quoteVersionId" = chunk.quote_version_id AND allowed.generation = chunk.generation
     WHERE chunk.id = ANY($6::uuid[]) AND chunk.index_status = 'indexed'`,
    [...params, candidates.map(({ chunkId }) => chunkId)],
  );

  const searchedGenerations = new Map(versions.map(({ quoteVersionId, generation }) => [quoteVersionId, generation]));
  const currentChunks = new Map(chunks.map((chunk) => [chunk.chunkId, chunk]));
  return candidates.flatMap(({ chunkId, score, contentHash }) => {
    const chunk = currentChunks.get(chunkId);
    if (!chunk || chunk.contentHash !== contentHash || searchedGenerations.get(chunk.quoteVersionId) !== chunk.generation) return [];
    return [{ ...chunk, score }];
  });
}
