import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { createPostgresPool } from "../db/connection.ts";
import { createQuoteWithProcessingJob } from "./storage.ts";

const targetMigration = "20261231000000_create_quotes_and_processing_jobs";
const input = {
  supplierName: "Test supplier",
  supplierReference: "SUP-001",
  fileKey: "private/test/quote.pdf",
  contentHash: "a".repeat(64),
};

async function applyMigrations(client: PoolClient) {
  const directory = new URL("../../prisma/migrations/", import.meta.url);
  const entries = await readdir(directory, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isDirectory() && entry.name <= targetMigration)
    .map((entry) => entry.name)
    .sort();
  assert.ok(names.includes(targetMigration));

  for (const name of names) {
    const sql = await readFile(new URL(name + "/migration.sql", directory), "utf8");
    try {
      await client.query(sql);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
}

test("T09 supplier quote storage", { timeout: 60_000 }, async (suite) => {
  const pool = createPostgresPool();
  const schema = "t09_test_" + randomUUID().replaceAll("-", "");
  try {
    const client = await pool.connect();
    try {
      await client.query("CREATE SCHEMA " + schema);
      try {
        await client.query("SET search_path TO " + schema);
        await applyMigrations(client);

        const actor = { userId: randomUUID() };
        const organizationId = randomUUID();
        const otherOrganizationId = randomUUID();
        const purchaseRequestId = randomUUID();
        const otherPurchaseRequestId = randomUUID();
        await client.query("INSERT INTO users (id, display_name) VALUES ($1, 'Test buyer')", [actor.userId]);
        await client.query("INSERT INTO organizations (id, name) VALUES ($1, 'First'), ($2, 'Second')", [
          organizationId, otherOrganizationId,
        ]);
        await client.query("INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, 'buyer')", [
          actor.userId, organizationId,
        ]);
        await client.query(
          "INSERT INTO purchase_requests (id, organization_id, created_by, title) VALUES ($1, $2, $3, 'Laptops'), ($4, $5, $3, 'Monitors')",
          [purchaseRequestId, organizationId, actor.userId, otherPurchaseRequestId, otherOrganizationId],
        );

        const quote = await createQuoteWithProcessingJob(client, actor, organizationId, purchaseRequestId, input);
        assert.ok(quote);

        await suite.test("creates an initial processing version and its queued job", async () => {
          const { rows } = await client.query(
            "SELECT quote.supplier_name, quote.supplier_reference, version.file_key, version.version_number, " +
            "version.status, job.state, job.generation " +
            "FROM quotes AS quote JOIN quote_versions AS version ON version.quote_id = quote.id " +
            "JOIN processing_jobs AS job ON job.quote_version_id = version.id " +
            "WHERE quote.id = $1 AND version.id = $2 AND job.id = $3 AND quote.purchase_request_id = $4",
            [quote.quoteId, quote.quoteVersionId, quote.jobId, purchaseRequestId],
          );
          assert.deepEqual(rows, [{
            supplier_name: input.supplierName,
            supplier_reference: input.supplierReference,
            file_key: input.fileKey,
            version_number: 1,
            status: "processing",
            state: "queued",
            generation: 1,
          }]);
        });

        await suite.test("denies writes outside the buyer's purchase request scope", async () => {
          assert.equal(
            await createQuoteWithProcessingJob(client, actor, organizationId, otherPurchaseRequestId, input),
            null,
          );
          assert.equal(
            await createQuoteWithProcessingJob(client, actor, otherOrganizationId, otherPurchaseRequestId, input),
            null,
          );
          const { rows: [row] } = await client.query(
            "SELECT count(*)::int AS count FROM quotes WHERE purchase_request_id = $1",
            [otherPurchaseRequestId],
          );
          assert.equal(row.count, 0);
        });

        await suite.test("rejects duplicate version numbers within a quote and allows them across quotes", async () => {
          const otherQuote = await createQuoteWithProcessingJob(client, actor, organizationId, purchaseRequestId, input);
          assert.ok(otherQuote);
          const insertVersion = "INSERT INTO quote_versions (quote_id, version_number, supersedes_version_id, file_key, content_hash) " +
            "VALUES ($1, $2, $3, $4, $5)";
          await client.query(insertVersion, [quote.quoteId, 2, quote.quoteVersionId, input.fileKey, input.contentHash]);

          await assert.rejects(
            client.query(insertVersion, [quote.quoteId, 1, null, input.fileKey, input.contentHash]),
            { code: "23505", constraint: "quote_versions_quote_id_version_number_key" },
          );
          await assert.rejects(
            client.query(insertVersion, [otherQuote.quoteId, 2, quote.quoteVersionId, input.fileKey, input.contentHash]),
            { code: "23503", constraint: "quote_versions_supersedes_version_id_quote_id_fkey" },
          );
        });

        await suite.test("keeps at most one active job per version and generation", async () => {
          const insertJob = "INSERT INTO processing_jobs (quote_version_id, generation) VALUES ($1, $2)";
          await assert.rejects(
            client.query(insertJob, [quote.quoteVersionId, 1]),
            { code: "23505", constraint: "processing_jobs_one_active_per_generation_idx" },
          );
          await client.query("UPDATE processing_jobs SET state = 'completed' WHERE id = $1", [quote.jobId]);
          const replacement = await client.query(insertJob, [quote.quoteVersionId, 1]);
          assert.equal(replacement.rowCount, 1);
        });

        await suite.test("rolls back the quote and version if the job insert fails", async () => {
          const countRecords = async () => {
            const { rows: [row] } = await client.query(
              "SELECT (SELECT count(*)::int FROM quotes) AS quotes, " +
              "(SELECT count(*)::int FROM quote_versions) AS versions, " +
              "(SELECT count(*)::int FROM processing_jobs) AS jobs",
            );
            return row;
          };
          const before = await countRecords();
          await client.query(
            "ALTER TABLE processing_jobs ADD CONSTRAINT t09_fail_job_insert CHECK (attempt_count > 0) NOT VALID",
          );
          try {
            await assert.rejects(
              createQuoteWithProcessingJob(client, actor, organizationId, purchaseRequestId, input),
              { code: "23514", constraint: "t09_fail_job_insert" },
            );
            assert.deepEqual(await countRecords(), before);
          } finally {
            await client.query("ALTER TABLE processing_jobs DROP CONSTRAINT t09_fail_job_insert");
          }
          assert.ok(await createQuoteWithProcessingJob(client, actor, organizationId, purchaseRequestId, input));
        });
      } finally {
        await client.query("DROP SCHEMA " + schema + " CASCADE");
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
});
