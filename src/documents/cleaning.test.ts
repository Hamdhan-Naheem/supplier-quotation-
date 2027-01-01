import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentBlock } from "./blocks.ts";
import { cleanDocumentBlocks } from "./cleaning.ts";

test("T18 preserves quotation values and footnotes while cleaning whitespace", () => {
  const paragraph = {
    kind: "paragraph",
    source: { kind: "paragraph", format: "pdf", pageNumber: 2 },
    originalText: " \tLKR\u00a0245,000.50   / unit\r\n  16  GB • 30 °C\r\n\r\n\r\n  * VAT excluded.\u2028† Delivery in 5–7 days. ",
  } satisfies DocumentBlock;

  assert.deepEqual(cleanDocumentBlocks([paragraph]), [{
    ...paragraph,
    cleanedText: "LKR 245,000.50 / unit\n16 GB • 30 °C\n\n* VAT excluded.\n† Delivery in 5–7 days.",
  }]);
});

test("T18 preserves blank table cells and row readability", () => {
  const source = { kind: "table", format: "pdf", pageNumber: 1, tableNumber: 1 } as const;
  const row = {
    source: { ...source, kind: "table_row", rowNumber: 1 },
    readability: "unreadable",
    cells: [
      { originalText: " LT-120 " },
      { originalText: "" },
      { originalText: " \t " },
      { originalText: " LKR  245,000.50 " },
    ],
  } as const;
  const table = { kind: "table", source, headers: [], rows: [row] } satisfies DocumentBlock;

  assert.deepEqual(cleanDocumentBlocks([table]), [{
    ...table,
    rows: [{
      ...row,
      cells: [
        { originalText: " LT-120 ", cleanedText: "LT-120" },
        { originalText: "", cleanedText: "" },
        { originalText: " \t ", cleanedText: "" },
        { originalText: " LKR  245,000.50 ", cleanedText: "LKR 245,000.50" },
      ],
    }],
  }]);
});
