import assert from "node:assert/strict";
import { test } from "node:test";
import { formatSourceLocation, type ExtractedQuoteDocument, type SourceLocation, type TableBlock } from "./blocks.ts";

test("formats PDF paragraphs with a page and an optional paragraph number", () => {
  assert.equal(
    formatSourceLocation({ kind: "paragraph", format: "pdf", pageNumber: 2 }),
    "PDF page 2",
  );
  assert.equal(
    formatSourceLocation({ kind: "paragraph", format: "pdf", pageNumber: 2, paragraphNumber: 3 }),
    "PDF page 2, paragraph 3",
  );
});

test("keeps the quote version, DOCX heading, paragraph, and original text together", () => {
  const document = {
    quoteVersionId: "bdc781d3-0635-4fd9-9e19-173245ed3b06",
    blocks: [
      {
        kind: "heading",
        level: 2,
        source: { kind: "paragraph", format: "docx", sectionNumber: 2, paragraphNumber: 1 },
        originalText: "Commercial terms",
      },
      {
        kind: "paragraph",
        source: { kind: "paragraph", format: "docx", sectionNumber: 2, paragraphNumber: 2 },
        originalText: "Prices  exclude tax.",
        cleanedText: "Prices exclude tax.",
      },
    ] as const,
  } satisfies ExtractedQuoteDocument;

  assert.equal(document.quoteVersionId, "bdc781d3-0635-4fd9-9e19-173245ed3b06");
  assert.equal(document.blocks[0].level, 2);
  assert.deepEqual(document.blocks.map((block) => formatSourceLocation(block.source)), [
    "DOCX section 2, paragraph 1",
    "DOCX section 2, paragraph 2",
  ]);
  assert.equal(document.blocks[1].originalText, "Prices  exclude tax.");
  assert.equal(document.blocks[1].cleanedText, "Prices exclude tax.");
});

test("keeps a PDF table row on its own page when the table spans pages", () => {
  const table = {
    kind: "table",
    source: { kind: "table", format: "pdf", pageNumber: 4, tableNumber: 2 },
    headers: [{
      source: { kind: "table_row", format: "pdf", pageNumber: 4, tableNumber: 2, rowNumber: 1 },
      readability: "readable",
      cells: [{ originalText: "Model" }, { originalText: "Quantity" }, { originalText: "Price" }],
    }],
    rows: [{
      source: { kind: "table_row", format: "pdf", pageNumber: 5, tableNumber: 2, rowNumber: 3 },
      readability: "readable",
      cells: [{ originalText: "ThinkPad T14" }, { originalText: "20" }, { originalText: "LKR 245,000.00" }],
    }],
  } satisfies TableBlock;

  assert.equal(formatSourceLocation(table.source), "PDF page 4, table 2");
  assert.equal(formatSourceLocation(table.headers[0].source), "PDF page 4, table 2, row 1");
  assert.equal(formatSourceLocation(table.rows[0].source), "PDF page 5, table 2, row 3");
  assert.deepEqual(table.headers[0].cells.map((cell) => cell.originalText), ["Model", "Quantity", "Price"]);
  assert.deepEqual(table.rows[0].cells.map((cell) => cell.originalText), ["ThinkPad T14", "20", "LKR 245,000.00"]);
});

test("distinguishes a blank DOCX cell from an unreadable row", () => {
  const table = {
    kind: "table",
    source: { kind: "table", format: "docx", sectionNumber: 3, tableNumber: 1 },
    headers: [],
    rows: [
      {
        source: { kind: "table_row", format: "docx", sectionNumber: 3, tableNumber: 1, rowNumber: 1 },
        readability: "readable",
        cells: [{ originalText: "Laptop A" }, { originalText: "" }, { originalText: "16 GB" }],
      },
      {
        source: { kind: "table_row", format: "docx", sectionNumber: 3, tableNumber: 1, rowNumber: 2 },
        readability: "unreadable",
        cells: [],
      },
    ],
  } satisfies TableBlock;

  assert.equal(formatSourceLocation(table.source), "DOCX section 3, table 1");
  assert.equal(formatSourceLocation(table.rows[1].source), "DOCX section 3, table 1, row 2");
  assert.equal(table.rows[0].readability, "readable");
  assert.deepEqual(table.rows[0].cells.map((cell) => cell.originalText), ["Laptop A", "", "16 GB"]);
  assert.equal(table.rows[1].readability, "unreadable");
  assert.deepEqual(table.rows[1].cells, []);
});

test("rejects zero-based and non-integer source positions", () => {
  const invalid: SourceLocation[] = [
    { kind: "paragraph", format: "pdf", pageNumber: 0 },
    { kind: "paragraph", format: "docx", sectionNumber: 0, paragraphNumber: 1 },
    { kind: "paragraph", format: "docx", sectionNumber: 1, paragraphNumber: 0.5 },
    { kind: "table", format: "pdf", pageNumber: 1, tableNumber: -1 },
    { kind: "table_row", format: "docx", sectionNumber: 1, tableNumber: 1, rowNumber: Number.NaN },
  ];

  for (const source of invalid) {
    assert.throws(() => formatSourceLocation(source), RangeError);
  }
});
