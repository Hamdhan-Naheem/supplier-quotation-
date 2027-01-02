import assert from "node:assert/strict";
import { test } from "node:test";
import { extractQuotePdf, PdfPageLimitError } from "./pdf.ts";

const quoteVersionId = "816a39b2-8d09-410a-8ef1-0100458da719";
const products = [
  ["ThinkPad T14", "20", "LKR 245,000"],
  ["Latitude 5450", "15", "LKR 190,000"],
];

test("T18 flags the PDF page containing an image and preserves its extracted text", async () => {
  const bytes = makePdf([
    "BT /F1 12 Tf 80 740 Td (Supplier quotation) Tj ET",
    "BT /F1 12 Tf 80 740 Td (Total: LKR  245,000.50) Tj ET\nq 240 0 0 240 80 360 cm /ImQuote Do Q",
  ], true);
  const { blocks, issues } = await extractQuotePdf({ quoteVersionId, bytes, maxPages: 2 });

  assert.deepEqual(issues.map(({ code, source }) => ({ code, source })), [
    { code: "PDF_IMAGES_PRESENT", source: { kind: "paragraph", format: "pdf", pageNumber: 2 } },
  ]);
  const paragraph = blocks.find((block) =>
    block.kind === "paragraph" && block.source.format === "pdf" && block.source.pageNumber === 2
  );
  assert.ok(paragraph?.kind === "paragraph");
  assert.equal(paragraph.cleanedText, "Total: LKR 245,000.50");
});

function makePdf(pageContents: readonly string[], includeImage = false): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let imageResources = "";
  if (includeImage) {
    const imageData = "80".repeat(128 * 128) + ">";
    const imageId = objects.push(
      "<< /Type /XObject /Subtype /Image /Width 128 /Height 128 /ColorSpace /DeviceGray " +
        "/BitsPerComponent 8 /Filter /ASCIIHexDecode /Length " + imageData.length + " >>\nstream\n" +
        imageData + "\nendstream",
    );
    imageResources = " /XObject << /ImQuote " + imageId + " 0 R >>";
  }

  const pageReferences: string[] = [];
  for (const content of pageContents) {
    const pageId = objects.length + 1;
    pageReferences.push(String(pageId) + " 0 R");
    objects.push(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >>" +
        imageResources + " >> " +
        "/Contents " + String(pageId + 1) + " 0 R >>",
      "<< /Length " + Buffer.byteLength(content) + " >>\nstream\n" + content + "\nendstream",
    );
  }
  objects[1] = "<< /Type /Pages /Kids [" + pageReferences.join(" ") + "] /Count " + pageReferences.length + " >>";

  let file = "%PDF-1.7\n";
  const offsets = ["0000000000 65535 f \n"];
  for (const [index, object] of objects.entries()) {
    offsets.push(String(Buffer.byteLength(file)).padStart(10, "0") + " 00000 n \n");
    file += String(index + 1) + " 0 obj\n" + object + "\nendobj\n";
  }

  const xref = Buffer.byteLength(file);
  file += "xref\n0 " + offsets.length + "\n" + offsets.join("") +
    "trailer\n<< /Size " + offsets.length + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
  return Buffer.from(file);
}

function drawText(value: string, x: number, y: number): string {
  return "BT /F1 12 Tf " + x + " " + y + " Td (" + value + ") Tj ET";
}

function drawTable(rows: readonly string[][]): string {
  const columns = [60, 245, 345, 525];
  const top = 740;
  const rowHeight = 34;
  const bottom = top - rows.length * rowHeight;
  const strokes = ["1 w"];
  for (let edge = 0; edge <= rows.length; edge++) {
    const y = top - edge * rowHeight;
    strokes.push(columns[0] + " " + y + " m " + columns[3] + " " + y + " l S");
  }
  for (const x of columns) {
    strokes.push(x + " " + bottom + " m " + x + " " + top + " l S");
  }
  for (const [rowIndex, row] of rows.entries()) {
    for (const [columnIndex, value] of row.entries()) {
      strokes.push(drawText(value, columns[columnIndex] + 8, top - rowIndex * rowHeight - 23));
    }
  }
  return strokes.join("\n");
}

const quotePdf = makePdf([
  drawText("Supplier A: Prices exclude tax.", 60, 760),
  drawTable([["Model", "Quantity", "Price"], ...products]),
  "",
]);

test("keeps PDF prose and detected product rows on their original pages", async () => {
  const result = await extractQuotePdf({ quoteVersionId, bytes: quotePdf, maxPages: 3 });
  assert.equal(result.quoteVersionId, quoteVersionId);
  const terms = result.blocks.find((block) => block.kind === "paragraph" && block.originalText.includes("Prices exclude tax."));
  assert.deepEqual(terms?.source, { kind: "paragraph", format: "pdf", pageNumber: 1, paragraphNumber: 1 });

  const table = result.blocks.find((block) => block.kind === "table");
  assert.ok(table);
  assert.deepEqual(table.source, { kind: "table", format: "pdf", pageNumber: 2, tableNumber: 1 });
  assert.deepEqual(table.headers.map((row) => row.cells.map((cell) => cell.originalText)), [["Model", "Quantity", "Price"]]);
  assert.deepEqual(table.rows.map((row) => row.cells.map((cell) => cell.originalText)), products);
  assert.deepEqual(table.rows.map((row) => row.source), [
    { kind: "table_row", format: "pdf", pageNumber: 2, tableNumber: 1, rowNumber: 2 },
    { kind: "table_row", format: "pdf", pageNumber: 2, tableNumber: 1, rowNumber: 3 },
  ]);
  assert.ok(table.rows.every((row) => row.readability === "readable"));
});

test("preserves the first product row in a table without recognized headers", async () => {
  const result = await extractQuotePdf({ quoteVersionId, bytes: makePdf([drawTable(products)]), maxPages: 1 });
  const table = result.blocks.find((block) => block.kind === "table");
  assert.ok(table);
  assert.deepEqual(table.headers, []);
  assert.deepEqual(table.rows.map((row) => row.cells.map((cell) => cell.originalText)), products);
  assert.equal(table.rows[0].source.rowNumber, 1);
});

test("flags PDF pages with no extractable text", async () => {
  const result = await extractQuotePdf({ quoteVersionId, bytes: quotePdf, maxPages: 3 });
  assert.deepEqual(result.issues, [{
    code: "PDF_PAGE_NO_TEXT",
    message: "No extractable text was found on this PDF page.",
    source: { kind: "paragraph", format: "pdf", pageNumber: 3 },
  }]);
});

test("rejects PDFs over the configured page limit", async () => {
  await assert.rejects(extractQuotePdf({ quoteVersionId, bytes: quotePdf, maxPages: 2 }), PdfPageLimitError);
});

test("rejects invalid page limits", async () => {
  await assert.rejects(extractQuotePdf({ quoteVersionId, bytes: quotePdf, maxPages: 0 }), RangeError);
});
