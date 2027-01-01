import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { isUuid } from "../auth/organization-access.ts";
import type { ExtractedQuoteDocument } from "./blocks.ts";
import { prepareQuoteLineItems } from "./quote-facts.ts";

type QuoteVersionExtraction = {
  processing_generation: number;
  facts_revision: number;
  extraction_fingerprint: string | null;
  status: string;
};

type SavedExtraction = { factsRevision: number; changed: boolean };

// Pass a checked-out client with no transaction in progress.
export async function saveQuoteExtraction(
  client: PoolClient,
  document: ExtractedQuoteDocument,
  generation: number,
): Promise<SavedExtraction> {
  if (!isUuid(document.quoteVersionId) || !Number.isSafeInteger(generation) || generation < 1) {
    throw new RangeError("A quote version UUID and positive generation are required.");
  }

  const items = prepareQuoteLineItems(document);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ generation, blocks: document.blocks, items }))
    .digest("hex");
  const scope = [document.quoteVersionId, generation];

  await client.query("BEGIN");
  try {
    const { rows: [version] } = await client.query<QuoteVersionExtraction>(
      "SELECT processing_generation, facts_revision, extraction_fingerprint, status " +
        "FROM quote_versions WHERE id = $1 FOR NO KEY UPDATE",
      [document.quoteVersionId],
    );
    if (!version || version.processing_generation !== generation) {
      throw new Error("The extraction does not belong to the current quote version generation.");
    }
    if (version.extraction_fingerprint === fingerprint) {
      await client.query("COMMIT");
      return { factsRevision: version.facts_revision, changed: false };
    }
    if (version.status !== "processing") {
      throw new Error("New extraction output requires a processing quote version.");
    }

    // Replacing the generation is atomic. The block references cascade to the old items and facts.
    await client.query("DELETE FROM document_blocks WHERE quote_version_id = $1 AND generation = $2", scope);

    const blocks = document.blocks.map(({ kind, source, ...content }, index) => ({
      id: randomUUID(),
      position: index + 1,
      block_type: kind,
      content,
      source_locator: source,
    }));
    const lineItems = items.map((item) => ({
      id: randomUUID(),
      document_block_id: blocks[item.blockPosition - 1].id,
      row_number: item.source.rowNumber,
      model_name: item.modelName,
      source_locator: item.source,
    }));
    const facts = items.flatMap((item, index) =>
      item.facts.map((fact) => ({
        document_block_id: lineItems[index].document_block_id,
        line_item_id: lineItems[index].id,
        field: fact.field,
        raw_text: fact.rawText,
        normalized_value: fact.normalized?.value ?? null,
        unit: fact.normalized?.unit ?? null,
        currency: fact.normalized?.currency ?? null,
        evidence_status: fact.evidenceStatus,
        source_locator: fact.source,
      })),
    );

    await client.query(
      `INSERT INTO document_blocks (id, quote_version_id, generation, position, block_type, content, source_locator)
       SELECT id, $1::uuid, $2::integer, position, block_type, content, source_locator
       FROM jsonb_to_recordset($3::jsonb) AS block (
         id uuid, position integer, block_type text, content jsonb, source_locator jsonb
       )`,
      [...scope, JSON.stringify(blocks)],
    );
    await client.query(
      `INSERT INTO line_items (id, quote_version_id, generation, document_block_id, row_number, model_name, source_locator)
       SELECT id, $1::uuid, $2::integer, document_block_id, row_number, model_name, source_locator
       FROM jsonb_to_recordset($3::jsonb) AS item (
         id uuid, document_block_id uuid, row_number integer, model_name text, source_locator jsonb
       )`,
      [...scope, JSON.stringify(lineItems)],
    );
    await client.query(
      `INSERT INTO quote_facts (
         quote_version_id, generation, document_block_id, line_item_id, field,
         raw_text, normalized_value, unit, currency, evidence_status, source_locator
       )
       SELECT $1::uuid, $2::integer, document_block_id, line_item_id, field,
         raw_text, normalized_value, unit, currency, evidence_status, source_locator
       FROM jsonb_to_recordset($3::jsonb) AS fact (
         document_block_id uuid, line_item_id uuid, field text, raw_text text, normalized_value jsonb,
         unit text, currency text, evidence_status quote_fact_evidence, source_locator jsonb
       )`,
      [...scope, JSON.stringify(facts)],
    );
    const { rows: [updated] } = await client.query<{ facts_revision: number }>(
      "UPDATE quote_versions SET facts_revision = facts_revision + 1, extraction_fingerprint = $2 " +
        "WHERE id = $1 RETURNING facts_revision",
      [document.quoteVersionId, fingerprint],
    );
    await client.query("COMMIT");
    return { factsRevision: updated.facts_revision, changed: true };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
