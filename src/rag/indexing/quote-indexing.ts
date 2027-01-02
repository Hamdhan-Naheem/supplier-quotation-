import type { PoolClient } from "pg";
import { isUuid } from "../../auth/organization-access.ts";
import { embedQuoteChunks } from "../embeddings/openai-embeddings.ts";
import type { createQdrantIndex, DensePoint } from "./qdrant-index.ts";

const batchSize = 16;
const lockKey = "hashtextextended($1::uuid::text, 25)";

type IndexScope = {
  generation: number;
  organization_id: string;
  purchase_request_id: string;
  quote_id: string;
};

type IndexChunk = {
  id: string;
  text: string;
  chunk_type: string;
  content_hash: string;
  source_locators: unknown;
  block_position: number;
  row_number: number;
};

type ChunkForEmbedding = Pick<IndexChunk, "id" | "text" | "content_hash">;

type IndexServices = {
  index: ReturnType<typeof createQdrantIndex>;
  embed?: typeof embedQuoteChunks;
};

export class QuoteIndexingError extends Error {}

async function readScope(client: PoolClient, quoteVersionId: string, lock = false) {
  const { rows: [scope] } = await client.query<IndexScope>(
    `SELECT version.processing_generation AS generation, pr.organization_id,
            quote.purchase_request_id, quote.id AS quote_id
     FROM quote_versions AS version
     JOIN quotes AS quote ON quote.id = version.quote_id
     JOIN purchase_requests AS pr ON pr.id = quote.purchase_request_id
     WHERE version.id = $1 AND version.status = 'processing'
       AND EXISTS (
         SELECT 1 FROM processing_jobs AS job
         WHERE job.quote_version_id = version.id AND job.generation = version.processing_generation
           AND job.state = 'completed'
       ) AND NOT EXISTS (
         SELECT 1 FROM processing_jobs AS job
         WHERE job.quote_version_id = version.id AND job.generation = version.processing_generation
           AND job.state IN ('queued', 'running')
       )` + (lock ? " FOR NO KEY UPDATE OF version" : ""),
    [quoteVersionId],
  );
  return scope;
}

async function publishBatch(
  client: PoolClient,
  quoteVersionId: string,
  generation: number,
  batch: readonly ChunkForEmbedding[],
  { config, embeddings }: Awaited<ReturnType<typeof embedQuoteChunks>>,
  { index }: IndexServices,
) {
  const ids = batch.map(({ id }) => id);
  const expectedHashes = new Map(batch.map(({ id, content_hash }) => [id, content_hash]));
  const vectors = new Map(embeddings.map(({ chunkId, vector }) => [chunkId, vector]));
  await client.query("BEGIN");
  try {
    // Fence changes to this version while acknowledging the Qdrant write and recording progress.
    const scope = await readScope(client, quoteVersionId, true);
    if (scope?.generation !== generation) {
      throw new QuoteIndexingError("The quote changed processing generation or status during indexing.");
    }
    const { rows } = await client.query<IndexChunk>(
      `SELECT id, text, chunk_type, content_hash, source_locators, block_position, row_number
       FROM chunk_records
       WHERE quote_version_id = $1 AND generation = $2 AND index_status = 'pending' AND id = ANY($3::uuid[])`,
      [quoteVersionId, generation, ids],
    );
    if (rows.length !== ids.length || rows.some((chunk) => chunk.content_hash !== expectedHashes.get(chunk.id))) {
      throw new QuoteIndexingError("The saved chunks changed during indexing. Run the command again.");
    }

    const points: DensePoint[] = rows.map(({ id, ...chunk }) => {
      const vector = vectors.get(id);
      if (!vector) throw new QuoteIndexingError("An embedding is missing for a saved chunk.");
      return {
        id,
        vector: { dense: vector },
        payload: {
          ...scope,
          ...chunk,
          quote_version_id: quoteVersionId,
          embedding_model: config.model,
          embedding_dimensions: config.dimensions,
          embedding_version: config.version,
        },
      };
    });
    await index.upsert(points);
    const updated = await client.query(
      `UPDATE chunk_records SET index_status = 'indexed'
       WHERE quote_version_id = $1 AND generation = $2 AND index_status = 'pending' AND id = ANY($3::uuid[])`,
      [quoteVersionId, generation, ids],
    );
    if (updated.rowCount !== ids.length) {
      throw new QuoteIndexingError("Could not record indexing progress for the entire batch.");
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Each invocation owns its checked-out PostgreSQL session until the advisory lock is released.
export async function indexQuoteDenseChunks(client: PoolClient, versionId: string, services: IndexServices) {
  if (!isUuid(versionId)) throw new QuoteIndexingError("A valid quote version UUID is required.");
  const quoteVersionId = versionId.toLowerCase();
  const { rows: [lock] } = await client.query<{ acquired: boolean }>(
    `SELECT pg_try_advisory_lock(${lockKey}) AS acquired`, [quoteVersionId],
  );
  if (!lock.acquired) throw new QuoteIndexingError("This quote version is already being indexed.");

  try {
    const scope = await readScope(client, quoteVersionId);
    if (!scope) throw new QuoteIndexingError("Indexing requires a processing quote version with a completed current extraction.");
    const params = [quoteVersionId, scope.generation];
    const { rows: [prepared] } = await client.query<{ available: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM chunk_records WHERE quote_version_id = $1 AND generation = $2 AND index_status <> 'obsolete'
       ) AS available`, params,
    );
    if (!prepared.available) {
      throw new QuoteIndexingError("No active chunks found. Prepare the saved extraction with npm run chunks:prepare.");
    }

    const embed = services.embed ?? embedQuoteChunks;
    let indexedCount = 0;
    while (true) {
      const { rows: batch } = await client.query<ChunkForEmbedding>(
        `SELECT id, text, content_hash
         FROM chunk_records
         WHERE quote_version_id = $1 AND generation = $2 AND index_status = 'pending'
         ORDER BY block_position, row_number LIMIT $3`,
        [...params, batchSize],
      );
      const current = await readScope(client, quoteVersionId);
      if (current?.generation !== scope.generation) {
        throw new QuoteIndexingError("The quote changed processing generation or status during indexing.");
      }
      if (batch.length === 0) return { generation: scope.generation, indexedCount };
      if (indexedCount === 0) await services.index.ensureCollection();
      const embedded = await embed(batch);
      await publishBatch(client, quoteVersionId, scope.generation, batch, embedded, services);
      indexedCount += batch.length;
    }
  } finally {
    await client.query(`SELECT pg_advisory_unlock(${lockKey})`, [quoteVersionId]);
  }
}
