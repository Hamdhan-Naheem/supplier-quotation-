import assert from "node:assert/strict";
import { test } from "node:test";
import JSZip from "jszip";
import { formatSourceLocation } from "./blocks.ts";
import { extractQuoteDocx } from "./docx.ts";

const quoteVersionId = "e05c5498-c1b6-4b16-a2ed-9e9448467243";
const wordNamespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const relationshipNamespace = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageRelationships = "http://schemas.openxmlformats.org/package/2006/relationships";

function paragraph(text: string, style = ""): string {
  const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const properties = style ? '<w:pPr><w:pStyle w:val="' + style + '"/></w:pPr>' : "";
  return '<w:p>' + properties + '<w:r><w:t xml:space="preserve">' + escaped + '</w:t></w:r></w:p>';
}

function cell(text: string, span = 1): string {
  const properties = span === 1 ? "" : '<w:tcPr><w:gridSpan w:val="' + span + '"/></w:tcPr>';
  return "<w:tc>" + properties + paragraph(text) + "</w:tc>";
}

function row(cells: string[], header = false): string {
  return "<w:tr>" + (header ? '<w:trPr><w:tblHeader w:val="1"/></w:trPr>' : "") + cells.join("") + "</w:tr>";
}

function table(rows: string[]): string {
  return '<w:tbl><w:tblGrid><w:gridCol w:w="2800"/><w:gridCol w:w="1200"/><w:gridCol w:w="2400"/></w:tblGrid>' +
    rows.join("") + "</w:tbl>";
}

async function makeDocx(body: string, image?: Buffer): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="png" ContentType="image/png"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    "</Types>",
  );
  zip.file("_rels/.rels", '<Relationships xmlns="' + packageRelationships + '">' +
    '<Relationship Id="rDocument" Type="' + relationshipNamespace + '/officeDocument" Target="word/document.xml"/>' +
    "</Relationships>");
  zip.file("word/_rels/document.xml.rels", '<Relationships xmlns="' + packageRelationships + '">' +
    '<Relationship Id="rStyles" Type="' + relationshipNamespace + '/styles" Target="styles.xml"/>' +
    (image ? '<Relationship Id="rImage" Type="' + relationshipNamespace + '/image" Target="media/quote.png"/>' : "") +
    "</Relationships>");
  zip.file("word/styles.xml", '<w:styles xmlns:w="' + wordNamespace + '">' +
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="Heading 1"/></w:style>' +
    "</w:styles>");
  zip.file("word/document.xml", '<w:document xmlns:w="' + wordNamespace + '" xmlns:r="' + relationshipNamespace + '">' +
    "<w:body>" + body + "<w:sectPr/></w:body></w:document>");
  if (image) {
    zip.file("word/media/quote.png", image);
  }
  return zip.generateAsync({ type: "nodebuffer" });
}

test("extracts DOCX headings, paragraphs, headers, and product cells with their source numbers", async () => {
  const contents = await makeDocx(
    paragraph("Quotation Q-2027-002") +
    paragraph("Equipment", "Heading1") +
    paragraph("Delivery & setup included.") +
    paragraph("") +
    paragraph("Prices exclude tax.") +
    table([
      row([cell("Model"), cell("Quantity"), cell("Price")], true),
      row([cell("ThinkPad T14"), cell("20"), cell("LKR 245,000")]),
      row([cell("Latitude 5450"), cell(""), cell("LKR 190,000")]),
    ]) +
    paragraph("Terms", "Heading1") +
    paragraph("Payment within 30 days."),
  );
  const result = await extractQuoteDocx(quoteVersionId, contents);
  assert.equal(result.quoteVersionId, quoteVersionId);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.blocks.map((block) => [block.kind, formatSourceLocation(block.source)]), [
    ["paragraph", "DOCX section 1, paragraph 1"],
    ["heading", "DOCX section 2, paragraph 1"],
    ["paragraph", "DOCX section 2, paragraph 2"],
    ["paragraph", "DOCX section 2, paragraph 4"],
    ["table", "DOCX section 2, table 1"],
    ["heading", "DOCX section 3, paragraph 1"],
    ["paragraph", "DOCX section 3, paragraph 2"],
  ]);
  const heading = result.blocks.find((block) => block.kind === "heading");
  assert.equal(heading?.level, 1);
  assert.equal(heading?.originalText, "Equipment");
  assert.ok(result.blocks.some((block) => block.kind === "paragraph" && block.originalText === "Delivery & setup included."));

  const extracted = result.blocks.find((block) => block.kind === "table");
  assert.ok(extracted);
  assert.deepEqual(extracted.headers.map((header) => header.cells.map((entry) => entry.originalText)), [
    ["Model", "Quantity", "Price"],
  ]);
  assert.deepEqual(extracted.rows.map((entry) => entry.cells.map((value) => value.originalText)), [
    ["ThinkPad T14", "20", "LKR 245,000"],
    ["Latitude 5450", "", "LKR 190,000"],
  ]);
  assert.deepEqual(extracted.rows.map((entry) => [entry.readability, formatSourceLocation(entry.source)]), [
    ["readable", "DOCX section 2, table 1, row 2"],
    ["readable", "DOCX section 2, table 1, row 3"],
  ]);
});

test("preserves merged cells and marks only the ambiguous row for review", async () => {
  const contents = await makeDocx(table([
    row([cell("Item details", 2), cell("Price")], true),
    row([cell("ThinkPad T14"), cell("20"), cell("LKR 245,000")]),
  ]));
  const result = await extractQuoteDocx(quoteVersionId, contents);
  const extracted = result.blocks.find((block) => block.kind === "table");
  assert.ok(extracted);
  assert.equal(extracted.headers[0].readability, "unreadable");
  assert.deepEqual(extracted.headers[0].cells.map((entry) => entry.originalText), ["Item details", "Price"]);
  assert.equal(extracted.rows[0].readability, "readable");
  assert.deepEqual(result.issues, [{
    code: "DOCX_TABLE_LAYOUT",
    message: "One or more rows have merged cells, nested tables, or inconsistent columns.",
    source: { format: "docx", kind: "table", sectionNumber: 1, tableNumber: 1 },
  }]);
});

test("reports an image-only quote for review", async () => {
  const drawing =
    '<w:p xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    '<w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="1" name="Quotation"/>' +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>' +
    '<pic:nvPicPr><pic:cNvPr id="0" name="Quotation"/><pic:cNvPicPr/></pic:nvPicPr>' +
    '<pic:blipFill><a:blip r:embed="rImage"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
    '<pic:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
    "</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>";
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKxoAAAAASUVORK5CYII=", "base64");
  const result = await extractQuoteDocx(quoteVersionId, await makeDocx(drawing, image));
  assert.deepEqual(result.blocks, []);
  assert.ok(result.issues.some((issue) => issue.code === "DOCX_IMAGES_PRESENT"));
  assert.ok(result.issues.some((issue) => issue.code === "DOCX_NO_TEXT"));
});

test("reports a blank text document and rejects unreadable DOCX bytes", async () => {
  const result = await extractQuoteDocx(quoteVersionId, await makeDocx(paragraph("")));
  assert.deepEqual(result.blocks, []);
  assert.deepEqual(result.issues, [{ code: "DOCX_NO_TEXT", message: "No extractable text was found in this Word document." }]);
  await assert.rejects(extractQuoteDocx(quoteVersionId, Buffer.from("invalid docx")));
});
