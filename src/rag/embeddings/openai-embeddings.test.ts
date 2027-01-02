import assert from "node:assert/strict";
import { test } from "node:test";
import { denseEmbeddingConfig, embedQuoteChunks, embedQuoteQuery } from "./openai-embeddings.ts";

type EmbeddingRequest = {
  input: string[];
  model: string;
  dimensions: number;
  encoding_format: string;
};

function vector(firstCoordinate: number) {
  const coordinates = new Array<number>(denseEmbeddingConfig.dimensions).fill(0);
  coordinates[0] = firstCoordinate;
  return coordinates;
}

function mockOpenAI(reply: (body: EmbeddingRequest) => Response = ({ input, model }) => Response.json({
  object: "list",
  model,
  data: input.map((_, index) => ({ object: "embedding", index, embedding: vector(index + 1) })).reverse(),
  usage: { prompt_tokens: 10, total_tokens: 10 },
})) {
  const calls: EmbeddingRequest[] = [];
  const request: typeof fetch = async (url, init) => {
    assert.equal(String(url), "https://api.openai.com/v1/embeddings");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer embedding-test-key");
    const body: EmbeddingRequest = JSON.parse(String(init?.body));
    calls.push(body);
    return reply(body);
  };
  return { calls, options: { request, readApiKey: () => "embedding-test-key" } };
}

test("T24 uses the same model and dimensions for chunks and queries", async () => {
  const { calls, options } = mockOpenAI();
  const chunks = [
    { id: "row-1", text: "Model: Latitude 5450\nWarranty: 36 months" },
    { id: "terms-1", text: "Prices exclude tax." },
  ];
  const question = "Which laptop has three years of coverage?";
  const documents = await embedQuoteChunks(chunks, options);
  const query = await embedQuoteQuery(question, options);
  const config = { model: "text-embedding-3-small", dimensions: 1_536, version: 1 };
  assert.deepEqual(documents, {
    config,
    embeddings: [{ chunkId: "row-1", vector: vector(1) }, { chunkId: "terms-1", vector: vector(2) }],
  });
  assert.deepEqual(query, { config, vector: vector(1) });
  assert.deepEqual(calls, [chunks.map(({ text }) => text), [question]].map((input) => ({
    input, model: config.model, dimensions: config.dimensions, encoding_format: "float",
  })));
});

test("T24 splits a large chunk list into batches while preserving IDs and order", async () => {
  const { calls, options } = mockOpenAI();
  const chunks = Array.from({ length: 17 }, (_, index) => ({ id: "chunk-" + index, text: "Product " + index }));
  const result = await embedQuoteChunks(chunks, options);
  const texts = chunks.map(({ text }) => text);
  assert.deepEqual(calls.map(({ input }) => input), [texts.slice(0, 16), texts.slice(16)]);
  assert.deepEqual(result.embeddings, chunks.map(({ id }, index) => ({
    chunkId: id, vector: vector(index % 16 + 1),
  })));
});

test("T24 skips empty batches and rejects blank inputs before making a request", async () => {
  const readApiKey = () => assert.fail("Unexpected API key lookup");
  const options = { ...mockOpenAI().options, readApiKey };
  assert.deepEqual(await embedQuoteChunks([], options), { config: denseEmbeddingConfig, embeddings: [] });
  await assert.rejects(embedQuoteQuery(" \t", options), /non-blank text/);
  await assert.rejects(embedQuoteChunks([{ id: "blank", text: "\n" }], options), /non-blank text/);
});

test("T24 reports missing key configuration before making a request", async () => {
  const { calls, options } = mockOpenAI();
  await assert.rejects(embedQuoteQuery("What is the warranty?", { ...options, readApiKey: () => " " }), /OPENAI_API_KEY/);
  assert.equal(calls.length, 0);
});

test("T24 rejects the wrong model, missing vectors and invalid indices", async () => {
  const model = denseEmbeddingConfig.model;
  const valid = { index: 0, embedding: vector(1) };
  const cases = [
    { model: "different-model", data: [valid, { ...valid, index: 1 }], error: /model or result count/ },
    { model, data: [valid], error: /model or result count/ },
    { model, data: [valid, valid], error: /invalid embedding index/ },
    { model, data: [valid, { ...valid, index: 2 }], error: /invalid embedding index/ },
  ];
  for (const { model: responseModel, data, error } of cases) {
    const { options } = mockOpenAI(() => Response.json({ model: responseModel, data }));
    await assert.rejects(embedQuoteChunks([{ id: "a", text: "A" }, { id: "b", text: "B" }], options), error);
  }
});

test("T24 rejects vectors with the wrong dimensions or unusable coordinates", async () => {
  const model = denseEmbeddingConfig.model;
  for (const embedding of [[1], vector(0), vector(NaN)]) {
    const { options } = mockOpenAI(() => Response.json({ model, data: [{ index: 0, embedding }] }));
    await assert.rejects(embedQuoteQuery("What is the warranty?", options), /invalid embedding vector/);
  }
});

test("T24 surfaces a provider failure with a single request", async () => {
  const { calls, options } = mockOpenAI(() => Response.json({ error: { message: "Rate limit reached" } }, { status: 429 }));
  await assert.rejects(embedQuoteQuery("What is the warranty?", options), { status: 429 });
  assert.equal(calls.length, 1);
});
