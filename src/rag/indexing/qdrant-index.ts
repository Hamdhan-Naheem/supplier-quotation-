import { denseEmbeddingConfig } from "../embeddings/openai-embeddings.ts";
import { createQdrantCollectionRequest, QdrantIndexError, type QdrantOptions } from "../qdrant-client.ts";

export { QdrantIndexError } from "../qdrant-client.ts";
type CollectionInfo = {
  status?: unknown;
  result?: { config?: { params?: { vectors?: { dense?: { size?: number; distance?: string } } } } };
};

export type DensePoint = {
  id: string;
  vector: { dense: number[] };
  payload: Record<string, unknown>;
};

export function createQdrantIndex(options: QdrantOptions = {}) {
  const call = createQdrantCollectionRequest(options);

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
