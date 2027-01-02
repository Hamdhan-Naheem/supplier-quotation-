import assert from "node:assert/strict";
import { test } from "node:test";
import { createQdrantBm25 } from "./qdrant-bm25.ts";

const options = { url: "https://qdrant.test", apiKey: "test-key", collection: "quote_chunks_v1" };

test("T26 adds BM25 and payload scope indexes to the existing collection once", async () => {
  const schema: Record<string, object> = {};
  const writes: unknown[] = [];
  const bm25 = createQdrantBm25({
    ...options,
    request: async (url, init) => {
      assert.equal(new Headers(init?.headers).get("api-key"), "test-key");
      if (init?.method === "GET") {
        assert.equal(url, "https://qdrant.test/collections/quote_chunks_v1");
        return Response.json({ status: "ok", result: { payload_schema: schema } });
      }
      assert.equal(init?.method, "PUT");
      assert.equal(url, "https://qdrant.test/collections/quote_chunks_v1/index?wait=true");
      const body = JSON.parse(String(init?.body)) as { field_name: string; field_schema: string | { type: string } };
      const field = body.field_schema;
      schema[body.field_name] = typeof field === "string" ? { data_type: field } : { data_type: field.type, params: field };
      writes.push(body);
      return Response.json({ status: "ok", result: { status: "completed" } });
    },
  });
  await bm25.ensureIndexes();
  await bm25.ensureIndexes();
  assert.deepEqual(writes, [
    { field_name: "organization_id", field_schema: "uuid" },
    { field_name: "purchase_request_id", field_schema: "uuid" },
    { field_name: "quote_version_id", field_schema: "uuid" },
    { field_name: "generation", field_schema: "integer" },
    { field_name: "text", field_schema: { type: "text", tokenizer: "word", lowercase: true, scoring: { type: "bm25" } } },
  ]);
});

test("T26 requires the configured text index to report BM25 scoring", async () => {
  const bm25 = createQdrantBm25({
    ...options,
    request: async (_url, init) => init?.method === "GET"
      ? Response.json({ status: "ok", result: { payload_schema: {} } })
      : Response.json({ status: "ok", result: { status: "completed" } }),
  });
  await assert.rejects(bm25.ensureIndexes(), /did not enable BM25 scoring/);
});

test("T26 sends a BM25 text query with organization, request, and version-generation filters", async () => {
  const validId = "b76b785f-1f63-47dd-909d-1e1d336b847a";
  const versionA = "9a468b44-8b53-4666-9a35-0f4c36911edf";
  const versionB = "e9e8518b-2aaa-4a9b-a5cf-f97c181bed09";
  const bm25 = createQdrantBm25({
    ...options,
    request: async (url, init) => {
      assert.equal(init?.method, "POST");
      assert.equal(url, "https://qdrant.test/collections/quote_chunks_v1/points/query");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        query: { text: "ThinkPad T14" }, using: "text",
        filter: { must: [
          { key: "organization_id", match: { value: "organization" } },
          { key: "purchase_request_id", match: { value: "purchase-request" } },
          { should: [
            { must: [{ key: "quote_version_id", match: { value: versionA } }, { key: "generation", match: { value: 1 } }] },
            { must: [{ key: "quote_version_id", match: { value: versionB } }, { key: "generation", match: { value: 2 } }] },
          ] },
        ] },
        limit: 10, with_payload: ["content_hash"], with_vector: false,
      });
      return Response.json({ status: "ok", result: { points: [
        { id: validId, score: 1.25, payload: { content_hash: "stored-hash" } },
        { id: "unexpected-id", score: 10, payload: { content_hash: "unknown" } },
      ] } });
    },
  });
  assert.deepEqual(await bm25.search("ThinkPad T14", {
    organizationId: "organization", purchaseRequestId: "purchase-request",
    versions: [{ quoteVersionId: versionA, generation: 1 }, { quoteVersionId: versionB, generation: 2 }],
  }, 10), [{ chunkId: validId, score: 1.25, contentHash: "stored-hash" }]);
});
