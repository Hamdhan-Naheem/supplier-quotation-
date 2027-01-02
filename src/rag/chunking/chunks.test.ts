import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentBlock, ExtractedQuoteDocument, TableBlock, TableRowSourceLocation } from "../../documents/parsing/blocks.ts";
import { buildQuoteChunks } from "./chunks.ts";
import { prepareQuoteLineItems } from "../../documents/extraction/quote-facts.ts";

const quoteVersionId = "814ea170-5ea8-4ddd-82f0-da82bdbb23f4";

function pdfParagraph(pageNumber: number, paragraphNumber: number, originalText: string): DocumentBlock {
  return { kind: "paragraph", originalText, source: { format: "pdf", kind: "paragraph", pageNumber, paragraphNumber } };
}

function table(headers: string[], data: string[][]): TableBlock {
  const source = { format: "pdf", kind: "table", pageNumber: 1, tableNumber: 1 } as const;
  const row = (cells: string[], rowNumber: number) => ({
    source: { ...source, kind: "table_row", rowNumber } satisfies TableRowSourceLocation,
    readability: "readable" as const,
    cells: cells.map((originalText) => ({ originalText })),
  });
  return { kind: "table", source, headers: [row(headers, 1)], rows: data.map((cells, i) => row(cells, i + 2)) };
}

test("labels each product row, leaves blank values missing, and keeps the source", () => {
  const productTable = table(
    ["Model", "RAM", "Qty", "Unit Price", "Warranty"],
    [["ThinkPad T14", "16 GB", "2", "LKR 245,000.00", ""], ["Latitude 5450", "32 GB", "1", "LKR 265,000.00", "3 years"]],
  );
  const text = [
    "Model RAM Qty Unit Price Warranty",
    "ThinkPad T14 16 GB 2 LKR 245,000.00",
    "Latitude 5450 32 GB 1 LKR 265,000.00 3 years",
    "Prices exclude tax. Delivery within 7 working days.",
  ].join("\n");
  const paragraph = pdfParagraph(1, 1, text);
  const document: ExtractedQuoteDocument = { quoteVersionId, blocks: [paragraph, productTable] };
  const chunks = buildQuoteChunks(document);

  assert.deepEqual(chunks, [
    {
      quoteVersionId,
      chunkType: "paragraph",
      text: "Prices exclude tax. Delivery within 7 working days.",
      sources: [{ blockPosition: 1, location: paragraph.source }],
    },
    {
      quoteVersionId,
      chunkType: "product_row",
      text: "Model: ThinkPad T14\nRAM: 16 GB\nQty: 2\nUnit Price: LKR 245,000.00",
      sources: [{ blockPosition: 2, location: productTable.rows[0].source }],
    },
    {
      quoteVersionId,
      chunkType: "product_row",
      text: "Model: Latitude 5450\nRAM: 32 GB\nQty: 1\nUnit Price: LKR 265,000.00\nWarranty: 3 years",
      sources: [{ blockPosition: 2, location: productTable.rows[1].source }],
    },
  ]);
  assert.deepEqual(buildQuoteChunks(document), chunks);
});

test("keeps the section heading, a terms clause, and its adjacent exception with their sources", () => {
  const heading = { format: "docx", kind: "paragraph", sectionNumber: 1, paragraphNumber: 1 } as const;
  const term = { ...heading, paragraphNumber: 2 };
  const exception = { ...heading, paragraphNumber: 3 };
  const anotherSection = { ...heading, sectionNumber: 2 };
  const document: ExtractedQuoteDocument = {
    quoteVersionId,
    blocks: [
      { kind: "heading", level: 2, source: heading, originalText: "Delivery" },
      { kind: "paragraph", source: term, originalText: "Delivery is included." },
      { kind: "paragraph", source: exception, originalText: "Except deliveries to remote areas." },
      { kind: "paragraph", source: anotherSection, originalText: "Subject to written confirmation." },
    ],
  };

  assert.deepEqual(buildQuoteChunks(document), [
    {
      quoteVersionId,
      chunkType: "paragraph",
      text: "Delivery\nDelivery is included.\n\nExcept deliveries to remote areas.",
      sources: [
        { blockPosition: 2, location: term },
        { blockPosition: 1, location: heading },
        { blockPosition: 3, location: exception },
      ],
    },
    {
      quoteVersionId,
      chunkType: "paragraph",
      text: "Subject to written confirmation.",
      sources: [{ blockPosition: 4, location: anotherSection }],
    },
  ]);
});

test("makes supported product rows searchable even when they contain only unmodeled specifications", () => {
  const productTable = table(
    ["Model", "CPU", ""],
    [["ThinkPad T14", "Intel Core i5", "512 GB SSD"], ["Grand Total", "1", "LKR 245,000.00"], ["Unreadable", "Unknown", ""]],
  );
  const document: ExtractedQuoteDocument = {
    quoteVersionId,
    blocks: [{
      ...productTable,
      rows: [productTable.rows[0], productTable.rows[1], { ...productTable.rows[2], readability: "unreadable" }],
    }],
  };
  const chunks = buildQuoteChunks(document);

  assert.deepEqual(chunks, [{
    quoteVersionId,
    chunkType: "product_row",
    text: "Model: ThinkPad T14\nCPU: Intel Core i5\nColumn 3: 512 GB SSD",
    sources: [{ blockPosition: 1, location: productTable.rows[0].source }],
  }]);
  assert.deepEqual(prepareQuoteLineItems(document), []);
});

test("removes only whole duplicate table lines from the matching PDF page", () => {
  const productTable = table(["Model", "Unit Price"], [["ThinkPad T14", "LKR 245,000.00"]]);
  const modelAndPrice = "ThinkPad T14 LKR 245,000.00";
  const attachedTerm = modelAndPrice + " applies when ordering two units.";
  const document: ExtractedQuoteDocument = {
    quoteVersionId,
    blocks: [pdfParagraph(1, 1, modelAndPrice + "\n" + attachedTerm), productTable, pdfParagraph(2, 1, modelAndPrice)],
  };
  const prose = buildQuoteChunks(document).filter((chunk) => chunk.chunkType === "paragraph");

  assert.deepEqual(prose.map((chunk) => chunk.text), [attachedTerm, modelAndPrice]);
  assert.deepEqual(prose.map((chunk) => chunk.sources[0].location), [document.blocks[0].source, document.blocks[2].source]);
});
