import { setTimeout as delay } from "node:timers/promises";
import { createPostgresPool } from "./db/connection.ts";
import { requestOpenAIQuoteFactProposals } from "./documents/extraction/openai-fact-proposer.ts";
import { processNextQuoteJob } from "./quotes/extraction-worker.ts";
import { getQuoteMaxUploadBytes, getQuoteOriginalsDirectory } from "./quotes/original-files.ts";

const idleDelayMs = 2_000;
const once = process.argv.slice(2).includes("--once");

async function runWorker() {
  const options = {
    originalsDirectory: getQuoteOriginalsDirectory(),
    maxOriginalBytes: getQuoteMaxUploadBytes(),
    maxPdfPages: Number(process.env.QUOTE_MAX_PDF_PAGES ?? 100),
    modelFacts: process.env.QUOTE_MODEL_FACTS_ENABLED === "true" ? requestOpenAIQuoteFactProposals : undefined,
  };
  if (!Number.isSafeInteger(options.maxOriginalBytes + 1) || options.maxOriginalBytes < 1 ||
      !Number.isSafeInteger(options.maxPdfPages) || options.maxPdfPages < 1) {
    console.error("Set positive integer values for QUOTE_MAX_UPLOAD_BYTES and QUOTE_MAX_PDF_PAGES.");
    process.exitCode = 1;
    return;
  }

  const database = createPostgresPool();
  database.on("error", () => console.error("An idle worker database connection failed."));
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  try {
    while (!shutdown.signal.aborted) {
      try {
        const client = await database.connect();
        let discardClient = false;
        try {
          if (shutdown.signal.aborted) break;
          const result = await processNextQuoteJob(client, options);
          if (result) {
            console.log("Quotation job finished.", result);
            if (once) break;
            continue;
          }
          if (once) console.log("No eligible quotation job.");
        } catch (error) {
          discardClient = true;
          throw error;
        } finally {
          client.release(discardClient);
        }
      } catch {
        console.error("The quotation worker could not process the queue.");
        if (once) process.exitCode = 1;
      }
      if (once) break;
      await delay(idleDelayMs, undefined, { signal: shutdown.signal }).catch((error: unknown) => {
        if (!shutdown.signal.aborted) throw error;
      });
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await database.end();
  }
}

try {
  await runWorker();
} catch {
  console.error("Could not start the quotation worker. Check the worker settings and PostgreSQL connection.");
  process.exitCode = 1;
}
