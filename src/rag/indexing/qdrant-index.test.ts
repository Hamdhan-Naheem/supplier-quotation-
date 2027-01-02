import assert from "node:assert/strict";
import { test } from "node:test";
import { createQdrantIndex } from "./qdrant-index.ts";

function collectionInfo(size = 1536, distance = "Cosine") {
  return Response.json({ status: "ok", result: { config: { params: { vectors: { dense: { size, distance } } } } } });
}

test("T25 creates a missing collection and waits for the dense upsert to complete", async () => {
  const calls: { method?: string; path: string; body: unknown }[] = [];
  const index = createQdrantIndex({
    url: "qdrant.test",
    apiKey: "test-key",
    collection: "test-quote-chunks",
    request: async (url, init) => {
      const target = new URL(String(url));
      assert.equal(target.origin, "https://qdrant.test");
      assert.equal(new Headers(init?.headers).get("api-key"), "test-key");
      assert.equal(init?.redirect, "error");
      calls.push({ method: init?.method, path: target.pathname + target.search, body: init?.body && JSON.parse(String(init.body)) });
      if (calls.length === 1) return new Response(null, { status: 404 });
      if (calls.length === 2) return Response.json({ status: "ok", result: true });
      if (calls.length === 3) return collectionInfo();
      return Response.json({ status: "ok", result: { status: "completed" } });
    },
  });
  const point = { id: "b76b785f-1f63-47dd-909d-1e1d336b847a", vector: { dense: new Array<number>(1536).fill(0.25) }, payload: { text: "Warranty: 36 months" } };
  await index.ensureCollection();
  await index.upsert([point]);
  assert.deepEqual(calls, [
    { method: "GET", path: "/collections/test-quote-chunks", body: undefined },
    { method: "PUT", path: "/collections/test-quote-chunks", body: { vectors: { dense: { size: 1536, distance: "Cosine" } } } },
    { method: "GET", path: "/collections/test-quote-chunks", body: undefined },
    { method: "PUT", path: "/collections/test-quote-chunks/points?wait=true", body: { points: [point] } },
  ]);
});

test("T25 rechecks collection configuration after a concurrent create", async () => {
  const replies = [new Response(null, { status: 404 }), new Response(null, { status: 409 }), collectionInfo()];
  const index = createQdrantIndex({
    url: "https://qdrant.test", apiKey: "test-key", collection: "test-quote-chunks",
    request: async () => {
      const reply = replies.shift();
      assert.ok(reply);
      return reply;
    },
  });
  await index.ensureCollection();
  assert.equal(replies.length, 0);
});

test("T25 rejects an incompatible collection before making any Qdrant writes", async () => {
  const index = createQdrantIndex({
    url: "https://qdrant.test", apiKey: "test-key", collection: "test-quote-chunks",
    request: async (_url, init) => {
      assert.equal(init?.method, "GET");
      return collectionInfo(384);
    },
  });
  await assert.rejects(index.ensureCollection(), /named dense vector with 1536 dimensions/);
});

test("T25 rejects an upsert that only acknowledges receipt", async () => {
  const index = createQdrantIndex({
    url: "https://qdrant.test", apiKey: "test-key", collection: "test-quote-chunks",
    request: async () => Response.json({ status: "ok", result: { status: "acknowledged" } }),
  });
  const point = { id: "b76b785f-1f63-47dd-909d-1e1d336b847a", vector: { dense: new Array<number>(1536).fill(0.25) }, payload: {} };
  await assert.rejects(index.upsert([point]), /did not confirm/);
});
