import type { DocumentBlock, ExtractedTableRow, ExtractedText } from "./blocks.ts";

function cleanText(originalText: string): string {
  return originalText
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function cleanTableRow(row: ExtractedTableRow): ExtractedTableRow {
  const cells = row.cells.map((cell): ExtractedText => ({
    ...cell,
    cleanedText: cleanText(cell.originalText),
  }));

  return { ...row, cells };
}

export function cleanDocumentBlocks(blocks: readonly DocumentBlock[]): DocumentBlock[] {
  return blocks.map((block) => {
    if (block.kind !== "table") {
      return { ...block, cleanedText: cleanText(block.originalText) };
    }

    return {
      ...block,
      headers: block.headers.map(cleanTableRow),
      rows: block.rows.map(cleanTableRow),
    };
  });
}
