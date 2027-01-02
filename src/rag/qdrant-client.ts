const defaultCollectionName = "quote_chunks_v1";
const deadlineMs = 15_000;

export type QdrantOptions = { url?: string; apiKey?: string; collection?: string; request?: typeof fetch };

export class QdrantIndexError extends Error {}

export function createQdrantCollectionRequest({
  url = process.env.QDRANT_URL?.trim() || process.env.QDRANT_HOST?.trim(),
  apiKey = process.env.QDRANT_API_KEY,
  collection = process.env.QDRANT_COLLECTION?.trim() || defaultCollectionName,
  request = fetch,
}: QdrantOptions = {}) {
  if (!url?.trim()) throw new QdrantIndexError("Set QDRANT_URL or QDRANT_HOST for quotation search and indexing.");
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

  return (method: "GET" | "PUT" | "POST", path: string, body?: object) => {
    const requestHeaders = new Headers(headers);
    if (body) requestHeaders.set("content-type", "application/json");
    return request(collectionPath + path, {
      method,
      headers: requestHeaders,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(deadlineMs),
    });
  };
}
