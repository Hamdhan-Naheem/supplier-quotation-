import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import express from "express";
import pg from "pg";
import { createPostgresPool } from "../db/connection.ts";
import { createQuoteWithProcessingJob } from "./storage.ts";
import { createQuoteVersionsRouter } from "./version-router.ts";

const quoteMigration = "20261231000000_create_quotes_and_processing_jobs";
const pdf = Buffer.from("%PDF-1.7\n% Original supplier quotation\n%%EOF\n");
// The download treats the stored DOCX as opaque bytes. Include a binary payload across several stream chunks.
const storedDocx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(192 * 1024, 0xa5)]);

async function assertError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("Content-Disposition"), null);
  assert.match(response.headers.get("Content-Type") ?? "", /^application\/json/);
  const body = await response.json() as { code?: string; requestId?: string };
  assert.equal(body.code, code);
  assert.equal(body.requestId, response.headers.get("X-Request-Id"));
}

test("T14 quote version document endpoint", { timeout: 60_000 }, async (suite) => {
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
      throw new AggregateError(errors, "Quote document test cleanup failed.");
    }
  });

  const root = await mkdtemp(join(tmpdir(), "quote-document-t14-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "originals");
  await mkdir(directory);

  const database = createPostgresPool();
  cleanup.push(() => database.end());
  const schema = "t14_test_" + randomUUID().replaceAll("-", "");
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

  const pdfKey = randomUUID() + ".pdf";
  const docxKey = randomUUID() + ".docx";
  const missingKey = randomUUID() + ".pdf";
  const directoryKey = randomUUID() + ".pdf";
  const outsideKey = randomUUID() + ".pdf";
  await writeFile(join(directory, pdfKey), pdf);
  await writeFile(join(directory, docxKey), storedDocx);
  await mkdir(join(directory, directoryKey));
  await writeFile(join(root, outsideKey), "This file is outside quote storage.");

  const contentHash = "a".repeat(64);
  const first = await createQuoteWithProcessingJob(pool, buyer, organizationId, purchaseRequestId, {
    supplierName: "Supplier A",
    fileKey: pdfKey,
    contentHash,
  });
  assert.ok(first);
  const { quoteId, quoteVersionId: firstId } = first;

  async function seedVersion(versionNumber: number, fileKey: string, predecessor: string) {
    const { rows: [row] } = await pool.query<{ id: string }>(
      "INSERT INTO quote_versions (quote_id, version_number, supersedes_version_id, file_key, content_hash) " +
      "VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [quoteId, versionNumber, predecessor, fileKey, contentHash],
    );
    return row.id;
  }

  const secondId = await seedVersion(2, docxKey, firstId);
  const missingId = await seedVersion(3, missingKey, secondId);
  const corruptKeyId = await seedVersion(4, "../" + outsideKey, missingId);
  const directoryId = await seedVersion(5, directoryKey, corruptKeyId);

  const app = express();
  app.use("/quote-versions", createQuoteVersionsRouter(buyer, () => pool, directory));
  app.use("/other-buyer/quote-versions", createQuoteVersionsRouter(otherBuyer, () => pool, directory));
  app.use("/anonymous/quote-versions", createQuoteVersionsRouter(null, () => pool, directory));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = "http://127.0.0.1:" + address.port;

  function get(versionId: string, options: { organization?: string; prefix?: string; method?: "GET" | "HEAD" } = {}) {
    return fetch(baseUrl + (options.prefix ?? "") + "/quote-versions/" + versionId + "/document", {
      headers: { "X-Organization-Id": options.organization ?? organizationId },
      method: options.method ?? "GET",
      signal: AbortSignal.timeout(10_000),
    });
  }

  await suite.test("returns the saved bytes and attachment headers for PDF and DOCX revisions", async () => {
    for (const [id, filename, mediaType, contents] of [
      [firstId, "quotation-v1.pdf", "application/pdf", pdf],
      [secondId, "quotation-v2.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", storedDocx],
    ] as const) {
      const response = await get(id);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Content-Disposition"), 'attachment; filename="' + filename + '"');
      assert.equal(response.headers.get("Content-Type"), mediaType);
      assert.equal(response.headers.get("Content-Length"), String(contents.length));
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), contents);
    }
  });

  await suite.test("supports authenticated HEAD requests without a response body", async () => {
    const response = await get(firstId, { method: "HEAD" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Length"), String(pdf.length));
    assert.equal((await response.arrayBuffer()).byteLength, 0);
  });

  await suite.test("reports a missing file, invalid stored key, or directory as unavailable", async () => {
    for (const id of [missingId, corruptKeyId, directoryId]) {
      await assertError(await get(id), 404, "QUOTE_DOCUMENT_NOT_FOUND");
    }
  });

  await suite.test("conceals unknown and inaccessible versions and checks current membership", async () => {
    await assertError(await get(randomUUID()), 404, "QUOTE_VERSION_NOT_FOUND");
    await assertError(await get(firstId, { organization: otherOrganizationId }), 404, "QUOTE_VERSION_NOT_FOUND");
    await assertError(await get(firstId, { prefix: "/other-buyer" }), 404, "QUOTE_VERSION_NOT_FOUND");

    await pool.query("DELETE FROM memberships WHERE user_id = $1 AND organization_id = $2", [buyer.userId, organizationId]);
    await assertError(await get(firstId), 404, "QUOTE_VERSION_NOT_FOUND");
  });

  await suite.test("rejects invalid IDs and requests without an authenticated buyer", async () => {
    await assertError(await get("invalid-uuid"), 400, "INVALID_INPUT");
    await assertError(await get(firstId, { organization: "invalid-uuid" }), 400, "INVALID_INPUT");
    await assertError(await get(firstId, { prefix: "/anonymous" }), 401, "UNAUTHENTICATED");
  });
});
