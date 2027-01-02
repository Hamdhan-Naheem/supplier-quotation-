import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { ExtractedQuoteDocument } from "../documents/parsing/blocks.ts";
import { extractQuoteDocx } from "../documents/parsing/docx.ts";
import { extractQuotePdf, PdfPageLimitError } from "../documents/parsing/pdf.ts";
import { openQuoteOriginal } from "./original-files.ts";
import {
  claimNextQuoteJob,
  finishQuoteJob,
  quoteJobLeaseMs,
  renewQuoteJobLease,
  type ClaimedQuoteJob,
  type QuoteJobOutcome,
  type QuoteProcessingIssue,
} from "./processing-jobs.ts";

type WorkerOptions = {
  originalsDirectory: string;
  maxOriginalBytes: number;
  maxPdfPages: number;
  modelFacts?: (document: ExtractedQuoteDocument) => Promise<{ output: unknown }>;
};

type WorkerResult = {
  jobId: string;
  state: Awaited<ReturnType<typeof finishQuoteJob>>;
};

type Original = { bytes: Buffer } | { failure: QuoteProcessingIssue };

const unavailable: QuoteProcessingIssue = {
  code: "QUOTE_ORIGINAL_UNAVAILABLE",
  message: "The original quotation could not be read.",
};

async function readOriginal(job: ClaimedQuoteJob, options: WorkerOptions): Promise<Original> {
  try {
    const original = await openQuoteOriginal(options.originalsDirectory, job.fileKey);
    if (!original) return { failure: unavailable };

    try {
      if (original.size <= 0n || original.size > BigInt(options.maxOriginalBytes)) {
        return {
          failure: { code: "QUOTE_ORIGINAL_SIZE_INVALID", message: "The original quotation is empty or exceeds the size limit." },
        };
      }
      // An extra byte detects growth after the size check without reading an unlimited file.
      const size = Number(original.size);
      const buffer = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await original.file.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }

      const bytes = buffer.subarray(0, offset);
      if (offset !== size || createHash("sha256").update(bytes).digest("hex") !== job.contentHash) {
        return {
          failure: { code: "QUOTE_ORIGINAL_CHANGED", message: "The stored quotation differs from the uploaded original." },
        };
      }
      return { bytes };
    } finally {
      await original.file.close();
    }
  } catch {
    return { failure: unavailable };
  }
}

async function extractClaimedOriginal(job: ClaimedQuoteJob, options: WorkerOptions): Promise<QuoteJobOutcome> {
  const original = await readOriginal(job, options);
  if ("failure" in original) return original;

  try {
    const document = job.fileKey.endsWith(".pdf")
      ? await extractQuotePdf({ quoteVersionId: job.quoteVersionId, bytes: original.bytes, maxPages: options.maxPdfPages })
      : await extractQuoteDocx(job.quoteVersionId, original.bytes);

    const issues: QuoteProcessingIssue[] = document.issues.map((issue) =>
      issue.code === "DOCX_CONVERSION_NOTICE"
        ? { code: issue.code, message: "Some Word content may need review. Check the original quotation." }
        : issue
    );
    for (const block of document.blocks) {
      if (block.kind === "table" && block.source.format === "pdf" &&
          [...block.headers, ...block.rows].some((row) => row.readability === "unreadable")) {
        issues.push({
          code: "PDF_TABLE_LAYOUT",
          message: "Some PDF table cells may need review. Check the original quotation.",
          source: block.source,
        });
      }
    }
    return { document, issues };
  } catch (error) {
    return error instanceof PdfPageLimitError
      ? { failure: { code: "QUOTE_PDF_PAGE_LIMIT", message: "The PDF exceeds the quotation page limit." } }
      : { failure: { code: "QUOTE_EXTRACTION_FAILED", message: "The original quotation could not be extracted." } };
  }
}

function startLeaseRenewal(client: PoolClient, job: ClaimedQuoteJob) {
  let active = true;
  let pending: Promise<boolean> | undefined;

  function renew(): Promise<boolean> {
    if (!active) return Promise.resolve(false);
    pending ??= renewQuoteJobLease(client, job).then(
      (renewed) => active = renewed,
      () => active = false,
    ).finally(() => {
      pending = undefined;
    });
    return pending;
  }
  const timer = setInterval(() => void renew(), quoteJobLeaseMs / 3);
  return {
    renew,
    async stop(): Promise<boolean> {
      clearInterval(timer);
      await pending;
      return active;
    },
  };
}

export async function processNextQuoteJob(client: PoolClient, options: WorkerOptions): Promise<WorkerResult | null> {
  if (!Number.isSafeInteger(options.maxOriginalBytes + 1) || options.maxOriginalBytes < 1 ||
      !Number.isSafeInteger(options.maxPdfPages) || options.maxPdfPages < 1) {
    throw new RangeError("Quotation extraction requires positive byte and page limits.");
  }

  const job = await claimNextQuoteJob(client);
  if (!job) return null;

  const lease = startLeaseRenewal(client, job);
  let outcome: QuoteJobOutcome;
  let active: boolean;
  try {
    outcome = await extractClaimedOriginal(job, options);
    if ("document" in outcome && outcome.issues.length === 0 && options.modelFacts && job.attemptCount === 1 &&
        await lease.renew()) {
      try {
        const { output } = await options.modelFacts(outcome.document);
        outcome = { ...outcome, modelOutput: output };
      } catch {
        // A provider failure still allows the local extraction to finish.
      }
    }
  } finally {
    active = await lease.stop();
  }

  return { jobId: job.jobId, state: active ? await finishQuoteJob(client, job, outcome) : "lease_lost" };
}
