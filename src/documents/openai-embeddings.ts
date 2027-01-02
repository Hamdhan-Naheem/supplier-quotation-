import OpenAI from "openai";

export const denseEmbeddingConfig = Object.freeze({
  model: "text-embedding-3-small",
  dimensions: 1_536,
  version: 1,
});

const batchSize = 16;
const deadlineMs = 10_000;

type EmbeddingOptions = {
  readApiKey?: () => string | undefined;
  request?: typeof fetch;
};

async function embedTexts(
  texts: readonly string[],
  { readApiKey = () => process.env.OPENAI_API_KEY, request = fetch }: EmbeddingOptions,
): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (texts.some((text) => !text.trim())) {
    throw new RangeError("Dense embeddings require non-blank text.");
  }

  const apiKey = readApiKey()?.trim();
  if (!apiKey) throw new Error("Set OPENAI_API_KEY for dense embeddings.");

  const openai = new OpenAI({
    apiKey,
    baseURL: "https://api.openai.com/v1",
    maxRetries: 0,
    timeout: deadlineMs,
    logLevel: "off",
    fetch: request,
    fetchOptions: { redirect: "error" },
  });
  const { model, dimensions } = denseEmbeddingConfig;
  const vectors: number[][] = [];

  for (let offset = 0; offset < texts.length; offset += batchSize) {
    const input = texts.slice(offset, offset + batchSize);
    const response = await openai.embeddings.create(
      { input, model, dimensions, encoding_format: "float" },
      { signal: AbortSignal.timeout(deadlineMs) },
    );

    if (response?.model !== model || !Array.isArray(response.data) || response.data.length !== input.length) {
      throw new Error("OpenAI returned an unexpected embedding model or result count.");
    }

    const ordered: number[][] = [];
    for (const item of response.data) {
      const index = item?.index;
      const vector = item?.embedding;
      if (!Number.isInteger(index) || index < 0 || index >= input.length || ordered[index] !== undefined) {
        throw new Error("OpenAI returned an invalid embedding index.");
      }
      if (!Array.isArray(vector) || vector.length !== dimensions || !vector.every(Number.isFinite) ||
          !vector.some((coordinate) => coordinate !== 0)) {
        throw new Error("OpenAI returned an invalid embedding vector.");
      }
      ordered[index] = vector;
    }
    vectors.push(...ordered);
  }

  return vectors;
}

export async function embedQuoteChunks(
  chunks: readonly { id: string; text: string }[],
  options: EmbeddingOptions = {},
) {
  const vectors = await embedTexts(chunks.map(({ text }) => text), options);
  return {
    config: denseEmbeddingConfig,
    embeddings: chunks.map(({ id }, index) => ({ chunkId: id, vector: vectors[index] })),
  };
}

export async function embedQuoteQuery(text: string, options: EmbeddingOptions = {}) {
  const [vector] = await embedTexts([text], options);
  return { config: denseEmbeddingConfig, vector };
}
