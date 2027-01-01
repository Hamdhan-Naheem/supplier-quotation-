import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import express from "express";
import pg from "pg";
import { createPostgresPool } from "../db/connection.ts";
import { createQuoteWithProcessingJob } from "./storage.ts";
import { createQuoteVersionsRouter } from "./version-router.ts";
import type { QuoteVersionStatus } from "./version-status.ts";

const quoteMigration = "20261231000000_create_quotes_and_processing_jobs";
const nextAttemptAt = "2027-01-04T09:00:00.000Z";

test("T13 quote version status endpoint", { timeout: 60_000 }, async (suite) => {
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
      throw new AggregateError(errors, "Quote status test cleanup failed.");
    }
  });

  const database = createPostgresPool();
  cleanup.push(() => database.end());
  const schema = "t13_test_" + randomUUID().replaceAll("-", "");
  await database.query("CREATE SCHEMA " + schema);
  cleanup.push(() => database.query("DROP SCHEMA " + schema + " CASCADE"));

  const url = new URL(process.env.DATABASE_URL?.trim() ?? "");
  url.searchParams.set("options", "-c search_path=" + schema);
  const pool = new pg.Pool({ connectionString: url.toString(), connectionTimeoutMillis: 5_000 });
  cleanup.push(() => pool.end());

  const migrations = new URL("../../prisma/migrations/", import.meta.url);
  const entries = await readdir(migrations, { withFileTypes: true });
  const names = entries.filter((entry) => entry.isDirectory() && entry.name <= quoteMigration)
    .map((entry) => entry.name).sort();
  assert.ok(names.includes(quoteMigration));
  for (const name of names) {
    await pool.query(await readFile(new URL(name + "/migration.sql", migrations), "utf8"));
  }

  const buyer = { userId: randomUUID() };
  const otherBuyer = { userId: randomUUID() };
  const organizationId = randomUUID();
  const otherOrganizationId = randomUUID();
  const purchaseRequestId = randomUUID();
  await pool.query("INSERT INTO users (id, display_name) VALUES ($1, 'Buyer'), ($2, 'Other buyer')", [
    buyer.userId, otherBuyer.userId,
  ]);
  await pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Lanka Retail'), ($2, 'Ocean Tech')", [
    organizationId, otherOrganizationId,
  ]);
  await pool.query(
    "INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $3, 'buyer'), ($1, $4, 'buyer'), ($2, $4, 'buyer')",
    [buyer.userId, otherBuyer.userId, organizationId, otherOrganizationId],
  );
  await pool.query("INSERT INTO purchase_requests (id, organization_id, created_by, title) VALUES ($1, $2, $3, 'Laptops')", [
    purchaseRequestId, organizationId, buyer.userId,
  ]);
  const quote = await createQuoteWithProcessingJob(pool, buyer, organizationId, purchaseRequestId, {
    supplierName: "Supplier A",
    contentHash: "a".repeat(64),
    fileKey: "fixture/private/supplier-a.pdf",
  });
  assert.ok(quote);
  const { quoteVersionId, quoteId, jobId } = quote;
  await pool.query("UPDATE processing_jobs SET next_attempt_at = $1 WHERE id = $2", [nextAttemptAt, jobId]);

  const app = express();
  app.use("/quote-versions", createQuoteVersionsRouter(buyer, () => pool));
  app.use("/other-buyer/quote-versions", createQuoteVersionsRouter(otherBuyer, () => pool));
  app.use("/anonymous/quote-versions", createQuoteVersionsRouter(null, () => pool));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = "http://127.0.0.1:" + address.port;

  async function get(versionId = quoteVersionId, organization = organizationId, prefix = "") {
    const response = await fetch(baseUrl + prefix + "/quote-versions/" + versionId, {
      headers: { "X-Organization-Id": organization },
      signal: AbortSignal.timeout(10_000),
    });
    return {
      status: response.status,
      cacheControl: response.headers.get("Cache-Control"),
      requestId: response.headers.get("X-Request-Id"),
      body: await response.json() as Partial<QuoteVersionStatus> & { code?: string; field?: string; requestId?: string },
    };
  }

  await suite.test("returns the queued status of the exact uploaded version", async () => {
    const response = await get();
    assert.equal(response.status, 200);
    assert.equal(response.cacheControl, "no-store");
    assert.deepEqual(response.body, {
      quoteVersionId,
      quoteId,
      versionNumber: 1,
      status: "Processing",
      progress: { state: "queued", attemptCount: 0, nextAttemptAt },
      reviewIssues: [],
    });
  });

  await suite.test("reports the active job from the version's current generation", async () => {
    await pool.query("UPDATE quote_versions SET processing_generation = 2 WHERE id = $1", [quoteVersionId]);
    await pool.query(
      "INSERT INTO processing_jobs (quote_version_id, generation, state, attempt_count, next_attempt_at, lease_owner, last_error) " +
      "VALUES ($1, 2, 'completed', 5, $3, NULL, NULL), " +
      "($1, 2, 'running', 2, $2, 'internal-worker', '{\"detail\":\"internal error\"}'::jsonb)",
      [quoteVersionId, "2027-01-03T09:00:00.000Z", nextAttemptAt],
    );

    const response = await get();
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.progress, { state: "running", attemptCount: 2, nextAttemptAt: null });
  });

  await suite.test("reports review issues using the buyer-facing fields", async () => {
    const issueDetails = [
      { code: "AMBIGUOUS_PRICE", message: "The quote lists two totals for the same model.", stack: "private" },
      { code: "INCOMPLETE" },
      null,
    ];
    await pool.query("UPDATE quote_versions SET status = 'needs_review', issue_details = $2::jsonb WHERE id = $1", [
      quoteVersionId, JSON.stringify(issueDetails),
    ]);
    const response = await get();
    assert.equal(response.status, 200);
    assert.equal(response.body.status, "Needs review");
    assert.deepEqual(response.body.reviewIssues, [
      { code: "AMBIGUOUS_PRICE", message: "The quote lists two totals for the same model." },
    ]);
  });

  await suite.test("reports ready and failed status, with no progress when no current job exists", async () => {
    for (const [stored, label] of [["ready", "Ready"], ["failed", "Failed"]] as const) {
      await pool.query(
        "UPDATE quote_versions SET status = $2, processing_generation = 3, issue_details = NULL WHERE id = $1",
        [quoteVersionId, stored],
      );
      const response = await get();
      assert.equal(response.status, 200);
      assert.equal(response.body.status, label);
      assert.equal(response.body.progress, null);
      assert.deepEqual(response.body.reviewIssues, []);
    }
  });

  await suite.test("hides unknown versions, organization mismatches, and revoked scope", async () => {
    const hidden = [
      await get(randomUUID()),
      await get(quoteVersionId, otherOrganizationId),
      await get(quoteVersionId, organizationId, "/other-buyer"),
    ];
    await pool.query("DELETE FROM memberships WHERE user_id = $1 AND organization_id = $2", [
      buyer.userId, organizationId,
    ]);
    hidden.push(await get(quoteVersionId));

    for (const response of hidden) {
      assert.equal(response.status, 404);
      assert.equal(response.body.code, "QUOTE_VERSION_NOT_FOUND");
      assert.equal(response.body.requestId, response.requestId);
      assert.equal(response.body.quoteVersionId, undefined);
    }
  });

  await suite.test("rejects malformed IDs and requests without an authenticated buyer", async () => {
    const invalidVersion = await get("bad-version");
    assert.equal(invalidVersion.status, 400);
    assert.equal(invalidVersion.body.field, "versionId");

    const invalidOrganization = await get(quoteVersionId, "bad-organization");
    assert.equal(invalidOrganization.status, 400);
    assert.equal(invalidOrganization.body.field, "organizationId");

    const unauthenticated = await get(quoteVersionId, organizationId, "/anonymous");
    assert.equal(unauthenticated.status, 401);
    assert.equal(unauthenticated.body.code, "UNAUTHENTICATED");
  });
});
