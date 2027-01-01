import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import express from "express";
import pg, { type Pool } from "pg";
import { createPostgresPool } from "../db/connection.ts";
import { createQuoteUploadsRouter } from "./router.ts";
import type { AcceptedQuoteUpload } from "./upload.ts";

const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
const revisedPdf = Buffer.from("%PDF-1.7\n% Revised supplier quote\n%%EOF\n");
const quoteMigration = "20261231000000_create_quotes_and_processing_jobs";

function formWithQuote(
  filename = "supplier-a.pdf",
  bytes = pdf,
  supplierName = "Supplier A",
  supersedesQuoteVersionId?: string,
): FormData {
  const form = new FormData();
  form.set("supplierName", supplierName);
  form.set("file", new Blob([Uint8Array.from(bytes)]), filename);
  if (supersedesQuoteVersionId !== undefined) {
    form.set("supersedesQuoteVersionId", supersedesQuoteVersionId);
  }
  return form;
}

async function applyMigrations(pool: Pool) {
  const directory = new URL("../../prisma/migrations/", import.meta.url);
  const entries = await readdir(directory, { withFileTypes: true });
  const names = entries.filter((entry) => entry.isDirectory() && entry.name <= quoteMigration)
    .map((entry) => entry.name).sort();
  assert.ok(names.includes(quoteMigration));

  const client = await pool.connect();
  try {
    for (const name of names) {
      await client.query(await readFile(new URL(name + "/migration.sql", directory), "utf8"));
    }
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

test("T11 quotation upload endpoint", { timeout: 60_000 }, async (suite) => {
  const cleanup: Array<() => Promise<unknown>> = [];
  suite.after(async () => {
    const errors: unknown[] = [];
    for (const dispose of cleanup.reverse()) {
      try {
        await dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "Quotation upload test cleanup failed.");
    }
  });

  const root = await mkdtemp(join(tmpdir(), "quote-upload-t11-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "originals");
  const database = createPostgresPool();
  cleanup.push(() => database.end());
  const schema = "t11_test_" + randomUUID().replaceAll("-", "");
  await database.query("CREATE SCHEMA " + schema);
  cleanup.push(() => database.query("DROP SCHEMA " + schema + " CASCADE"));

  const databaseUrl = new URL(process.env.DATABASE_URL?.trim() ?? "");
  databaseUrl.searchParams.set("options", "-c search_path=" + schema);
  const pool = new pg.Pool({ connectionString: databaseUrl.toString(), connectionTimeoutMillis: 5_000 });
  cleanup.push(() => pool.end());
  await applyMigrations(pool);

  const actor = { userId: randomUUID() };
  const organizationId = randomUUID();
  const otherOrganizationId = randomUUID();
  const requestId = randomUUID();
  const otherRequestId = randomUUID();
  await pool.query("INSERT INTO users (id, display_name) VALUES ($1, 'Test buyer')", [actor.userId]);
  await pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Buyer org'), ($2, 'Other org')", [
    organizationId, otherOrganizationId,
  ]);
  await pool.query("INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, 'buyer')", [
    actor.userId, organizationId,
  ]);
  await pool.query(
    "INSERT INTO purchase_requests (id, organization_id, created_by, title) VALUES ($1, $2, $3, 'Laptops'), ($4, $5, $3, 'Monitors')",
    [requestId, organizationId, actor.userId, otherRequestId, otherOrganizationId],
  );

  const app = express();
  app.use("/purchase-requests/:purchaseRequestId/quotes", createQuoteUploadsRouter(actor, () => pool, {
    directory,
    maxBytes: 1024,
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = "http://127.0.0.1:" + address.port;

  async function submit(
    key: string | undefined,
    body = formWithQuote(),
    target = { organizationId, requestId },
  ) {
    const headers = new Headers({ "X-Organization-Id": target.organizationId });
    if (key !== undefined) {
      headers.set("Idempotency-Key", key);
    }
    const response = await fetch(
      baseUrl + "/purchase-requests/" + target.requestId + "/quotes",
      { method: "POST", body, headers, signal: AbortSignal.timeout(10_000) },
    );
    return {
      status: response.status,
      replayed: response.headers.get("Idempotency-Replayed"),
      body: await response.json() as Partial<AcceptedQuoteUpload> & { code?: string },
    };
  }

  async function counts() {
    const { rows: [row] } = await pool.query(
      "SELECT (SELECT count(*)::int FROM quotes) AS quotes, " +
      "(SELECT count(*)::int FROM quote_versions) AS versions, " +
      "(SELECT count(*)::int FROM processing_jobs) AS jobs, " +
      "(SELECT count(*)::int FROM idempotency_records) AS keys",
    );
    return row;
  }

  await suite.test("returns 202 and saves the original bytes and queued job", async () => {
    const response = await submit("supplier-a");
    assert.equal(response.status, 202);
    assert.equal(response.replayed, null);
    assert.equal(response.body.status, "Processing");
    assert.ok(response.body.quoteId && response.body.quoteVersionId && response.body.jobId);

    const { rows: [row] } = await pool.query<{ file_key: string; state: string; supplier_name: string }>(
      "SELECT version.file_key, job.state, quote.supplier_name FROM quote_versions AS version " +
      "JOIN quotes AS quote ON quote.id = version.quote_id " +
      "JOIN processing_jobs AS job ON job.quote_version_id = version.id " +
      "WHERE version.id = $1 AND quote.id = $2 AND job.id = $3 AND quote.purchase_request_id = $4",
      [response.body.quoteVersionId, response.body.quoteId, response.body.jobId, requestId],
    );
    assert.equal(row.state, "queued");
    assert.equal(row.supplier_name, "Supplier A");
    assert.deepEqual(await readFile(join(directory, row.file_key)), pdf);

    const replay = await submit("supplier-a");
    assert.equal(replay.status, 202);
    assert.equal(replay.replayed, "true");
    assert.deepEqual(replay.body, response.body);
    assert.deepEqual(await counts(), { quotes: 1, versions: 1, jobs: 1, keys: 1 });
    assert.deepEqual(await readdir(directory), [row.file_key]);
  });

  await suite.test("returns 409 when the same key is reused with different file bytes", async () => {
    const conflict = await submit("supplier-a", formWithQuote("supplier-a.pdf", revisedPdf));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await counts(), { quotes: 1, versions: 1, jobs: 1, keys: 1 });
  });

  await suite.test("concurrent retries create one new quote and one original file", async () => {
    const responses = await Promise.all([submit("concurrent"), submit("concurrent")]);
    assert.ok(responses.every((response) => response.status === 202));
    assert.equal(responses.filter((response) => response.replayed === "true").length, 1);
    assert.deepEqual(responses[0].body, responses[1].body);
    assert.deepEqual(await counts(), { quotes: 2, versions: 2, jobs: 2, keys: 2 });
    assert.equal((await readdir(directory)).length, 2);
  });

  await suite.test("rejects inaccessible requests, malformed fields, and oversized files", async () => {
    const denied = await submit("no-access", formWithQuote(), {
      organizationId: otherOrganizationId,
      requestId: otherRequestId,
    });
    assert.equal(denied.status, 404);
    assert.equal(denied.body.code, "PURCHASE_REQUEST_NOT_FOUND");

    const badName = await submit(undefined, formWithQuote("supplier.pdf", pdf, " "));
    assert.equal(badName.status, 400);
    assert.equal(badName.body.code, "INVALID_INPUT");

    const badType = await submit(undefined, formWithQuote("supplier.txt"));
    assert.equal(badType.status, 415);
    assert.equal(badType.body.code, "UNSUPPORTED_FILE_TYPE");

    for (const size of [1025, 32 * 1024]) {
      const oversized = await submit(undefined, formWithQuote("supplier.pdf", Buffer.alloc(size)));
      assert.equal(oversized.status, 413);
      assert.equal(oversized.body.code, "FILE_TOO_LARGE");
    }
    assert.deepEqual(await counts(), { quotes: 2, versions: 2, jobs: 2, keys: 2 });
    assert.equal((await readdir(directory)).length, 2);
  });

  await suite.test("removes the saved original and allows retry if job creation fails", async () => {
    const before = await counts();
    const filesBefore = (await readdir(directory)).sort();
    await pool.query(
      "ALTER TABLE processing_jobs ADD CONSTRAINT t11_fail_job_insert CHECK (attempt_count > 0) NOT VALID",
    );
    try {
      const failed = await submit("forced-failure");
      assert.equal(failed.status, 503);
      assert.equal(failed.body.code, "STORAGE_UNAVAILABLE");
      assert.deepEqual(await counts(), before);
      assert.deepEqual((await readdir(directory)).sort(), filesBefore);
    } finally {
      await pool.query("ALTER TABLE processing_jobs DROP CONSTRAINT t11_fail_job_insert");
    }

    const retried = await submit("forced-failure");
    assert.equal(retried.status, 202);
    assert.equal(retried.replayed, null);
  });

  await suite.test("appends a revision, preserves the first file, and replays the revision", async () => {
    const first = await submit("revision-first");
    assert.equal(first.status, 202);
    const firstVersionId = first.body.quoteVersionId;
    assert.ok(first.body.quoteId && firstVersionId);

    const revisionForm = () => formWithQuote("supplier-a-v2.pdf", revisedPdf, "Supplier A", firstVersionId);
    const revision = await submit("revision-second", revisionForm());
    assert.equal(revision.status, 202);
    assert.equal(revision.body.quoteId, first.body.quoteId);
    assert.ok(revision.body.quoteVersionId && revision.body.jobId);
    assert.notEqual(revision.body.quoteVersionId, firstVersionId);
    assert.notEqual(revision.body.jobId, first.body.jobId);

    const { rows } = await pool.query<{
      id: string;
      version_number: number;
      supersedes_version_id: string | null;
      file_key: string;
      job_id: string;
      job_state: string;
    }>(
      "SELECT version.id, version.version_number, version.supersedes_version_id, version.file_key, " +
      "job.id AS job_id, job.state AS job_state FROM quote_versions AS version " +
      "JOIN processing_jobs AS job ON job.quote_version_id = version.id " +
      "WHERE version.quote_id = $1 ORDER BY version.version_number",
      [first.body.quoteId],
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => [
      row.id, row.version_number, row.supersedes_version_id, row.job_id, row.job_state,
    ]), [
      [firstVersionId, 1, null, first.body.jobId, "queued"],
      [revision.body.quoteVersionId, 2, firstVersionId, revision.body.jobId, "queued"],
    ]);
    assert.deepEqual(await readFile(join(directory, rows[0].file_key)), pdf);
    assert.deepEqual(await readFile(join(directory, rows[1].file_key)), revisedPdf);

    const replay = await submit("revision-second", revisionForm());
    assert.equal(replay.status, 202);
    assert.equal(replay.replayed, "true");
    assert.deepEqual(replay.body, revision.body);

    const beforeRejections = await counts();
    const changedTarget = await submit("revision-second", formWithQuote(
      "supplier-a-v2.pdf", revisedPdf, "Supplier A", revision.body.quoteVersionId,
    ));
    assert.equal(changedTarget.status, 409);
    assert.equal(changedTarget.body.code, "IDEMPOTENCY_CONFLICT");

    const stale = await submit("revision-stale", revisionForm());
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "QUOTE_VERSION_SUPERSEDED");
    assert.deepEqual(await counts(), beforeRejections);
  });

  await suite.test("rejects a revision outside the purchase request or under a different supplier", async () => {
    const first = await submit("revision-access-base");
    assert.equal(first.status, 202);
    const initialVersion = first.body.quoteVersionId;
    assert.ok(initialVersion);
    const differentRequest = randomUUID();
    await pool.query(
      "INSERT INTO purchase_requests (id, organization_id, created_by, title) VALUES ($1, $2, $3, 'Another request')",
      [differentRequest, organizationId, actor.userId],
    );

    const before = await counts();
    const otherRequest = await submit(
      "revision-wrong-request",
      formWithQuote("supplier-a-v2.pdf", revisedPdf, "Supplier A", initialVersion),
      { organizationId, requestId: differentRequest },
    );
    assert.equal(otherRequest.status, 404);
    assert.equal(otherRequest.body.code, "QUOTE_VERSION_NOT_FOUND");

    const wrongSupplier = await submit(
      "revision-wrong-supplier",
      formWithQuote("supplier-a-v2.pdf", revisedPdf, "Supplier B", initialVersion),
    );
    assert.equal(wrongSupplier.status, 409);
    assert.equal(wrongSupplier.body.code, "QUOTE_SUPPLIER_MISMATCH");

    const invalidVersion = await submit(
      "revision-invalid-id",
      formWithQuote("supplier-a-v2.pdf", revisedPdf, "Supplier A", "invalid-uuid"),
    );
    assert.equal(invalidVersion.status, 400);
    assert.equal(invalidVersion.body.code, "INVALID_INPUT");
    assert.deepEqual(await counts(), before);
  });

  await suite.test("allows only one competing revision of the same version", async () => {
    const first = await submit("revision-race-base");
    assert.equal(first.status, 202);
    const firstVersion = first.body.quoteVersionId;
    assert.ok(firstVersion && first.body.quoteId);
    const before = await counts();
    const filesBefore = (await readdir(directory)).length;
    const revisionForm = () => formWithQuote("supplier-a-v2.pdf", revisedPdf, "Supplier A", firstVersion);

    const responses = await Promise.all([
      submit("revision-race-left", revisionForm()),
      submit("revision-race-right", revisionForm()),
    ]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [202, 409]);
    assert.equal(responses.find((response) => response.status === 409)?.body.code, "QUOTE_VERSION_SUPERSEDED");
    assert.equal(responses.find((response) => response.status === 202)?.body.quoteId, first.body.quoteId);
    assert.deepEqual(await counts(), {
      quotes: before.quotes,
      versions: before.versions + 1,
      jobs: before.jobs + 1,
      keys: before.keys + 1,
    });
    assert.equal((await readdir(directory)).length, filesBefore + 1);
  });

  await suite.test("keeps the previous version and allows retry after a revision job insert fails", async () => {
    const first = await submit("revision-rollback-base");
    assert.equal(first.status, 202);
    const firstVersion = first.body.quoteVersionId;
    assert.ok(firstVersion);
    const before = await counts();
    const filesBefore = (await readdir(directory)).sort();
    const revisionForm = () => formWithQuote("supplier-a-v2.pdf", revisedPdf, "Supplier A", firstVersion);
    await pool.query(
      "ALTER TABLE processing_jobs ADD CONSTRAINT t12_fail_job_insert CHECK (attempt_count > 0) NOT VALID",
    );
    try {
      const failed = await submit("revision-rollback", revisionForm());
      assert.equal(failed.status, 503);
      assert.equal(failed.body.code, "STORAGE_UNAVAILABLE");
      assert.deepEqual(await counts(), before);
      assert.deepEqual((await readdir(directory)).sort(), filesBefore);
    } finally {
      await pool.query("ALTER TABLE processing_jobs DROP CONSTRAINT t12_fail_job_insert");
    }

    const retried = await submit("revision-rollback", revisionForm());
    assert.equal(retried.status, 202);
    assert.equal(retried.body.quoteId, first.body.quoteId);
    assert.equal(retried.replayed, null);
  });
});
