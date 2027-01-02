import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { createPostgresPool } from "../../db/connection.ts";
import { createQuoteWithProcessingJob } from "../../quotes/storage.ts";
import { buildQuoteChunks } from "../../rag/chunking/chunks.ts";
import type { ExtractedQuoteDocument, ExtractedTableRow } from "../parsing/blocks.ts";
import { cleanDocumentBlocks } from "../parsing/cleaning.ts";
import { saveQuoteExtraction } from "./extraction-storage.ts";
import { requestModelFactProposals } from "./model-facts.ts";
import { prepareQuoteLineItems } from "./quote-facts.ts";

const targetMigration = "20270102000000_store_quote_chunks";
const tableSource = { kind: "table", format: "pdf", pageNumber: 2, tableNumber: 1 } as const;

function tableRow(rowNumber: number, cells: readonly string[]): ExtractedTableRow {
  return {
    source: { ...tableSource, kind: "table_row", rowNumber },
    readability: "readable",
    cells: cells.map((originalText) => ({ originalText })),
  };
}

function quotation(quoteVersionId: string, ram = " 16  GB DDR5 "): ExtractedQuoteDocument {
  return {
    quoteVersionId,
    blocks: cleanDocumentBlocks([
      {
        kind: "paragraph",
        source: { kind: "paragraph", format: "pdf", pageNumber: 1, paragraphNumber: 1 },
        originalText: "  Prices exclude tax. ",
      },
      {
        kind: "table",
        source: tableSource,
        headers: [tableRow(1, ["Model", "RAM", "Warranty", "Warranty Period", "Qty", "Unit Price (LKR)"])],
        rows: [
          tableRow(2, ["ThinkPad T14", ram, "1 year", "36 months", "20 units", "245,000.50"]),
          tableRow(3, ["ThinkPad T14", "32 GB", "", "", "0", "USD 265,000.50"]),
          tableRow(4, ["Grand Total", "", "", "", "", "4,900,010.00"]),
          { ...tableRow(5, ["Unknown", "64 GB", "", "", "5", "200,000.00"]), readability: "unreadable" },
        ],
      },
    ]),
  };
}

async function applyMigrations(client: PoolClient) {
  const directory = new URL("../../../prisma/migrations/", import.meta.url);
  const entries = await readdir(directory, { withFileTypes: true });
  const batches = entries
    .filter((entry) => entry.isDirectory() && entry.name <= targetMigration)
    .map((entry) => entry.name)
    .sort();
  assert.ok(batches.includes(targetMigration));

  for (const name of batches) {
    const sql = await readFile(new URL(name + "/migration.sql", directory), "utf8");
    try {
      await client.query(sql);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
}

test("T19 keeps each configuration's values and evidence separate", () => {
  const items = prepareQuoteLineItems(quotation(randomUUID()));
  assert.deepEqual(items.map((item) => item.source.rowNumber), [2, 3]);
  assert.deepEqual(items[0].facts.filter((fact) => fact.field === "warranty").map((fact) => [
    fact.rawText, fact.normalized?.value, fact.evidenceStatus, fact.source.columnNumber,
  ]), [["1 year", 12, "conflicting", 3], ["36 months", 36, "conflicting", 4]]);
  assert.deepEqual(items[1].facts.map((fact) => [fact.field, fact.normalized?.value, fact.evidenceStatus]), [
    ["ram", 32, "supported"],
    ["quantity", 0, "supported"],
    ["unit_price", undefined, "ambiguous"],
  ]);
});

test("T19 PostgreSQL extraction storage", { timeout: 60_000 }, async (suite) => {
  const schema = "t19_test_" + randomUUID().replaceAll("-", "");
  const pool = createPostgresPool();
  try {
    const client = await pool.connect();
    try {
      await client.query("CREATE SCHEMA " + schema);
      try {
        await client.query("SET search_path TO " + schema);
        await applyMigrations(client);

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
        const input = { supplierName: "Test supplier", fileKey: "test/quote.pdf", contentHash: "a".repeat(64) };
        const quote = await createQuoteWithProcessingJob(client, actor, organizationId, requestId, input);
        const otherQuote = await createQuoteWithProcessingJob(client, actor, organizationId, requestId, input);
        assert.ok(quote && otherQuote);
        const document = quotation(quote.quoteVersionId);
        const readChunks = async (versionId: string, generation: number) => (await client.query(
          `SELECT id, block_position, row_number, chunk_type, text, content_hash, source_locators, index_status
           FROM chunk_records WHERE quote_version_id = $1 AND generation = $2 ORDER BY block_position, row_number`,
          [versionId, generation],
        )).rows;

        await suite.test("round-trips blocks, configurations and precise evidence", async () => {
          assert.deepEqual(await saveQuoteExtraction(client, document, 1), { factsRevision: 1, changed: true });
          const { rows: blocks } = await client.query(
            "SELECT block_type, content, source_locator FROM document_blocks WHERE quote_version_id = $1 ORDER BY position",
            [quote.quoteVersionId],
          );
          assert.deepEqual(blocks.map(({ block_type, content, source_locator }) => ({
            kind: block_type, ...content, source: source_locator,
          })), document.blocks);

          const { rows: facts } = await client.query(
            `SELECT item.model_name, item.row_number, fact.field, fact.raw_text, fact.normalized_value,
                    fact.unit, fact.currency, fact.evidence_status, fact.source_locator
             FROM quote_facts AS fact JOIN line_items AS item ON item.id = fact.line_item_id
             WHERE fact.quote_version_id = $1
             ORDER BY item.row_number, (fact.source_locator->>'columnNumber')::int`,
            [quote.quoteVersionId],
          );
          const expected = prepareQuoteLineItems(document).flatMap((item) => item.facts.map((fact) => ({
            model_name: item.modelName,
            row_number: item.source.rowNumber,
            field: fact.field,
            raw_text: fact.rawText,
            normalized_value: fact.normalized?.value ?? null,
            unit: fact.normalized?.unit ?? null,
            currency: fact.normalized?.currency ?? null,
            evidence_status: fact.evidenceStatus,
            source_locator: fact.source,
          })));
          assert.deepEqual(facts, expected);
          assert.equal(facts.find((fact) => fact.field === "unit_price")?.normalized_value, "245000.5");
        });

        await suite.test("reuses the records and revision on an identical retry", async () => {
          const chunks = await readChunks(quote.quoteVersionId, 1);
          assert.ok(chunks.some((chunk) => chunk.chunk_type === "product_row"));
          assert.deepEqual(chunks.map(({ id, ...chunk }) => {
            assert.match(id, /^[a-f\d-]{36}$/);
            return chunk;
          }), buildQuoteChunks(document).map(({ chunkType, text, sources }) => ({
            block_position: sources[0].blockPosition,
            row_number: sources[0].location.kind === "table_row" ? sources[0].location.rowNumber : 0,
            chunk_type: chunkType,
            text,
            content_hash: createHash("sha256").update(text).digest("hex"),
            source_locators: sources,
            index_status: "pending",
          })));
          const readIds = () => client.query(
            `SELECT id FROM document_blocks WHERE quote_version_id = $1
             UNION ALL SELECT id FROM line_items WHERE quote_version_id = $1
             UNION ALL SELECT id FROM quote_facts WHERE quote_version_id = $1
             ORDER BY id`,
            [quote.quoteVersionId],
          );
          const before = await readIds();
          assert.ok(before.rowCount);
          assert.deepEqual(await saveQuoteExtraction(client, document, 1), { factsRevision: 1, changed: false });
          assert.deepEqual((await readIds()).rows, before.rows);
          assert.deepEqual(await readChunks(quote.quoteVersionId, 1), chunks);
          await assert.rejects(saveQuoteExtraction(client, document, 2), /current quote version generation/);
        });

        await suite.test("rolls back a failed replacement and keeps the previous evidence", async () => {
          await client.query("ALTER TABLE quote_facts ADD CONSTRAINT t19_reject_ram CHECK (field <> 'ram') NOT VALID");
          try {
            await assert.rejects(
              saveQuoteExtraction(client, quotation(quote.quoteVersionId, "64 GB"), 1),
              { code: "23514", constraint: "t19_reject_ram" },
            );
            const { rows } = await client.query(
              "SELECT normalized_value FROM quote_facts WHERE quote_version_id = $1 AND field = 'ram' ORDER BY normalized_value",
              [quote.quoteVersionId],
            );
            assert.deepEqual(rows, [{ normalized_value: 16 }, { normalized_value: 32 }]);
            assert.deepEqual(await saveQuoteExtraction(client, document, 1), { factsRevision: 1, changed: false });
          } finally {
            await client.query("ALTER TABLE quote_facts DROP CONSTRAINT t19_reject_ram");
          }
        });

        await suite.test("serializes concurrent first saves of the same extraction", async () => {
          const otherDocument = quotation(otherQuote.quoteVersionId);
          const second = await pool.connect();
          try {
            await second.query("SET search_path TO " + schema);
            const results = await Promise.allSettled([
              saveQuoteExtraction(client, otherDocument, 1),
              saveQuoteExtraction(second, otherDocument, 1),
            ]);
            const saves = results.map((result) => {
              if (result.status === "rejected") throw result.reason;
              return result.value;
            });
            assert.deepEqual(saves.map((save) => save.factsRevision), [1, 1]);
            assert.equal(saves.filter((save) => save.changed).length, 1);
          } finally {
            second.release(true);
          }
        });

        await suite.test("enforces version and generation boundaries for linked evidence", async () => {
          const original = await readChunks(quote.quoteVersionId, 1);
          await client.query("UPDATE quote_versions SET processing_generation = 2 WHERE id = $1", [quote.quoteVersionId]);
          assert.deepEqual(await saveQuoteExtraction(client, document, 2), { factsRevision: 2, changed: true });
          const next = await readChunks(quote.quoteVersionId, 2);
          const other = await readChunks(otherQuote.quoteVersionId, 1);
          assert.equal(next.length, original.length);
          assert.equal(other.length, original.length);
          assert.equal(new Set([...original, ...next, ...other].map((chunk) => chunk.id)).size,
            original.length + next.length + other.length);
          assert.deepEqual(await readChunks(quote.quoteVersionId, 1), original);
          const { rows: [oldFact] } = await client.query(
            "SELECT id FROM quote_facts WHERE quote_version_id = $1 AND generation = 1 LIMIT 1",
            [quote.quoteVersionId],
          );
          for (const [versionId, generation] of [[otherQuote.quoteVersionId, 1], [quote.quoteVersionId, 2]] as const) {
            const { rows: [item] } = await client.query(
              "SELECT id FROM line_items WHERE quote_version_id = $1 AND generation = $2 LIMIT 1",
              [versionId, generation],
            );
            await assert.rejects(client.query(
              "UPDATE quote_facts SET line_item_id = $2 WHERE id = $1",
              [oldFact.id, item.id],
            ), { code: "23503", constraint: "quote_facts_line_item_id_quote_version_id_generation_fkey" });
          }
        });

        await suite.test("T23 resets changed chunks and retains removed sources for cleanup", async () => {
          const changedQuote = await createQuoteWithProcessingJob(client, actor, organizationId, requestId, input);
          assert.ok(changedQuote);
          const versionId = changedQuote.quoteVersionId;
          const original = quotation(versionId);
          await saveQuoteExtraction(client, original, 1);
          await client.query("UPDATE chunk_records SET index_status = 'indexed' WHERE quote_version_id = $1", [versionId]);
          const indexed = await readChunks(versionId, 1);
          await saveQuoteExtraction(client, original, 1);
          assert.deepEqual(await readChunks(versionId, 1), indexed);

          await saveQuoteExtraction(client, quotation(versionId, "64 GB"), 1);
          const changed = await readChunks(versionId, 1);
          assert.deepEqual(changed.map((chunk) => chunk.id), indexed.map((chunk) => chunk.id));
          const changedChunks = changed.filter((chunk, index) => chunk.content_hash !== indexed[index].content_hash);
          assert.equal(changedChunks.length, 1);
          assert.equal(changedChunks[0].index_status, "pending");
          assert.match(changedChunks[0].text, /64 GB/);

          await saveQuoteExtraction(client, { ...original, blocks: original.blocks.slice(0, 1) }, 1);
          const remaining = await readChunks(versionId, 1);
          assert.deepEqual(remaining, changed.map((chunk) => chunk.chunk_type === "product_row"
            ? { ...chunk, index_status: "obsolete" }
            : chunk));
        });

        await suite.test("T20 links verified prose to its line item and keeps it on a model-free retry", async () => {
          const proseQuote = await createQuoteWithProcessingJob(client, actor, organizationId, requestId, input);
          assert.ok(proseQuote);
          const source = { kind: "paragraph", format: "pdf", pageNumber: 3 } as const;
          const evidence = "The Latitude 5450 comes with a three-year warranty.";
          const proseDocument: ExtractedQuoteDocument = {
            quoteVersionId: proseQuote.quoteVersionId,
            blocks: cleanDocumentBlocks([
              {
                kind: "table",
                source: tableSource,
                headers: [tableRow(1, ["Model", "Warranty"])],
                rows: [tableRow(2, ["Latitude 5450", ""])],
              },
              { kind: "paragraph", source, originalText: evidence },
            ]),
          };
          assert.deepEqual(await saveQuoteExtraction(client, proseDocument, 1), { factsRevision: 1, changed: true });
          const proposed = await requestModelFactProposals(proseDocument, async () => ({
            proposals: [{ sourceId: "p2", field: "warranty", value: 36, unit: "month", evidence }],
          }));
          assert.equal(proposed.status, "completed");
          assert.deepEqual(await saveQuoteExtraction(client, proseDocument, 1, proposed.output), {
            factsRevision: 2,
            changed: true,
          });

          const readFacts = () => client.query(
            `SELECT fact.id, item.model_name, fact.raw_text, fact.normalized_value, fact.unit,
                    fact.source_locator, evidence.position AS evidence_position, product.position AS product_position
             FROM quote_facts AS fact
             JOIN line_items AS item ON item.id = fact.line_item_id
             JOIN document_blocks AS evidence ON evidence.id = fact.document_block_id
             JOIN document_blocks AS product ON product.id = item.document_block_id
             WHERE fact.quote_version_id = $1`,
            [proseQuote.quoteVersionId],
          );
          const { rows } = await readFacts();
          assert.equal(rows.length, 1);
          const [{ id, ...fact }] = rows;
          assert.ok(id);
          assert.deepEqual(fact, {
            model_name: "Latitude 5450",
            raw_text: evidence,
            normalized_value: 36,
            unit: "month",
            source_locator: source,
            evidence_position: 2,
            product_position: 1,
          });
          assert.deepEqual(await saveQuoteExtraction(client, proseDocument, 1, proposed.output), {
            factsRevision: 2,
            changed: false,
          });
          assert.deepEqual(await saveQuoteExtraction(client, proseDocument, 1), { factsRevision: 2, changed: false });
          assert.deepEqual((await readFacts()).rows, rows);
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
});
