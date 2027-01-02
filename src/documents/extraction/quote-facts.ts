import type { ExtractedQuoteDocument, ExtractedTableRow, ExtractedText, TableBlock } from "../parsing/blocks.ts";

type FactField = "ram" | "warranty" | "quantity" | "unit_price" | "total_price" | "quoted_price";
type EvidenceStatus = "supported" | "ambiguous" | "conflicting";

type NormalizedValue = { value: number | string; unit: string | null; currency: string | null };

type ProductColumn = { field: FactField; index: number; currency: string | null };

type PreparedFact = {
  field: FactField;
  rawText: string;
  normalized: NormalizedValue | null;
  evidenceStatus: EvidenceStatus;
  source: ExtractedTableRow["source"] & { columnNumber: number };
};

export type PreparedLineItem = {
  blockPosition: number;
  source: ExtractedTableRow["source"];
  modelName: string;
  facts: PreparedFact[];
};

const modelHeaders = ["model", "model no", "model number", "product", "description", "sku", "item"];
const factFields = new Map<string, FactField>([
  ["ram", "ram"],
  ["memory", "ram"],
  ["ram (gb)", "ram"],
  ["warranty", "warranty"],
  ["warranty period", "warranty"],
  ["qty", "quantity"],
  ["quantity", "quantity"],
  ["unit price", "unit_price"],
  ["unit cost", "unit_price"],
  ["total price", "total_price"],
  ["total amount", "total_price"],
  ["total", "total_price"],
  ["amount", "quoted_price"],
  ["price", "quoted_price"],
]);
const currencies = new Set(Intl.supportedValuesOf("currency"));

export function readCellText(cell: ExtractedText): string {
  return (cell.cleanedText ?? cell.originalText).trim().replace(/\s+/g, " ");
}

function factColumn(header: string, index: number): ProductColumn | null {
  const match = header.match(/^(.*?)\s+\(([a-z]{3})\)$/);
  const currencyCode = match?.[2].toUpperCase();
  const currency = currencyCode && currencies.has(currencyCode) ? currencyCode : null;
  const label = currency && match ? match[1] : header;
  const field = factFields.get(label);
  return field ? { field, index, currency } : null;
}

function integerValue(text: string, unit: string, multiplier = 1): NormalizedValue | null {
  const value = Number(text) * multiplier;
  return Number.isSafeInteger(value) ? { value, unit, currency: null } : null;
}

function normalizePrice(text: string, headerCurrency: string | null): NormalizedValue | null {
  const match = text.match(/^(?:([A-Z]{3})\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s*([A-Z]{3}))?$/i);
  if (!match) return null;

  const [, prefix, whole, fraction, suffix] = match;
  const statedCurrencies = [prefix, suffix, headerCurrency].filter((code) => code != null);
  const currency = statedCurrencies[0]?.toUpperCase();
  if (!currency || !currencies.has(currency) || statedCurrencies.some((code) => code.toUpperCase() !== currency)) {
    return null;
  }

  const digits = whole.replace(/,/g, "").replace(/^0+(?=\d)/, "");
  const decimals = fraction?.replace(/0+$/, "");
  return { value: decimals ? digits + "." + decimals : digits, unit: null, currency };
}

function normalizeFact(text: string, column: ProductColumn): NormalizedValue | null {
  switch (column.field) {
    case "ram": {
      const match = text.match(/^(\d+)\s*GB(?:\s+(?:LP)?DDR[3-5]X?)?$/i);
      return match ? integerValue(match[1], "GB") : null;
    }
    case "warranty": {
      const match = text.match(/^(\d+)\s*(years?|yrs?|months?|mos?)$/i);
      return match ? integerValue(match[1], "month", /^y/i.test(match[2]) ? 12 : 1) : null;
    }
    case "quantity": {
      const match = text.match(/^(\d+)(?:\s*(?:units?|pcs?|pieces?))?$/i);
      return match ? integerValue(match[1], "unit") : null;
    }
    default:
      return normalizePrice(text, column.currency);
  }
}

function prepareFacts(row: ExtractedTableRow, columns: readonly ProductColumn[]): PreparedFact[] {
  const facts: PreparedFact[] = [];
  const fieldValues = new Map<FactField, Set<string>>();

  for (const column of columns) {
    const cell = row.cells[column.index];
    if (!cell) continue;
    const text = readCellText(cell);
    if (!text) continue;

    const normalized = normalizeFact(text, column);
    facts.push({
      field: column.field,
      rawText: cell.originalText,
      normalized,
      evidenceStatus: normalized ? "supported" : "ambiguous",
      source: { ...row.source, columnNumber: column.index + 1 },
    });

    if (normalized) {
      const values = fieldValues.get(column.field) ?? new Set<string>();
      values.add(JSON.stringify(normalized));
      fieldValues.set(column.field, values);
    }
  }

  for (const fact of facts) {
    if (fact.normalized && (fieldValues.get(fact.field)?.size ?? 0) > 1) {
      fact.evidenceStatus = "conflicting";
    }
  }
  return facts;
}

function normalizeHeader(header: string): string {
  return header.toLowerCase().replace(/\./g, "");
}

export function readProductTable(table: TableBlock): {
  headers: string[];
  rows: { row: ExtractedTableRow; modelName: string }[];
} | null {
  if (table.headers.length !== 1 || table.headers[0].readability !== "readable") return null;

  const headers = table.headers[0].cells.map(readCellText);
  const normalizedHeaders = headers.map(normalizeHeader);
  const modelColumns = modelHeaders.flatMap((header) => {
    const index = normalizedHeaders.indexOf(header);
    return index === -1 ? [] : [index];
  });
  if (modelColumns.length === 0) return null;

  const rows: { row: ExtractedTableRow; modelName: string }[] = [];
  for (const row of table.rows) {
    if (row.readability !== "readable" || row.cells.length !== headers.length) continue;
    const modelName = modelColumns.map((index) => readCellText(row.cells[index])).find(Boolean);
    if (!modelName || /^(?:sub\s*total|grand total|total|notes?|tax|vat|discount|shipping|delivery)\s*:?$/i.test(modelName)) {
      continue;
    }
    rows.push({ row, modelName });
  }
  return { headers, rows };
}

function prepareTable(table: TableBlock, blockPosition: number): PreparedLineItem[] {
  const products = readProductTable(table);
  if (!products) return [];

  const columns = products.headers.map(normalizeHeader).map(factColumn).filter((column) => column !== null);
  if (columns.length === 0) return [];

  return products.rows.map(({ row, modelName }) => ({
    blockPosition,
    source: row.source,
    modelName,
    facts: prepareFacts(row, columns),
  }));
}

export function prepareQuoteLineItems(document: ExtractedQuoteDocument): PreparedLineItem[] {
  return document.blocks.flatMap((block, index) => block.kind === "table" ? prepareTable(block, index + 1) : []);
}
