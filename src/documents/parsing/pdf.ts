import { PDFParse } from "pdf-parse";
import type { DocumentBlock, ExtractedQuoteDocument, ExtractedTableRow, TableBlock, TextSourceLocation } from "./blocks.ts";
import { cleanDocumentBlocks } from "./cleaning.ts";

type PdfExtractionInput = {
  quoteVersionId: string;
  bytes: Uint8Array;
  maxPages: number;
};

type PdfExtractionIssue = {
  code: "PDF_PAGE_NO_TEXT" | "PDF_TABLE_EXTRACTION_FAILED" | "PDF_IMAGES_PRESENT" | "PDF_IMAGE_CHECK_FAILED";
  message: string;
  source: TextSourceLocation;
};

type PdfExtraction = ExtractedQuoteDocument & {
  issues: readonly PdfExtractionIssue[];
};

const quotationHeaders = new Set([
  "item", "item no", "description", "product", "sku", "model", "model no", "quantity", "qty",
  "unit", "price", "unit price", "unit cost", "amount", "total", "total price", "warranty", "lead time",
]);

export class PdfPageLimitError extends Error {
  constructor(maxPages: number, totalPages: number) {
    super("The PDF contains " + totalPages + " pages and exceeds the " + maxPages + "-page limit.");
    this.name = "PdfPageLimitError";
  }
}

function pdfTable(pageNumber: number, tableNumber: number, matrix: string[][]): TableBlock {
  const columnCount = matrix.reduce((max, cells) => Math.max(max, cells.length), 0);
  const firstRow = matrix[0] ?? [];
  const labeledColumns = firstRow.filter((cell) => quotationHeaders.has(cell.trim().toLowerCase().replace(/\s+/g, " ")));
  const rows: ExtractedTableRow[] = matrix.map((cells, index) => ({
    source: { kind: "table_row", format: "pdf", pageNumber, tableNumber, rowNumber: index + 1 },
    readability: cells.length > 0 && cells.length === columnCount ? "readable" : "unreadable",
    cells: cells.map((originalText) => ({ originalText })),
  }));

  const headerCount = labeledColumns.length >= 2 && rows[0]?.readability === "readable" ? 1 : 0;
  return {
    kind: "table",
    source: { kind: "table", format: "pdf", pageNumber, tableNumber },
    headers: rows.slice(0, headerCount),
    rows: rows.slice(headerCount),
  };
}

export async function extractQuotePdf(input: PdfExtractionInput): Promise<PdfExtraction> {
  if (!Number.isSafeInteger(input.maxPages) || input.maxPages <= 0) {
    throw new RangeError("The PDF page limit must be a positive integer.");
  }

  const parser = new PDFParse({
    data: Uint8Array.from(input.bytes),
    isEvalSupported: false,
    stopAtErrors: true,
  });
  try {
    const { total } = await parser.getInfo();
    if (total > input.maxPages) {
      throw new PdfPageLimitError(input.maxPages, total);
    }

    const text = await parser.getText({ pageJoiner: "" });
    const textByPage = new Map(text.pages.map((page) => [page.num, page.text]));
    const blocks: DocumentBlock[] = [];
    const issues: PdfExtractionIssue[] = [];
    let tableNumber = 0;

    for (let pageNumber = 1; pageNumber <= total; pageNumber++) {
      const pageText = textByPage.get(pageNumber) ?? "";
      const paragraphs = pageText.split(/\r?\n[ \t]*\r?\n/).filter((part) => part.trim());
      for (const [index, originalText] of paragraphs.entries()) {
        blocks.push({
          kind: "paragraph",
          source: { kind: "paragraph", format: "pdf", pageNumber, paragraphNumber: index + 1 },
          originalText,
        });
      }

      let tables: string[][][] = [];
      try {
        // Keep a table parsing failure on one page from discarding tables on other pages.
        const result = await parser.getTable({ partial: [pageNumber] });
        const page = result.pages.find((candidate) => candidate.num === pageNumber);
        tables = (page?.tables ?? []).filter((matrix) => matrix.some((row) => row.length > 0));
      } catch {
        issues.push({
          code: "PDF_TABLE_EXTRACTION_FAILED",
          message: "Table extraction could not be completed on this PDF page.",
          source: { kind: "paragraph", format: "pdf", pageNumber },
        });
      }
      for (const matrix of tables) {
        blocks.push(pdfTable(pageNumber, ++tableNumber, matrix));
      }

      if (paragraphs.length === 0 && !tables.some((matrix) => matrix.some((row) => row.some((cell) => cell.trim())))) {
        issues.push({
          code: "PDF_PAGE_NO_TEXT",
          message: "No extractable text was found on this PDF page.",
          source: { kind: "paragraph", format: "pdf", pageNumber },
        });
      }

      const source = { kind: "paragraph", format: "pdf", pageNumber } satisfies TextSourceLocation;
      try {
        const { pages } = await parser.getImage({
          partial: [pageNumber],
          imageBuffer: false,
          imageDataUrl: false,
        });
        if (pages.some((page) => page.images.length > 0)) {
          issues.push({
            code: "PDF_IMAGES_PRESENT",
            message: "This PDF page contains images that may include quotation details. Review the original page.",
            source,
          });
        }
      } catch {
        issues.push({
          code: "PDF_IMAGE_CHECK_FAILED",
          message: "Could not check this PDF page for images. Review the original page.",
          source,
        });
      }
    }

    return { quoteVersionId: input.quoteVersionId, blocks: cleanDocumentBlocks(blocks), issues };
  } finally {
    await parser.destroy();
  }
}
