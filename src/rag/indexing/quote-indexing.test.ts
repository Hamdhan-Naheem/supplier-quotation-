import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { createPostgresPool } from "../../db/connection.ts";
import type { ExtractedQuoteDocument } from "../../documents/parsing/blocks.ts";
import { claimNextQuoteJob, finishQuoteJob } from "../../quotes/processing-jobs.ts";
import { createQuoteWithProcessingJob } from "../../quotes/storage.ts";
import { denseEmbeddingConfig, type embedQuoteChunks } from "../embeddings/openai-embeddings.ts";
import type { DensePoint } from "./qdrant-index.ts";
import { indexQuoteDenseChunks } from "./quote-indexing.ts";

const lastMigration = "20270102000000_store_quote_chunks";

async function migrateTestSchema(client: PoolClient) {
  const directory = new URL("../../../prisma/migrations/", import.meta.url);
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name <= lastMigration)
    .map((entry) => entry.name)
    .sort();
  assert.ok(names.includes(lastMigration));
  for (const name of names) {
    try {
      await client.query(await readFile(new URL(name + "/migration.sql", directory), "utf8"));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
}

function mockServices() {
  const batches: DensePoint[][] = [];
  const embeddedIds: string[][] = [];
  const points = new Map<string, DensePoint>();
  const index = {
    ensureCollection: async () => {},
    upsert: async (batch: readonly DensePoint[]) => {
      batches.push([...batch]);
      for (const point of batch) points.set(point.id, point);
    },
  };
  const embed: typeof embedQuoteChunks = async (chunks) => {
    embeddedIds.push(chunks.map(({ id }) => id));
    return {
      config: denseEmbeddingConfig,
      embeddings: chunks.map(({ id }) => ({
        chunkId: id, vector: new Array<number>(denseEmbeddingConfig.dimensions).fill(0.25),
      })),
    };
  };
  return { index, embed, batches, embeddedIds, points };
}

test("T25 PostgreSQL dense quote indexing", { timeout: 60_000 }, async (suite) => {
  const schema = "t25_test_" + randomUUID().replaceAll("-", "");
  const pool = createPostgresPool();
  try {
    const client = await pool.connect();
    try {
      await client.query("CREATE SCHEMA " + schema);
      try {
        await client.query("SET search_path TO " + schema);
        await migrateTestSchema(client);
        const actor = { userId: randomUUID() };
        const organizationId = randomUUID();
        const requestId = randomUUID();
        await client.query("INSERT INTO users (id, display_name) VALUES ($1, 'Test buyer')", [actor.userId]);
        await client.query("INSERT INTO organizations (id, name) VALUES ($1, 'Test buyer company')", [organizationId]);
        await client.query("INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, 'buyer')", [
          actor.userId, organizationId,
        ]);
        await client.query(
          "INSERT INTO purchase_requests (id, organization_id, created_by, title) VALUES ($1, $2, $3, 'Laptops')",
          [requestId, organizationId, actor.userId],
        );

        async function enqueue() {
          const quote = await createQuoteWithProcessingJob(client, actor, organizationId, requestId, {
            supplierName: "Test supplier", fileKey: "test/quote.pdf", contentHash: "a".repeat(64),
          });
          assert.ok(quote);
          return quote;
        }

        async function finish(quote: Awaited<ReturnType<typeof enqueue>>, texts: string[]) {
          const job = await claimNextQuoteJob(client);
          assert.ok(job);
          assert.equal(job.jobId, quote.jobId);
          const document: ExtractedQuoteDocument = {
            quoteVersionId: quote.quoteVersionId,
            blocks: texts.map((originalText, position) => ({
              kind: "paragraph",
              source: { kind: "paragraph", format: "pdf", pageNumber: 1, paragraphNumber: position + 1 },
              originalText,
            })),
          };
          assert.equal(await finishQuoteJob(client, job, { document, issues: [] }), "completed");
        }

        const readChunks = async (versionId: string) => (await client.query(
          "SELECT id, index_status FROM chunk_records WHERE quote_version_id = $1 ORDER BY block_position", [versionId],
        )).rows;

        await suite.test("indexes the exact quote version with source and organization metadata", async () => {
          const quote = await enqueue();
          await finish(quote, ["Warranty: 36 months"]);
          const other = await enqueue();
          await finish(other, ["Prices exclude tax."]);
          const [{ id }] = await readChunks(quote.quoteVersionId);
          const services = mockServices();
          assert.deepEqual(await indexQuoteDenseChunks(client, quote.quoteVersionId, services), { generation: 1, indexedCount: 1 });
          const [point] = services.batches[0];
          assert.equal(point.id, id);
          assert.equal(point.vector.dense.length, denseEmbeddingConfig.dimensions);
          assert.deepEqual(point.payload, {
            generation: 1, organization_id: organizationId, purchase_request_id: requestId, quote_id: quote.quoteId,
            quote_version_id: quote.quoteVersionId, text: "Warranty: 36 months", chunk_type: "paragraph",
            block_position: 1, row_number: 0, content_hash: point.payload.content_hash,
            source_locators: [{ blockPosition: 1, location: { kind: "paragraph", format: "pdf", pageNumber: 1, paragraphNumber: 1 } }],
            embedding_model: denseEmbeddingConfig.model, embedding_dimensions: denseEmbeddingConfig.dimensions,
            embedding_version: denseEmbeddingConfig.version,
          });
          assert.match(String(point.payload.content_hash), /^[a-f0-9]{64}$/);
          assert.deepEqual(await readChunks(quote.quoteVersionId), [{ id, index_status: "indexed" }]);
          assert.equal((await readChunks(other.quoteVersionId))[0].index_status, "pending");
          const { rows: [version] } = await client.query("SELECT status FROM quote_versions WHERE id = $1", [quote.quoteVersionId]);
          assert.equal(version.status, "processing");
          assert.deepEqual(await indexQuoteDenseChunks(client, quote.quoteVersionId, services), { generation: 1, indexedCount: 0 });
          assert.deepEqual(services.embeddedIds, [[id]]);
          assert.equal(services.batches.length, 1);
        });

        await suite.test("resumes after a lost acknowledgement using the original point ID", async () => {
          const quote = await enqueue();
          await finish(quote, Array.from({ length: 17 }, (_, index) => "Line " + (index + 1)));
          const services = mockServices();
          const failingIndex = { ...services.index, upsert: async (points: readonly DensePoint[]) => {
            await services.index.upsert(points);
            if (services.batches.length === 2) throw new Error("Lost acknowledgement");
          } };

          await assert.rejects(indexQuoteDenseChunks(client, quote.quoteVersionId, { ...services, index: failingIndex }), /Lost acknowledgement/);
          const chunks = await readChunks(quote.quoteVersionId);
          assert.deepEqual(chunks.map(({ index_status }) => index_status), [...new Array(16).fill("indexed"), "pending"]);
          assert.deepEqual(await indexQuoteDenseChunks(client, quote.quoteVersionId, services), { generation: 1, indexedCount: 1 });
          assert.equal(services.batches[1][0].id, chunks[16].id);
          assert.equal(services.batches[2][0].id, chunks[16].id);
          assert.equal(services.embeddedIds[2].length, 1);
          assert.equal(services.points.size, 17);
        });

        await suite.test("rejects publication after the processing generation changes", async () => {
          const quote = await enqueue();
          await finish(quote, ["Lead time: 14 days"]);
          const services = mockServices();
          await assert.rejects(indexQuoteDenseChunks(client, quote.quoteVersionId, {
            ...services,
            embed: async (chunks) => {
              await client.query("UPDATE quote_versions SET processing_generation = 2 WHERE id = $1", [quote.quoteVersionId]);
              return services.embed(chunks);
            },
          }), /changed processing generation/);
          assert.equal(services.batches.length, 0);
          assert.equal((await readChunks(quote.quoteVersionId))[0].index_status, "pending");
        });

        await suite.test("rejects indexing before extraction and prevents a second publisher", async () => {
          const quote = await enqueue();
          const services = mockServices();
          await assert.rejects(indexQuoteDenseChunks(client, quote.quoteVersionId, services), /completed current extraction/);
          assert.equal(services.embeddedIds.length, 0);
          await finish(quote, ["Delivery is included."]);

          const second = await pool.connect();
          try {
            await second.query("SET search_path TO " + schema);
            await indexQuoteDenseChunks(client, quote.quoteVersionId, {
              ...services,
              embed: async (chunks) => {
                await assert.rejects(indexQuoteDenseChunks(second, quote.quoteVersionId, services), /already being indexed/);
                return services.embed(chunks);
              },
            });
            assert.equal(services.embeddedIds.length, 1);
          } finally {
            second.release(true);
          }
        });
      } finally {
        await client.query("RESET search_path");
        await client.query("DROP SCHEMA " + schema + " CASCADE");
      }
    } finally {
      client.release(true);
    }
  } finally {
    await pool.end();
  }
});
