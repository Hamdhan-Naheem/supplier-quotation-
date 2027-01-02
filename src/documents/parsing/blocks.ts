type PdfPage = {
  format: "pdf";
  pageNumber: number;
};

type DocxSection = {
  format: "docx";
  sectionNumber: number;
};

type PageOrSection = PdfPage | DocxSection;

// All source numbers are one-based. A PDF can cite its page when paragraph boundaries are unclear.
export type TextSourceLocation =
  | (PdfPage & { kind: "paragraph"; paragraphNumber?: number })
  | (DocxSection & { kind: "paragraph"; paragraphNumber: number });

export type TableSourceLocation = PageOrSection & {
  kind: "table";
  tableNumber: number;
};

export type TableRowSourceLocation = PageOrSection & {
  kind: "table_row";
  tableNumber: number;
  rowNumber: number;
};

export type SourceLocation = TextSourceLocation | TableSourceLocation | TableRowSourceLocation;

export type ExtractedText = {
  originalText: string;
  cleanedText?: string;
};

export type ParagraphBlock = ExtractedText & {
  kind: "paragraph";
  source: TextSourceLocation;
};

export type HeadingBlock = ExtractedText & {
  kind: "heading";
  level?: 1 | 2 | 3 | 4 | 5 | 6;
  source: TextSourceLocation;
};

export type ExtractedTableRow = {
  source: TableRowSourceLocation;
  readability: "readable" | "unreadable";
  // Preserve cell order and keep originalText empty for a cell that is visibly blank.
  cells: readonly ExtractedText[];
};

export type TableBlock = {
  kind: "table";
  source: TableSourceLocation;
  headers: readonly ExtractedTableRow[];
  rows: readonly ExtractedTableRow[];
};

export type DocumentBlock = ParagraphBlock | HeadingBlock | TableBlock;

export type ExtractedQuoteDocument = {
  quoteVersionId: string;
  blocks: readonly DocumentBlock[];
};

function numberedLocation(label: string, value: number): string {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(label + " must be a positive integer.");
  }
  return label + " " + value;
}

export function formatSourceLocation(source: SourceLocation): string {
  const container = source.format === "pdf"
    ? numberedLocation("PDF page", source.pageNumber)
    : numberedLocation("DOCX section", source.sectionNumber);

  if (source.kind === "paragraph") {
    return source.paragraphNumber === undefined
      ? container
      : container + ", " + numberedLocation("paragraph", source.paragraphNumber);
  }

  const table = container + ", " + numberedLocation("table", source.tableNumber);
  return source.kind === "table_row"
    ? table + ", " + numberedLocation("row", source.rowNumber)
    : table;
}
