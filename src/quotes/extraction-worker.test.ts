import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import JSZip from "jszip";
import type { PoolClient } from "pg";
import { createPostgresPool } from "../db/connection.ts";
import { requestOpenAIQuoteFactProposals } from "../documents/extraction/openai-fact-proposer.ts";
import { prepareStoredQuoteChunks } from "../rag/chunking/chunk-storage.ts";
import { processNextQuoteJob } from "./extraction-worker.ts";
import { saveQuoteOriginal } from "./original-files.ts";
import { claimNextQuoteJob, finishQuoteJob, renewQuoteJobLease } from "./processing-jobs.ts";
import { createQuoteWithProcessingJob } from "./storage.ts";

const targetMigration = "20270102000000_store_quote_chunks";

async function migrateTestSchema(client: PoolClient) {
  const directory = new URL("../../prisma/migrations/", import.meta.url);
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name <= targetMigration)
    .map((entry) => entry.name)
    .sort();
  assert.ok(names.includes(targetMigration));
  for (const name of names) {
    try {
      await client.query(await readFile(new URL(name + "/migration.sql", directory), "utf8"));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
}

function makePdf(text = "Prices exclude tax."): Buffer {
  const content = text ? "BT /F1 12 Tf 80 740 Td (" + text + ") Tj ET" : "";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Length " + Buffer.byteLength(content) + " >>\nstream\n" + content + "\nendstream",
  ];
  let pdf = "%PDF-1.7\n";
  const offsets = ["0000000000 65535 f \n"];
  for (const [index, object] of objects.entries()) {
    offsets.push(String(Buffer.byteLength(pdf)).padStart(10, "0") + " 00000 n \n");
    pdf += (index + 1) + " 0 obj\n" + object + "\nendobj\n";
  }
  const xref = Buffer.byteLength(pdf);
  pdf += "xref\n0 " + offsets.length + "\n" + offsets.join("") +
    "trailer\n<< /Size " + offsets.length + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
  return Buffer.from(pdf);
}

const warrantySentence = "The Latitude 5450 comes with a three-year warranty.";

async function makeDocx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    "</Types>");
  zip.file("_rels/.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    "</Relationships>");
  const paragraph = (text: string) => '<w:p><w:r><w:t xml:space="preserve">' + text + "</w:t></w:r></w:p>";
  const cells = (values: string[]) => values.map((value) => "<w:tc>" + paragraph(value) + "</w:tc>").join("");
  zip.file("word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraph(warrantySentence) +
    '<w:tbl><w:tblGrid><w:gridCol w:w="2800"/><w:gridCol w:w="1200"/><w:gridCol w:w="2400"/></w:tblGrid>' +
    '<w:tr><w:trPr><w:tblHeader w:val="1"/></w:trPr>' + cells(["Model", "RAM", "Warranty"]) + "</w:tr>" +
    "<w:tr>" + cells(["Latitude 5450", "16 GB DDR5", ""]) + "</w:tr></w:tbl><w:sectPr/></w:body></w:document>");
  return zip.generateAsync({ type: "nodebuffer" });
}

test("T21 quotation extraction worker", { timeout: 60_000 }, async (suite) => {
  const schema = "t21_test_" + randomUUID().replaceAll("-", "");
  const originalsDirectory = await mkdtemp(join(tmpdir(), "quote-worker-"));
  const options = { originalsDirectory, maxOriginalBytes: 1024 * 1024, maxPdfPages: 10 };
  try {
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
          await client.query("INSERT INTO organizations (id, name) VALUES ($1, 'Test company')", [organizationId]);
          await client.query("INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, 'buyer')", [
            actor.userId, organizationId,
          ]);
          await client.query(
            "INSERT INTO purchase_requests (id, organization_id, created_by, title) VALUES ($1, $2, $3, 'Laptops')",
            [requestId, organizationId, actor.userId],
          );

          async function enqueue(bytes = makePdf(), filename = "quote.pdf") {
            const original = await saveQuoteOriginal({ filename, bytes }, {
              directory: options.originalsDirectory, maxBytes: options.maxOriginalBytes,
            });
            assert.ok(original.ok);
            const quote = await createQuoteWithProcessingJob(client, actor, organizationId, requestId, {
              supplierName: "Test supplier", fileKey: original.fileKey, contentHash: original.contentHash,
            });
            assert.ok(quote);
            return { ...quote, fileKey: original.fileKey };
          }

          const expire = (jobId: string) => client.query(
            "UPDATE processing_jobs SET lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE id = $1",
            [jobId],
          );

          await suite.test("workers get one live claim, and the old owner cannot publish after takeover", async () => {
            const quote = await enqueue();
            const contender = await pool.connect();
            try {
              await contender.query("SET search_path TO " + schema);
              const claims = await Promise.all([claimNextQuoteJob(client), claimNextQuoteJob(contender)]);
              const claimed = claims.filter((job) => job !== null);
              assert.equal(claimed.length, 1);
              const [first] = claimed;
              assert.equal(first.jobId, quote.jobId);
              assert.equal(first.attemptCount, 1);
              assert.equal(await renewQuoteJobLease(client, first), true);
              await expire(first.jobId);
              const replacement = await claimNextQuoteJob(contender);
              assert.ok(replacement);
              assert.equal(replacement.jobId, first.jobId);
              assert.equal(replacement.attemptCount, 2);
              assert.notEqual(replacement.leaseOwner, first.leaseOwner);
              assert.equal(await renewQuoteJobLease(client, first), false);
              const document = { quoteVersionId: quote.quoteVersionId, blocks: [] };
              assert.equal(await finishQuoteJob(client, first, { document, issues: [] }), "lease_lost");
              assert.equal(await finishQuoteJob(contender, replacement, { document, issues: [] }), "completed");
            } finally {
              contender.release(true);
            }
          });

          await suite.test("skips scheduled jobs and fences an old generation", async () => {
            const quote = await enqueue();
            await client.query(
              "UPDATE processing_jobs SET next_attempt_at = CURRENT_TIMESTAMP + INTERVAL '1 hour' WHERE id = $1",
              [quote.jobId],
            );
            assert.equal(await claimNextQuoteJob(client), null);
            await client.query("UPDATE processing_jobs SET next_attempt_at = CURRENT_TIMESTAMP WHERE id = $1", [quote.jobId]);
            const claim = await claimNextQuoteJob(client);
            assert.ok(claim);
            await client.query("UPDATE quote_versions SET processing_generation = 2 WHERE id = $1", [quote.quoteVersionId]);
            const document = { quoteVersionId: quote.quoteVersionId, blocks: [] };
            assert.equal(await finishQuoteJob(client, claim, { document, issues: [] }), "lease_lost");
            const version = await client.query("SELECT facts_revision FROM quote_versions WHERE id = $1", [quote.quoteVersionId]);
            assert.equal(version.rows[0].facts_revision, 0);
            await expire(quote.jobId);
            assert.equal(await claimNextQuoteJob(client), null);
          });

          await suite.test("extracts a PDF and keeps the version processing for indexing", async () => {
            const quote = await enqueue();
        assert.equal(await prepareStoredQuoteChunks(client, quote.quoteVersionId), null);
            assert.deepEqual(await processNextQuoteJob(client, options), { jobId: quote.jobId, state: "completed" });
        const readChunks = async () => (await client.query(
          "SELECT id, generation, chunk_type, index_status, source_locators, text FROM chunk_records WHERE quote_version_id = $1",
          [quote.quoteVersionId],
        )).rows;
        const chunks = await readChunks();
        assert.equal(chunks.length, 1);
        const [{ id, ...chunk }] = chunks;
        assert.ok(id);
        assert.equal(chunk.generation, 1);
        assert.equal(chunk.chunk_type, "paragraph");
        assert.equal(chunk.index_status, "pending");
        assert.equal(chunk.text, "Prices exclude tax.");
        assert.equal(chunk.source_locators[0].location.pageNumber, 1);

        // Model a quote whose extraction was saved before the chunk table existed.
        await client.query("DELETE FROM chunk_records WHERE quote_version_id = $1", [quote.quoteVersionId]);
        assert.deepEqual(await prepareStoredQuoteChunks(client, quote.quoteVersionId), { generation: 1, chunkCount: 1 });
        const prepared = await readChunks();
        assert.deepEqual(prepared, [{ ...chunk, id: prepared[0]?.id }]);
        assert.deepEqual(await prepareStoredQuoteChunks(client, quote.quoteVersionId), { generation: 1, chunkCount: 1 });
        assert.deepEqual(await readChunks(), prepared);
            const { rows: [saved] } = await client.query(
              `SELECT version.status, version.facts_revision, job.state, job.lease_owner,
                      block.content->>'cleanedText' AS text
               FROM quote_versions AS version
               JOIN processing_jobs AS job ON job.quote_version_id = version.id
               JOIN document_blocks AS block ON block.quote_version_id = version.id
               WHERE version.id = $1`,
              [quote.quoteVersionId],
            );
            assert.deepEqual(saved, {
              status: "processing", facts_revision: 1, state: "completed", lease_owner: null, text: "Prices exclude tax.",
            });
          });

          await suite.test("extracts DOCX table facts and preserves the warranty paragraph", async () => {
            const quote = await enqueue(await makeDocx(), "quote.docx");
            const result = await processNextQuoteJob(client, options);
            assert.deepEqual(result, { jobId: quote.jobId, state: "completed" });
            const { rows } = await client.query(
              "SELECT field, normalized_value, unit FROM quote_facts WHERE quote_version_id = $1 ORDER BY field",
              [quote.quoteVersionId],
            );
            assert.deepEqual(rows, [
              { field: "ram", normalized_value: 16, unit: "GB" },
            ]);
            const paragraph = await client.query(
              "SELECT content->>'originalText' AS text FROM document_blocks WHERE quote_version_id = $1 AND block_type = 'paragraph'",
              [quote.quoteVersionId],
            );
            assert.deepEqual(paragraph.rows, [{ text: warrantySentence }]);
          });

          await suite.test("uses one mocked SDK request for the missing field when the fallback is enabled", async () => {
            const quote = await enqueue(await makeDocx(), "quote.docx");
            let requests = 0;
            const result = await processNextQuoteJob(client, {
              ...options,
              modelFacts: (document) => requestOpenAIQuoteFactProposals(document, {
                readApiKey: () => "mock-key-for-test",
                request: async (_url, init) => {
                  requests++;
                  const requestBody = JSON.parse(String(init?.body));
                  assert.equal(requestBody.max_output_tokens, 512);
                  const passages = JSON.parse(requestBody.input);
                  assert.deepEqual(passages.map((passage: { fields: string[] }) => passage.fields), [["warranty"]]);
                  const output = { proposals: [{
                    sourceId: passages[0].sourceId,
                    field: "warranty",
                    value: 36,
                    unit: "month",
                    evidence: warrantySentence,
                  }] };
                  return Response.json({
                    object: "response",
                    status: "completed",
                    output: [{ type: "message", role: "assistant", content: [{
                      type: "output_text", text: JSON.stringify(output),
                    }] }],
                  });
                },
              }),
            });
            assert.equal(requests, 1);
            assert.deepEqual(result, { jobId: quote.jobId, state: "completed" });
            const { rows } = await client.query(
              "SELECT field, normalized_value FROM quote_facts WHERE quote_version_id = $1 ORDER BY field",
              [quote.quoteVersionId],
            );
            assert.deepEqual(rows, [
              { field: "ram", normalized_value: 16 },
              { field: "warranty", normalized_value: 36 },
            ]);
          });

          await suite.test("records review issues and handles changed original bytes", async () => {
            const blank = await enqueue(makePdf(""));
            assert.deepEqual(await processNextQuoteJob(client, options), { jobId: blank.jobId, state: "needs_review" });
            const review = await client.query("SELECT status, issue_details FROM quote_versions WHERE id = $1", [blank.quoteVersionId]);
            assert.equal(review.rows[0].status, "needs_review");
            assert.equal(review.rows[0].issue_details[0].code, "PDF_PAGE_NO_TEXT");

            const changed = await enqueue();
            await writeFile(join(originalsDirectory, changed.fileKey), makePdf("The bytes changed."));
            assert.deepEqual(await processNextQuoteJob(client, options), { jobId: changed.jobId, state: "failed" });
            const failure = await client.query("SELECT last_error, lease_owner FROM processing_jobs WHERE id = $1", [changed.jobId]);
            assert.equal(failure.rows[0].last_error.code, "QUOTE_ORIGINAL_CHANGED");
            assert.equal(failure.rows[0].lease_owner, null);
          });

          await suite.test("rolls back a failed publication and avoids another fallback on lease recovery", async () => {
            const quote = await enqueue();
            let fallbackRuns = 0;
            const withFallback = { ...options, modelFacts: async () => {
              fallbackRuns++;
              return { output: null };
            } };
            await client.query("ALTER TABLE document_blocks ADD CONSTRAINT t21_fail_write CHECK (position < 1) NOT VALID");
            try {
              await assert.rejects(processNextQuoteJob(client, withFallback), { code: "23514", constraint: "t21_fail_write" });
              const job = await client.query("SELECT state, lease_owner FROM processing_jobs WHERE id = $1", [quote.jobId]);
              assert.equal(job.rows[0].state, "running");
              assert.ok(job.rows[0].lease_owner);
              const version = await client.query("SELECT facts_revision FROM quote_versions WHERE id = $1", [quote.quoteVersionId]);
              assert.equal(version.rows[0].facts_revision, 0);
            } finally {
              await client.query("ALTER TABLE document_blocks DROP CONSTRAINT t21_fail_write");
            }
            await expire(quote.jobId);
            assert.deepEqual(await processNextQuoteJob(client, withFallback), { jobId: quote.jobId, state: "completed" });
            assert.equal(fallbackRuns, 1);
            const job = await client.query("SELECT attempt_count FROM processing_jobs WHERE id = $1", [quote.jobId]);
            assert.equal(job.rows[0].attempt_count, 2);
          });
        } finally {
          await client.query("RESET search_path");
          await client.query("DROP SCHEMA " + schema + " CASCADE");
        }
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  } finally {
    await rm(originalsDirectory, { recursive: true, force: true });
  }
});
