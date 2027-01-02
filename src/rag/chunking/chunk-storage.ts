import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { DocumentBlock, ExtractedQuoteDocument } from "../../documents/parsing/blocks.ts";
import { buildQuoteChunks } from "./chunks.ts";

// The caller holds the quote version lock until this transaction commits.
export async function writeQuoteChunks(client: PoolClient, document: ExtractedQuoteDocument, generation: number) {
  const records = buildQuoteChunks(document).map(({ chunkType, text, sources }) => {
    const [{ blockPosition, location }] = sources;
    return {
      block_position: blockPosition,
      row_number: location.kind === "table_row" ? location.rowNumber : 0,
      chunk_type: chunkType,
      text,
      content_hash: createHash("sha256").update(text).digest("hex"),
      source_locators: sources,
    };
  });

  await client.query(
    `WITH incoming AS (
       SELECT * FROM jsonb_to_recordset($3::jsonb) AS chunk (
         block_position integer, row_number integer, chunk_type text, text text,
         content_hash text, source_locators jsonb
       )
     ), saved AS (
       INSERT INTO chunk_records (
         quote_version_id, generation, block_position, row_number, chunk_type, text, content_hash, source_locators
       )
       SELECT $1::uuid, $2::integer, block_position, row_number, chunk_type, text, content_hash, source_locators
       FROM incoming
       ON CONFLICT (quote_version_id, generation, block_position, row_number) DO UPDATE SET
         chunk_type = EXCLUDED.chunk_type,
         text = EXCLUDED.text,
         content_hash = EXCLUDED.content_hash,
         source_locators = EXCLUDED.source_locators,
         index_status = 'pending'
       WHERE (chunk_records.chunk_type, chunk_records.content_hash, chunk_records.source_locators)
             IS DISTINCT FROM (EXCLUDED.chunk_type, EXCLUDED.content_hash, EXCLUDED.source_locators)
          OR chunk_records.index_status = 'obsolete'
     )
     UPDATE chunk_records AS stored SET index_status = 'obsolete'
     WHERE stored.quote_version_id = $1 AND stored.generation = $2 AND stored.index_status <> 'obsolete'
       AND NOT EXISTS (
         SELECT 1 FROM incoming
         WHERE incoming.block_position = stored.block_position AND incoming.row_number = stored.row_number
       )`,
    [document.quoteVersionId, generation, JSON.stringify(records)],
  );
  return records.length;
}

export async function prepareStoredQuoteChunks(client: PoolClient, quoteVersionId: string) {
  await client.query("BEGIN");
  try {
    const { rows: [version] } = await client.query<{ generation: number }>(
      `SELECT version.processing_generation AS generation
       FROM quote_versions AS version
       WHERE version.id = $1 AND version.status IN ('processing', 'needs_review')
         AND version.extraction_fingerprint IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM processing_jobs AS job
           WHERE job.quote_version_id = version.id AND job.generation = version.processing_generation
             AND job.state = 'completed'
         )
       FOR NO KEY UPDATE`,
      [quoteVersionId],
    );
    if (!version) {
      await client.query("ROLLBACK");
      return null;
    }

    const { generation } = version;
    const { rows } = await client.query<{ block: DocumentBlock }>(
      `SELECT content || jsonb_build_object('kind', block_type, 'source', source_locator) AS block
       FROM document_blocks WHERE quote_version_id = $1 AND generation = $2 ORDER BY position`,
      [quoteVersionId, generation],
    );
    const chunkCount = await writeQuoteChunks(client, { quoteVersionId, blocks: rows.map(({ block }) => block) }, generation);
    await client.query("COMMIT");
    return { generation, chunkCount };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
