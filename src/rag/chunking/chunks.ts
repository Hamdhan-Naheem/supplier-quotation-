import type { ExtractedQuoteDocument, ExtractedTableRow, TableRowSourceLocation, TextSourceLocation } from "../../documents/parsing/blocks.ts";
import { readCellText, readProductTable } from "../../documents/extraction/quote-facts.ts";

type ChunkSource = { blockPosition: number; location: TextSourceLocation | TableRowSourceLocation };

export type QuoteChunk = {
  quoteVersionId: string;
  chunkType: "product_row" | "paragraph";
  text: string;
  sources: [ChunkSource, ...ChunkSource[]];
};

const exceptionStart = /^(?:exceptions?\b|except\b|unless\b|provided that\b|subject to\b|this applies only\b)/i;

function locationGroup(location: TextSourceLocation): string {
  return location.format === "pdf" ? `pdf:${location.pageNumber}` : `docx:${location.sectionNumber}`;
}

function readPdfTableLines(productTables: readonly (ReturnType<typeof readProductTable>)[]): Map<number, Set<string>> {
  const linesByPage = new Map<number, Set<string>>();
  for (const products of productTables) {
    if (!products) continue;

    const headerLine = products.headers.filter(Boolean).join(" ");
    for (const { row } of products.rows) {
      if (row.source.format !== "pdf") continue;

      const cells = row.cells.map(readCellText).filter(Boolean);
      if (cells.length < 2) continue;
      const lines = linesByPage.get(row.source.pageNumber) ?? new Set<string>();
      lines.add(headerLine);
      lines.add(cells.join(" "));
      linesByPage.set(row.source.pageNumber, lines);
    }
  }
  return linesByPage;
}

function productText(row: ExtractedTableRow, headers: readonly string[]): string {
  return row.cells.flatMap((cell, index) => {
    const value = readCellText(cell);
    return value ? [`${headers[index] || `Column ${index + 1}`}: ${value}`] : [];
  }).join("\n");
}

export function buildQuoteChunks(document: ExtractedQuoteDocument): QuoteChunk[] {
  const productTables = document.blocks.map((block) => block.kind === "table" ? readProductTable(block) : null);
  const pdfTableLines = readPdfTableLines(productTables);
  const chunks: QuoteChunk[] = [];
  let heading: { text: string; source: ChunkSource; group: string } | undefined;
  let previousParagraph: { chunk: QuoteChunk; group: string } | undefined;

  for (const [index, block] of document.blocks.entries()) {
    const blockPosition = index + 1;
    if (block.kind === "table") {
      const products = productTables[index];
      if (products) {
        for (const { row } of products.rows) {
          chunks.push({
            quoteVersionId: document.quoteVersionId,
            chunkType: "product_row",
            text: productText(row, products.headers),
            sources: [{ blockPosition, location: row.source }],
          });
        }
      }
      previousParagraph = undefined;
      continue;
    }

    const source = { blockPosition, location: block.source };
    const group = locationGroup(block.source);
    let text = (block.cleanedText ?? block.originalText).trim();
    if (block.kind === "heading") {
      heading = text ? { text, source, group } : undefined;
      previousParagraph = undefined;
      continue;
    }

    // PDFs can expose the same table cells in their text stream and table blocks.
    if (block.source.format === "pdf") {
      const repeatedLines = pdfTableLines.get(block.source.pageNumber);
      if (repeatedLines) {
        text = text.split(/\r?\n/).filter((line) => !repeatedLines.has(line.trim().replace(/\s+/g, " "))).join("\n").trim();
      }
    }
    if (!text) {
      previousParagraph = undefined;
      continue;
    }

    if (previousParagraph?.group === group && exceptionStart.test(text)) {
      previousParagraph.chunk.text += `\n\n${text}`;
      previousParagraph.chunk.sources.push(source);
      continue;
    }

    const chunk: QuoteChunk = {
      quoteVersionId: document.quoteVersionId,
      chunkType: "paragraph",
      text,
      sources: [source],
    };
    if (heading?.group === group) {
      chunk.text = `${heading.text}\n${text}`;
      chunk.sources.push(heading.source);
    }
    chunks.push(chunk);
    previousParagraph = { chunk, group };
  }
  return chunks;
}
