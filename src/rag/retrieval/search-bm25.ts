import { readLocalActor } from "../../auth/organization-access.ts";
import { createPostgresPool } from "../../db/connection.ts";
import { QdrantIndexError } from "../qdrant-client.ts";
import { createQdrantBm25 } from "./qdrant-bm25.ts";
import { QuoteSearchError, searchQuoteBm25 } from "./quote-bm25-search.ts";

async function main() {
  const [organizationId, purchaseRequestId, versions, text, ...extra] = process.argv.slice(2);
  if (!organizationId || !purchaseRequestId || !versions || !text?.trim() || extra.length !== 0) {
    throw new QuoteSearchError('Usage: npm run search:bm25 -- <organization-id> <request-id> <version-id[,version-id]> "<keywords>"');
  }
  const actor = readLocalActor();
  if (!actor) throw new QuoteSearchError("Set NODE_ENV=development and a valid LOCAL_USER_ID for the local keyword search.");

  const bm25 = createQdrantBm25();
  const pool = createPostgresPool();
  try {
    const hits = await searchQuoteBm25(
      pool,
      actor,
      { organizationId, purchaseRequestId, quoteVersionIds: versions.split(",").map((id) => id.trim()), text },
      {
        search: async (...args) => {
          await bm25.ensureIndexes();
          return bm25.search(...args);
        },
      },
      { allowProcessing: true },
    );
    console.log(JSON.stringify(hits, null, 2));
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof QuoteSearchError || error instanceof QdrantIndexError
    ? error.message
    : "BM25 search failed. Check the local PostgreSQL and Qdrant settings.");
  process.exitCode = 1;
}
