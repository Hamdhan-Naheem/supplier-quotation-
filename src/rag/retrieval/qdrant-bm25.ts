import { isUuid } from "../../auth/organization-access.ts";
import { createQdrantCollectionRequest, QdrantIndexError, type QdrantOptions } from "../qdrant-client.ts";

const scopeIndexes = {
  organization_id: "uuid",
  purchase_request_id: "uuid",
  quote_version_id: "uuid",
  generation: "integer",
} as const;
const textIndex = { type: "text", tokenizer: "word", lowercase: true, scoring: { type: "bm25" } };

type PayloadIndex = { data_type?: string; params?: Record<string, unknown> };

export type Bm25Scope = {
  organizationId: string;
  purchaseRequestId: string;
  versions: readonly { quoteVersionId: string; generation: number }[];
};

function hasBm25Scoring(index: PayloadIndex | undefined) {
  const scoring = index?.params?.scoring;
  return scoring === true || (typeof scoring === "object" && scoring !== null && "type" in scoring && scoring.type === "bm25");
}

function match(key: string, value: string | number) {
  return { key, match: { value } };
}

export function createQdrantBm25(options: QdrantOptions = {}) {
  const call = createQdrantCollectionRequest(options);

  async function readPayloadIndexes() {
    const response = await call("GET", "");
    if (!response.ok) throw new QdrantIndexError(`Reading Qdrant payload indexes failed (HTTP ${response.status}).`);
    const info = await response.json() as { status?: unknown; result?: { payload_schema?: Record<string, PayloadIndex> } };
    if (info?.status !== "ok" || !info.result) throw new QdrantIndexError("Qdrant returned invalid collection information.");
    return info.result.payload_schema ?? {};
  }

  async function putIndex(fieldName: string, fieldSchema: string | object) {
    const response = await call("PUT", "/index?wait=true", { field_name: fieldName, field_schema: fieldSchema });
    if (!response.ok) throw new QdrantIndexError(`Creating Qdrant payload index ${fieldName} failed (HTTP ${response.status}).`);
    const result = await response.json() as { status?: unknown; result?: { status?: unknown } };
    if (result?.status !== "ok" || result.result?.status !== "completed") {
      throw new QdrantIndexError(`Qdrant did not confirm that payload index ${fieldName} completed.`);
    }
  }

  async function ensureIndexes() {
    const existing = await readPayloadIndexes();
    for (const [field, expected] of Object.entries(scopeIndexes)) {
      const actual = existing[field]?.data_type;
      if (actual === expected || (expected === "uuid" && actual === "keyword")) continue;
      if (actual) throw new QdrantIndexError(`Qdrant payload index ${field} has an incompatible field type.`);
      await putIndex(field, expected);
    }
    if (existing.text?.data_type && existing.text.data_type !== "text") {
      throw new QdrantIndexError("The Qdrant text payload has an incompatible field type.");
    }
    if (hasBm25Scoring(existing.text)) return;

    await putIndex("text", { ...textIndex, ...existing.text?.params, type: "text", scoring: textIndex.scoring });
    if (!hasBm25Scoring((await readPayloadIndexes()).text)) {
      throw new QdrantIndexError("Qdrant did not enable BM25 scoring. Check that the cluster runs Qdrant 1.20 or later.");
    }
  }

  async function search(text: string, scope: Bm25Scope, limit: number) {
    if (scope.versions.length === 0) return [];
    const response = await call("POST", "/points/query", {
      query: { text },
      using: "text",
      filter: {
        must: [
          match("organization_id", scope.organizationId),
          match("purchase_request_id", scope.purchaseRequestId),
          { should: scope.versions.map(({ quoteVersionId, generation }) => ({
            must: [match("quote_version_id", quoteVersionId), match("generation", generation)],
          })) },
        ],
      },
      limit,
      with_payload: ["content_hash"],
      with_vector: false,
    });
    if (!response.ok) throw new QdrantIndexError(`Qdrant BM25 search failed (HTTP ${response.status}).`);
    const result = await response.json() as {
      status?: unknown;
      result?: { points?: { id: unknown; score: number; payload?: { content_hash?: unknown } }[] };
    };
    if (result?.status !== "ok" || !Array.isArray(result.result?.points)) {
      throw new QdrantIndexError("Qdrant returned invalid BM25 search results.");
    }
    return result.result.points.flatMap((point) => {
      if (typeof point?.id !== "string" || !isUuid(point.id) || !Number.isFinite(point.score) ||
          typeof point.payload?.content_hash !== "string") return [];
      return [{ chunkId: point.id.toLowerCase(), score: point.score, contentHash: point.payload.content_hash }];
    });
  }

  return { ensureIndexes, search };
}
