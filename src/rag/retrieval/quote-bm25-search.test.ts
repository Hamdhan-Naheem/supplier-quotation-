import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { createPostgresPool } from "../../db/connection.ts";
import { saveQuoteExtraction } from "../../documents/extraction/extraction-storage.ts";
import { createQuoteWithProcessingJob } from "../../quotes/storage.ts";
import { searchQuoteBm25 } from "./quote-bm25-search.ts";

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

test("T26 PostgreSQL access and current-generation verification", { timeout: 60_000 }, async (suite) => {
  const schema = "t26_test_" + randomUUID().replaceAll("-", "");
  const pool = createPostgresPool();
  try {
    const client = await pool.connect();
    try {
      await client.query("CREATE SCHEMA " + schema);
      try {
        await client.query("SET search_path TO " + schema);
        await migrateTestSchema(client);

        async function createScope() {
          const actor = { userId: randomUUID() };
          const organizationId = randomUUID();
          const purchaseRequestId = randomUUID();
          await client.query("INSERT INTO users (id, display_name) VALUES ($1, 'Test buyer')", [actor.userId]);
          await client.query("INSERT INTO organizations (id, name) VALUES ($1, 'Test company')", [organizationId]);
          await client.query("INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, 'buyer')", [
            actor.userId, organizationId,
          ]);
          await client.query(
            "INSERT INTO purchase_requests (id, organization_id, created_by, title) VALUES ($1, $2, $3, 'Laptops')",
            [purchaseRequestId, organizationId, actor.userId],
          );
          return { actor, organizationId, purchaseRequestId };
        }

        const source = { kind: "paragraph", format: "pdf", pageNumber: 1, paragraphNumber: 1 } as const;
        const model = "ThinkPad T14";
        async function saveIndexedChunk(quoteVersionId: string, generation: number, originalText: string) {
          await saveQuoteExtraction(client, {
            quoteVersionId, blocks: [{ kind: "paragraph", source, originalText }],
          }, generation);
          const { rows: [chunk] } = await client.query<{ chunkId: string; contentHash: string }>(
            `UPDATE chunk_records SET index_status = 'indexed' WHERE quote_version_id = $1 AND generation = $2
             RETURNING id AS "chunkId", content_hash AS "contentHash"`,
            [quoteVersionId, generation],
          );
          return chunk;
        }

        async function createVersion(scope: Awaited<ReturnType<typeof createScope>>, supplierName: string) {
          const quote = await createQuoteWithProcessingJob(client, scope.actor, scope.organizationId, scope.purchaseRequestId, {
            supplierName, fileKey: "test/quote.pdf", contentHash: "a".repeat(64),
          });
          assert.ok(quote);
          return quote.quoteVersionId;
        }

        const scope = await createScope();
        const otherScope = await createScope();
        const version = await createVersion(scope, "Selected supplier");
        const unselected = await createVersion(scope, "Unselected supplier");
        const foreignVersion = await createVersion(otherScope, "Other organization supplier");
        const old = await saveIndexedChunk(version, 1, model + " old price");
        await client.query("UPDATE quote_versions SET processing_generation = 2 WHERE id = $1", [version]);
        const current = await saveIndexedChunk(version, 2, model);
        const other = await saveIndexedChunk(unselected, 1, model);
        const foreign = await saveIndexedChunk(foreignVersion, 1, model);
        await client.query("UPDATE quote_versions SET status = 'ready' WHERE id = ANY($1::uuid[])", [
          [version, unselected, foreignVersion],
        ]);
        const input = { ...scope, quoteVersionIds: [version], text: model };

        await suite.test("returns the model’s selected current chunk and drops stale or out-of-scope hits", async () => {
          const results = await searchQuoteBm25(client, scope.actor, input, {
            search: async (text, filters, limit) => {
              assert.equal(text, model);
              assert.equal(limit, 10);
              assert.deepEqual(filters, {
                organizationId: scope.organizationId, purchaseRequestId: scope.purchaseRequestId,
                versions: [{ quoteVersionId: version, generation: 2 }],
              });
              return [
                { ...current, contentHash: old.contentHash, score: 8 },
                { ...old, score: 7 },
                { ...other, score: 6 },
                { ...foreign, score: 5 },
                { ...current, score: 4 },
              ];
            },
          });
          assert.deepEqual(results, [{
            ...current, quoteVersionId: version, generation: 2, text: model,
            sourceLocators: [{ blockPosition: 1, location: source }], score: 4,
          }]);
        });

        await suite.test("denies another organization and versions outside the purchase request before Qdrant", async () => {
          const qdrant = { search: async () => assert.fail("Unexpected Qdrant query") };
          await assert.rejects(searchQuoteBm25(client, otherScope.actor, input, qdrant), /unavailable/);
          await assert.rejects(searchQuoteBm25(client, scope.actor, { ...input, quoteVersionIds: [version, foreignVersion] }, qdrant), /unavailable/);
          await assert.rejects(searchQuoteBm25(client, scope.actor, { ...input, purchaseRequestId: otherScope.purchaseRequestId }, qdrant), /unavailable/);
        });

        await suite.test("allows a processing version only for the local diagnostic and only with indexed chunks", async () => {
          const processing = await createVersion(scope, "Diagnostic supplier");
          const indexed = await saveIndexedChunk(processing, 1, model);
          const selection = { ...input, quoteVersionIds: [processing] };
          const qdrant = { search: async () => [{ ...indexed, score: 1 }] };
          await assert.rejects(searchQuoteBm25(client, scope.actor, selection, qdrant), /unavailable/);
          const hits = await searchQuoteBm25(client, scope.actor, selection, qdrant, { allowProcessing: true });
          assert.equal(hits[0]?.chunkId, indexed.chunkId);
          await client.query("UPDATE chunk_records SET index_status = 'pending' WHERE id = $1", [indexed.chunkId]);
          assert.deepEqual(await searchQuoteBm25(client, scope.actor, selection, qdrant, { allowProcessing: true }), []);
        });

        await suite.test("rechecks membership after Qdrant retrieves candidates", async () => {
          const hits = await searchQuoteBm25(client, scope.actor, input, {
            search: async () => {
              await client.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
                scope.organizationId, scope.actor.userId,
              ]);
              return [{ ...current, score: 1 }];
            },
          });
          assert.deepEqual(hits, []);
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
