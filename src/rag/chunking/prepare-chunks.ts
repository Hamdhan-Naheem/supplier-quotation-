import { isUuid } from "../../auth/organization-access.ts";
import { createPostgresPool } from "../../db/connection.ts";
import { prepareStoredQuoteChunks } from "./chunk-storage.ts";

async function main() {
  const [quoteVersionId] = process.argv.slice(2);
  if (!quoteVersionId || !isUuid(quoteVersionId)) {
    console.error("Usage: npm run chunks:prepare -- <quote-version-uuid>");
    process.exitCode = 1;
    return;
  }

  const pool = createPostgresPool();
  try {
    const client = await pool.connect();
    try {
      const result = await prepareStoredQuoteChunks(client, quoteVersionId);
      if (!result) {
        console.error("The quote version needs a completed extraction in its current processing generation.");
        process.exitCode = 1;
        return;
      }
      console.log(`Prepared ${result.chunkCount} chunks for generation ${result.generation}.`);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (error) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  console.error("Chunk preparation failed" + (code ? ` (${code}).` : "."));
  process.exitCode = 1;
}
