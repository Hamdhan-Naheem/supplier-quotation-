import mammoth from "mammoth";
import { defaultTreeAdapter, parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { cleanDocumentBlocks } from "./cleaning.ts";
import type {
  DocumentBlock,
  ExtractedQuoteDocument,
  ExtractedTableRow,
  HeadingBlock,
  TableBlock,
  TableSourceLocation,
  TextSourceLocation,
} from "./blocks.ts";

type HtmlNode = DefaultTreeAdapterTypes.ChildNode;
type HtmlElement = DefaultTreeAdapterTypes.Element;

type DocxExtractionIssue = {
  code: "DOCX_CONVERSION_NOTICE" | "DOCX_IMAGES_PRESENT" | "DOCX_NO_TEXT" | "DOCX_TABLE_LAYOUT";
  message: string;
  source?: TableSourceLocation;
};

type DocxExtraction = ExtractedQuoteDocument & {
  issues: readonly DocxExtractionIssue[];
};

const headingLevels = new Map<string, NonNullable<HeadingBlock["level"]>>([
  ["h1", 1], ["h2", 2], ["h3", 3], ["h4", 4], ["h5", 5], ["h6", 6],
]);
const ignoredTags = new Set(["img", "script", "style", "template"]);
const inlineTags = new Set(["a", "b", "br", "code", "del", "em", "i", "s", "span", "strong", "sub", "sup", "u"]);

function readText(node: HtmlNode): string {
  if (defaultTreeAdapter.isTextNode(node)) {
    return node.value;
  }
  if (!defaultTreeAdapter.isElementNode(node) || ignoredTags.has(node.tagName) || node.tagName === "table") {
    return "";
  }
  if (node.tagName === "br") {
    return "\n";
  }
  const text = node.childNodes.map(readText).join("");
  return node.tagName === "p" || node.tagName === "li" ? text + "\n" : text;
}

function nestedTables(nodes: readonly HtmlNode[]): HtmlElement[] {
  return nodes.flatMap((node) => {
    if (!defaultTreeAdapter.isElementNode(node) || ignoredTags.has(node.tagName)) {
      return [];
    }
    return node.tagName === "table" ? [node] : nestedTables(node.childNodes);
  });
}

function tableRows(table: HtmlElement): Array<{ row: HtmlElement; header: boolean }> {
  return table.childNodes.filter(defaultTreeAdapter.isElementNode).flatMap((element) => {
    if (element.tagName === "tr") {
      return [{ row: element, header: false }];
    }
    if (element.tagName === "thead" || element.tagName === "tbody" || element.tagName === "tfoot") {
      return element.childNodes.filter(defaultTreeAdapter.isElementNode)
        .filter((row) => row.tagName === "tr")
        .map((row) => ({ row, header: element.tagName === "thead" }));
    }
    return [];
  });
}

function span(cell: HtmlElement, attribute: "colspan" | "rowspan", remainingRows: number): number {
  const count = Number(cell.attrs.find((attr) => attr.name === attribute)?.value ?? "1");
  if (attribute === "rowspan" && count === 0) {
    return remainingRows;
  }
  return Number.isSafeInteger(count) && count > 0 ? count : 1;
}

function readTable(table: HtmlElement, source: TableSourceLocation) {
  const rows = tableRows(table);
  const shapes = rows.map(({ row, header }, index) => {
    const elements = row.childNodes.filter(defaultTreeAdapter.isElementNode)
      .filter((cell) => cell.tagName === "td" || cell.tagName === "th");
    const cells = elements.map((cell) => ({
      originalText: cell.childNodes.map(readText).join("").replace(/\n$/, ""),
      columns: span(cell, "colspan", rows.length - index),
      rows: span(cell, "rowspan", rows.length - index),
      nested: nestedTables(cell.childNodes),
    }));
    return {
      cells,
      header: header || (elements.length > 0 && elements.every((cell) => cell.tagName === "th")),
      width: cells.reduce((width, cell) => width + cell.columns, 0),
    };
  });
  const width = shapes.reduce((max, shape) => Math.max(max, shape.width), 0);
  const headers: ExtractedTableRow[] = [];
  const body: ExtractedTableRow[] = [];
  const nested: HtmlElement[] = [];
  let coveredThrough = 0;

  for (const [index, shape] of shapes.entries()) {
    const rowNumber = index + 1;
    const covered = rowNumber <= coveredThrough;
    const rowsCovered = shape.cells.reduce((max, cell) => Math.max(max, cell.rows), 1);
    coveredThrough = Math.max(coveredThrough, rowNumber + rowsCovered - 1);
    const specialLayout = shape.cells.some((cell) => cell.columns > 1 || cell.rows > 1 || cell.nested.length > 0);
    const readable = shape.width > 0 && shape.width === width && !covered && !specialLayout;
    const row: ExtractedTableRow = {
      source: { ...source, kind: "table_row", rowNumber },
      readability: readable ? "readable" : "unreadable",
      cells: shape.cells.map(({ originalText }) => ({ originalText })),
    };

    (shape.header ? headers : body).push(row);
    for (const cell of shape.cells) {
      nested.push(...cell.nested);
    }
  }

  const block: TableBlock = { kind: "table", source, headers, rows: body };
  return { block, nested };
}

export async function extractQuoteDocx(quoteVersionId: string, bytes: Uint8Array): Promise<DocxExtraction> {
  let hasImages = false;
  const conversion = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) }, {
    externalFileAccess: false,
    includeEmbeddedStyleMap: false,
    ignoreEmptyParagraphs: false,
    convertImage: mammoth.images.imgElement(async () => {
      hasImages = true;
      return { src: "" };
    }),
  });

  const fragment = parseFragment(conversion.value);
  const blocks: DocumentBlock[] = [];
  const issues: DocxExtractionIssue[] = [];
  let sectionNumber = 1;
  let paragraphNumber = 0;
  let tableNumber = 0;
  let sectionHasContent = false;

  function addText(originalText: string, level?: HeadingBlock["level"]) {
    const hasText = Boolean(originalText.trim());
    if (level !== undefined && hasText && sectionHasContent) {
      sectionNumber++;
      paragraphNumber = 0;
    }
    const source: TextSourceLocation = { format: "docx", kind: "paragraph", sectionNumber, paragraphNumber: ++paragraphNumber };
    if (!hasText) {
      return;
    }
    sectionHasContent = true;
    blocks.push(level === undefined
      ? { kind: "paragraph", source, originalText }
      : { kind: "heading", level, source, originalText });
  }

  function addTable(element: HtmlElement) {
    const source = { kind: "table", format: "docx", sectionNumber, tableNumber: ++tableNumber } as const;
    const { block, nested } = readTable(element, source);
    sectionHasContent = true;
    blocks.push(block);
    if ([...block.headers, ...block.rows].some((row) => row.readability === "unreadable")) {
      issues.push({
        code: "DOCX_TABLE_LAYOUT",
        message: "One or more rows have merged cells, nested tables, or inconsistent columns.",
        source,
      });
    }
    for (const child of nested) {
      addTable(child);
    }
  }

  function visit(nodes: readonly HtmlNode[]) {
    let inlineText = "";
    function flushInline() {
      if (inlineText.trim()) {
        addText(inlineText);
      }
      inlineText = "";
    }

    for (const node of nodes) {
      if (!defaultTreeAdapter.isElementNode(node) || inlineTags.has(node.tagName)) {
        inlineText += readText(node);
        continue;
      }
      if (ignoredTags.has(node.tagName)) {
        continue;
      }

      flushInline();
      const level = headingLevels.get(node.tagName);
      if (node.tagName === "p" || level !== undefined) {
        addText(node.childNodes.map(readText).join(""), level);
      } else if (node.tagName === "table") {
        addTable(node);
      } else {
        visit(node.childNodes);
      }
    }
    flushInline();
  }

  visit(fragment.childNodes);
  if (conversion.messages.length > 0) {
    issues.push({ code: "DOCX_CONVERSION_NOTICE", message: "Word conversion reported an issue. Review the extracted content." });
  }
  if (hasImages) {
    issues.push({ code: "DOCX_IMAGES_PRESENT", message: "The Word document contains images that may hold quotation details." });
  }
  const hasText = blocks.some((block) => block.kind === "table"
    ? [...block.headers, ...block.rows].some((row) => row.cells.some((cell) => cell.originalText.trim()))
    : block.originalText.trim());
  if (!hasText) {
    issues.push({ code: "DOCX_NO_TEXT", message: "No extractable text was found in this Word document." });
  }

  return { quoteVersionId, blocks: cleanDocumentBlocks(blocks), issues };
}
