import { denseEmbeddingConfig } from "../embeddings/openai-embeddings.ts";

const defaultCollectionName = "quote_chunks_v1";
const deadlineMs = 15_000;

type QdrantOptions = { url?: string; apiKey?: string; collection?: string; request?: typeof fetch };
type CollectionInfo = {
  status?: unknown;
  result?: { config?: { params?: { vectors?: { dense?: { size?: number; distance?: string } } } } };
};

export type DensePoint = {
  id: string;
  vector: { dense: number[] };
  payload: Record<string, unknown>;
};

export class QdrantIndexError extends Error {}

export function createQdrantIndex({
  url = process.env.QDRANT_URL?.trim() || process.env.QDRANT_HOST?.trim(),
  apiKey = process.env.QDRANT_API_KEY,
  collection = process.env.QDRANT_COLLECTION?.trim() || defaultCollectionName,
  request = fetch,
}: QdrantOptions = {}) {
  if (!url?.trim()) throw new QdrantIndexError("Set QDRANT_URL or QDRANT_HOST for quote indexing.");
  if (!collection.trim() || [".", ".."].includes(collection.trim())) {
    throw new QdrantIndexError("Set a valid Qdrant collection name.");
  }

  let baseUrl: URL;
  try {
    const address = url.trim();
    baseUrl = new URL(address.includes("://") ? address : "https://" + address);
  } catch {
    throw new QdrantIndexError("Set a valid Qdrant server URL.");
  }
  if (!["https:", "http:"].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password ||
      baseUrl.search || baseUrl.hash) {
    throw new QdrantIndexError("Use an HTTP or HTTPS Qdrant server URL without credentials, query, or fragment.");
  }
  const key = apiKey?.trim();
  if (key && baseUrl.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(baseUrl.hostname)) {
    throw new QdrantIndexError("Use HTTPS for a remote Qdrant server with an API key.");
  }

  const collectionPath = baseUrl.href.replace(/\/+$/, "") + "/collections/" + encodeURIComponent(collection.trim());
  const headers = new Headers({ accept: "application/json" });
  if (key) headers.set("api-key", key);

  async function call(method: "GET" | "PUT", path: string, body?: object) {
    const requestHeaders = new Headers(headers);
    if (body) requestHeaders.set("content-type", "application/json");
    return request(collectionPath + path, {
      method,
      headers: requestHeaders,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(deadlineMs),
    });
  }

  async function ensureCollection() {
    let response = await call("GET", "");
    if (response.status === 404) {
      const created = await call("PUT", "", {
        vectors: { dense: { size: denseEmbeddingConfig.dimensions, distance: "Cosine" } },
      });
      // A second process can create the collection while this process is making its request.
      response = await call("GET", "");
      if (!response.ok && !created.ok) {
        throw new QdrantIndexError(`Qdrant collection creation failed (HTTP ${created.status}).`);
      }
    }
    if (!response.ok) throw new QdrantIndexError(`Reading the Qdrant collection failed (HTTP ${response.status}).`);

    const info = await response.json() as CollectionInfo;
    const dense = info?.result?.config?.params?.vectors?.dense;
    if (info?.status !== "ok" || dense?.size !== denseEmbeddingConfig.dimensions || dense.distance !== "Cosine") {
      throw new QdrantIndexError(`The Qdrant collection needs a named dense vector with ${denseEmbeddingConfig.dimensions} dimensions and Cosine distance.`);
    }
  }

  async function upsert(points: readonly DensePoint[]) {
    const response = await call("PUT", "/points?wait=true", { points });
    if (!response.ok) throw new QdrantIndexError(`Qdrant point upsert failed (HTTP ${response.status}).`);
    const result = await response.json() as { status?: unknown; result?: { status?: unknown } };
    if (result?.status !== "ok" || result.result?.status !== "completed") {
      throw new QdrantIndexError("Qdrant did not confirm that the point upsert completed.");
    }
  }

  return { ensureCollection, upsert };
}
