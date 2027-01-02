import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtractedQuoteDocument, ExtractedTableRow } from "../parsing/blocks.ts";
import { modelFactLimits, requestModelFactProposals, validateModelFactProposals } from "./model-facts.ts";
import { requestOpenAIQuoteFactProposals } from "./openai-fact-proposer.ts";
import { prepareQuoteLineItems } from "./quote-facts.ts";

const quoteVersionId = "4eeaae6e-ec34-4ddd-9428-5127ee4c71c4";
const modelName = "ThinkPad T14";
const evidence = "The ThinkPad T14 includes a three-year warranty and 16 GB of DDR5 RAM.";
const warrantyProposal = { sourceId: "p2", evidence, field: "warranty", value: 36, unit: "month" };
const ramProposal = { sourceId: "p2", evidence, field: "ram", value: 16, unit: "GB" };

function quotation(
  paragraphs: readonly string[] = [evidence],
  products: readonly string[][] = [[modelName, "", ""]],
): ExtractedQuoteDocument {
  const table = { kind: "table", format: "pdf", pageNumber: 1, tableNumber: 1 } as const;
  function row(rowNumber: number, values: string[]): ExtractedTableRow {
    return {
      source: { ...table, kind: "table_row", rowNumber },
      readability: "readable",
      cells: values.map((originalText) => ({ originalText })),
    };
  }
  return {
    quoteVersionId,
    blocks: [
      {
        kind: "table",
        source: table,
        headers: [row(1, ["Model", "RAM", "Warranty"])],
        rows: products.map((values, index) => row(index + 2, values)),
      },
      ...paragraphs.map((originalText, index) => ({
        kind: "paragraph" as const,
        source: { kind: "paragraph" as const, format: "pdf" as const, pageNumber: 2, paragraphNumber: index + 1 },
        originalText,
      })),
    ],
  };
}

test("T20 skips the model when the table already has evidence for the fields", async () => {
  const document = quotation([evidence], [[modelName, "16 GB DDR5", "1 year"]]);
  assert.deepEqual(await requestModelFactProposals(document, async () => {
    assert.fail("No provider call should be made.");
  }), { status: "skipped", output: null });
});

test("T20 normalizes verified prose and retains the exact paragraph source", async () => {
  const document = quotation();
  const result = await requestModelFactProposals(document, async (passages) => {
    assert.deepEqual(passages, [{ sourceId: "p2", text: evidence, fields: ["ram", "warranty"] }]);
    return { proposals: [warrantyProposal, ramProposal, warrantyProposal] };
  });
  assert.equal(result.status, "completed");

  const facts = validateModelFactProposals(document, prepareQuoteLineItems(document), result.output);
  assert.deepEqual(facts.map(({ field, normalized, rawText, blockPosition, itemIndex, source }) => ({
    field, normalized, rawText, blockPosition, itemIndex, source,
  })), [
    {
      field: "ram",
      normalized: { value: 16, unit: "GB", currency: null },
      rawText: evidence,
      blockPosition: 2,
      itemIndex: 0,
      source: document.blocks[1].source,
    },
    {
      field: "warranty",
      normalized: { value: 36, unit: "month", currency: null },
      rawText: evidence,
      blockPosition: 2,
      itemIndex: 0,
      source: document.blocks[1].source,
    },
  ]);
});

test("T20 rejects unknown sources, invented claims, incorrect units, and partial evidence", () => {
  const document = quotation();
  const output = {
    proposals: [
      { ...warrantyProposal, sourceId: "p99" },
      { ...warrantyProposal, value: 60 },
      { ...warrantyProposal, unit: "GB" },
      { ...warrantyProposal, field: "on_site_service", value: 1 },
      { ...warrantyProposal, evidence: "a three-year warranty" },
      { ...warrantyProposal, evidence: "The ThinkPad T14 includes a three-year on-site warranty." },
    ],
  };
  assert.deepEqual(validateModelFactProposals(document, prepareQuoteLineItems(document), output), []);
});

test("T20 skips conditional passages, competing sources, and indistinguishable configurations", async () => {
  const documents = [
    quotation(["The ThinkPad T14 includes a three-year warranty if an upgrade is purchased."]),
    quotation([
      "The ThinkPad T14 includes a three-year warranty.",
      "The ThinkPad T14 includes a one-year warranty.",
    ]),
    quotation([evidence], [[modelName, "", ""], [modelName, "", ""]]),
  ];
  for (const document of documents) {
    const result = await requestModelFactProposals(document, async () => {
      assert.fail("An ambiguous scope should not be sent to the provider.");
    });
    assert.equal(result.status, "skipped");
  }
});

test("T20 rejects a proposed value contradicted elsewhere in the same paragraph", () => {
  const first = "The ThinkPad T14 includes a three-year warranty.";
  const document = quotation([first + " The ThinkPad T14 includes a one-year warranty."]);
  const output = { proposals: [{ ...warrantyProposal, evidence: first }] };
  assert.deepEqual(validateModelFactProposals(document, prepareQuoteLineItems(document), output), []);
});

test("T20 bounds the passage count and size before calling the provider", async () => {
  const names = Array.from({ length: 8 }, (_, index) => "Notebook-" + (index + 10));
  const document = quotation(
    [
      "Oversize includes a three-year warranty. " + "Details ".repeat(60),
      ...names.map((name) => name + " includes a three-year warranty."),
    ],
    [["Oversize", "", ""], ...names.map((name) => [name, "", ""])],
  );
  const result = await requestModelFactProposals(document, async (passages) => {
    assert.equal(passages.length, modelFactLimits.passages);
    assert.equal(passages[0].sourceId, "p3");
    assert.ok(passages.every(({ text }) => Buffer.byteLength(text, "utf8") <= modelFactLimits.passageBytes));
    return { proposals: [] };
  });
  assert.equal(result.status, "completed");
});

test("T20 sends one capped structured request using a mocked OpenAI transport", async () => {
  let requests = 0;
  const output = { proposals: [warrantyProposal] };
  const result = await requestOpenAIQuoteFactProposals(quotation(), {
    readApiKey: () => "mock-key-for-test",
    request: async (url, init) => {
      requests++;
      assert.equal(url instanceof Request ? url.url : String(url), "https://api.openai.com/v1/responses");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer mock-key-for-test");
      assert.ok(init?.signal);
      assert.equal(typeof init.body, "string");
      const request = JSON.parse(String(init.body));
      assert.equal(request.store, false);
      assert.equal(request.max_output_tokens, 512);
      assert.equal(request.reasoning.effort, "none");
      assert.equal(request.text.format.strict, true);
      assert.deepEqual(JSON.parse(request.input), [{ sourceId: "p2", text: evidence, fields: ["ram", "warranty"] }]);
      return Response.json({
        object: "response",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(output) }] }],
      });
    },
  });
  assert.deepEqual(result, { status: "completed", output });
  assert.equal(requests, 1);
});

test("T20 handles a missing key, provider errors, and incomplete output without retrying", async () => {
  const missingKey = await requestOpenAIQuoteFactProposals(quotation(), {
    readApiKey: () => undefined,
    request: async () => assert.fail("An API key is required before requesting OpenAI."),
  });
  assert.deepEqual(missingKey, { status: "unavailable", output: null });

  for (const response of [
    new Response(null, { status: 429 }),
    Response.json({ object: "response", status: "incomplete", output: [] }),
    Response.json({
      object: "response",
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "Mock refusal" }] }],
    }),
  ]) {
    let requests = 0;
    const result = await requestOpenAIQuoteFactProposals(quotation(), {
      readApiKey: () => "mock-key-for-test",
      request: async () => {
        requests++;
        return response;
      },
    });
    assert.deepEqual(result, { status: "unavailable", output: null });
    assert.equal(requests, 1);
  }
});
