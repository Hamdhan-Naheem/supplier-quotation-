import type { ExtractedQuoteDocument, TextSourceLocation } from "../parsing/blocks.ts";
import { prepareQuoteLineItems, type PreparedLineItem } from "./quote-facts.ts";

const fields = ["ram", "warranty"] as const;
type Field = (typeof fields)[number];
type Unit = "GB" | "month";

export const modelFactLimits = { passages: 6, passageBytes: 400 } as const;
const ambiguousTerms = /\b(?:not|no|unless|if|subject to|up to|optional|additional|extra|excluding|except|separately|upgrade|or|terms apply)\b/i;
const fieldTerms: Record<Field, RegExp> = { ram: /\b(?:ram|memory)\b/i, warranty: /\bwarranty\b/i };
const numberWords = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

export type ModelFactPassage = { sourceId: string; text: string; fields: readonly Field[] };
export type QuoteFactProposer = (passages: readonly ModelFactPassage[]) => Promise<unknown>;

type Candidate = ModelFactPassage & {
  itemIndex: number;
  blockPosition: number;
  source: TextSourceLocation;
  subject: RegExp;
};

type Claim = { field: Field; value: number; unit: Unit };
type Proposal = Claim & { sourceId: string; evidence: string };

type ValidatedModelFact = {
  itemIndex: number;
  blockPosition: number;
  field: Field;
  rawText: string;
  normalized: { value: number; unit: Unit; currency: null };
  evidenceStatus: "supported";
  source: TextSourceLocation;
};

function normalizeWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function selectCandidates(document: ExtractedQuoteDocument, items: readonly PreparedLineItem[]): Candidate[] {
  const targets = items.flatMap((item, itemIndex) => {
    const modelName = normalizeWhitespace(item.modelName);
    if (modelName.length > 120) return [];
    const name = modelName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [{
      itemIndex,
      subject: new RegExp("^(?:for )?(?:the )?" + name + "(?=[\\s,:])", "i"),
      mention: new RegExp("(?:^|[^\\p{L}\\p{N}])" + name + "(?=$|[^\\p{L}\\p{N}])", "iu"),
      fields: fields.filter((field) => !item.facts.some((fact) => fact.field === field)),
    }];
  });

  const candidates: Candidate[] = [];
  const mentions = new Map<string, number>();
  for (const [index, block] of document.blocks.entries()) {
    if (block.kind !== "paragraph") continue;

    const text = block.originalText.trim();
    const paragraph = normalizeWhitespace(text);
    const matching = targets.filter((target) => target.mention.test(paragraph));
    if (matching.length !== 1) continue;
    const [target] = matching;
    const mentionedFields = target.fields.filter((field) => fieldTerms[field].test(paragraph));
    for (const field of mentionedFields) {
      const key = target.itemIndex + ":" + field;
      mentions.set(key, (mentions.get(key) ?? 0) + 1);
    }

    if (mentionedFields.length === 0 || !target.subject.test(paragraph) ||
        ambiguousTerms.test(paragraph) || Buffer.byteLength(text, "utf8") > modelFactLimits.passageBytes) continue;

    candidates.push({
      sourceId: "p" + (index + 1),
      text,
      fields: mentionedFields,
      itemIndex: target.itemIndex,
      blockPosition: index + 1,
      source: block.source,
      subject: target.subject,
    });
  }

  return candidates
    .map((candidate) => ({
      ...candidate,
      fields: candidate.fields.filter((field) => mentions.get(candidate.itemIndex + ":" + field) === 1),
    }))
    .filter((candidate) => candidate.fields.length > 0)
    .slice(0, modelFactLimits.passages);
}

function positiveInteger(text: string): number | null {
  const value = /^\d+$/.test(text) ? Number(text) : numberWords.indexOf(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseClause(clause: string): Claim | null {
  const text = clause.replace(
    /^(?:(?:includes|comes with|ships with|has|features|is covered by|is supplied with|is equipped with)\s+)?(?:an?\s+|the\s+)?/,
    "",
  );
  const duration = text.match(/^(\d+|[a-z]+)[ -](years?|months?) (?:limited )?warranty$/)
    ?? text.match(/^warranty(?: period)? (?:is |of )?(\d+|[a-z]+)[ -](years?|months?)$/);
  if (duration) {
    const amount = positiveInteger(duration[1]);
    const months = (amount ?? 0) * (duration[2].startsWith("year") ? 12 : 1);
    return Number.isSafeInteger(months) && months > 0 ? { field: "warranty", value: months, unit: "month" } : null;
  }

  const memory = text.match(/^(\d+)\s*gb(?: of)?(?: (?:lp)?ddr[3-5]x?)? (?:ram|memory)$/)
    ?? text.match(/^(?:ram|memory)(?: capacity)? (?:is |of )?(\d+)\s*gb(?: (?:lp)?ddr[3-5]x?)?$/);
  const capacity = memory && positiveInteger(memory[1]);
  return capacity ? { field: "ram", value: capacity, unit: "GB" } : null;
}

function readEvidence(candidate: Candidate): { evidence: string; claim: Claim }[] {
  return candidate.text.split(/(?<=[.!?])\s+/).flatMap((evidence) => {
    const sentence = normalizeWhitespace(evidence);
    if (!candidate.subject.test(sentence)) return [];
    const body = sentence.replace(candidate.subject, "").replace(/^[\s,:]+|[.!]$/g, "").toLowerCase();
    const claims = body.split(/ and /).map(parseClause);
    if (claims.some((claim) => claim === null)) return [];
    return claims.flatMap((claim) => claim ? [{ evidence, claim }] : []);
  });
}

function readProposal(value: unknown): Proposal | null {
  if (typeof value !== "object" || value === null || Object.keys(value).length !== 5) return null;
  const { sourceId, evidence, field, value: amount, unit } = value as Partial<Proposal>;
  if (typeof sourceId !== "string" || typeof evidence !== "string" ||
      (field !== "ram" && field !== "warranty") || (unit !== "GB" && unit !== "month") ||
      typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0) return null;
  return { sourceId, evidence, field, value: amount, unit };
}

export async function requestModelFactProposals(
  document: ExtractedQuoteDocument,
  propose: QuoteFactProposer,
): Promise<{ status: "skipped" | "completed" | "unavailable"; output: unknown }> {
  const candidates = selectCandidates(document, prepareQuoteLineItems(document));
  if (candidates.length === 0) return { status: "skipped", output: null };

  try {
    const output = await propose(candidates.map(({ sourceId, text, fields }) => ({ sourceId, text, fields })));
    return { status: "completed", output };
  } catch {
    return { status: "unavailable", output: null };
  }
}

export function validateModelFactProposals(
  document: ExtractedQuoteDocument,
  items: readonly PreparedLineItem[],
  output: unknown,
): ValidatedModelFact[] {
  if (typeof output !== "object" || output === null || !("proposals" in output)) return [];
  const { proposals } = output;
  if (!Array.isArray(proposals) || proposals.length === 0 || proposals.length > modelFactLimits.passages) return [];

  const candidates = new Map(selectCandidates(document, items).map((candidate) => [candidate.sourceId, candidate]));
  const facts: ValidatedModelFact[] = [];
  for (const proposal of proposals.map(readProposal)) {
    if (!proposal) continue;
    const candidate = candidates.get(proposal.sourceId);
    if (!candidate?.fields.includes(proposal.field)) continue;

    const claims = readEvidence(candidate).filter(({ claim }) => claim.field === proposal.field);
    if (!claims.some(({ evidence }) => evidence === proposal.evidence) ||
        claims.some(({ claim }) => claim.value !== proposal.value || claim.unit !== proposal.unit)) continue;

    facts.push({
      itemIndex: candidate.itemIndex,
      blockPosition: candidate.blockPosition,
      field: proposal.field,
      rawText: proposal.evidence,
      normalized: { value: proposal.value, unit: proposal.unit, currency: null },
      evidenceStatus: "supported",
      source: candidate.source,
    });
  }

  facts.sort((left, right) => left.itemIndex - right.itemIndex ||
    left.field.localeCompare(right.field) || left.rawText.localeCompare(right.rawText));
  return facts.filter((fact, index) =>
    fact.itemIndex !== facts[index - 1]?.itemIndex || fact.field !== facts[index - 1]?.field
  );
}
