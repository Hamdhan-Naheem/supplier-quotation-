import { isUuid } from "../../auth/organization-access.ts";
import { createPostgresPool } from "../../db/connection.ts";
import { createQdrantIndex, QdrantIndexError } from "./qdrant-index.ts";
import { indexQuoteDenseChunks, QuoteIndexingError } from "./quote-indexing.ts";

async function main() {
  const [quoteVersionId, ...rest] = process.argv.slice(2);
  if (!quoteVersionId || !isUuid(quoteVersionId) || rest.length !== 0) {
    throw new QuoteIndexingError("Usage: npm run index:quote -- <quote-version-uuid>");
  }

  const index = createQdrantIndex();
  const pool = createPostgresPool();
  try {
    const client = await pool.connect();
    try {
      const { generation, indexedCount } = await indexQuoteDenseChunks(client, quoteVersionId, { index });
      console.log(`Indexed ${indexedCount} pending chunks for generation ${generation}.`);
    } finally {
      client.release(true);
    }
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof QuoteIndexingError || error instanceof QdrantIndexError
    ? error.message
    : "Quote indexing failed. Check PostgreSQL, Qdrant, and OPENAI_API_KEY configuration.");
  process.exitCode = 1;
}
