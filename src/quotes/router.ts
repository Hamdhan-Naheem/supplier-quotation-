import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import express, { type ErrorRequestHandler, type Response } from "express";
import type { Pool } from "pg";
import { isUuid, type AuthenticatedActor } from "../auth/organization-access.ts";
import { validateQuoteOriginal } from "./original-files.ts";
import { uploadQuote, type UploadRejection } from "./upload.ts";

type UploadOptions = {
  directory: string;
  maxBytes: number;
};

type UploadRequest = {
  organizationId: string;
  purchaseRequestId: string;
  idempotencyKey?: string;
};

const multipartOverhead = 16 * 1024;
const uploadFields = new Set(["supplierName", "file", "supersedesQuoteVersionId"]);
const uploadFailures: Record<UploadRejection, { status: number; code: string; message: string; field?: string }> = {
  not_found: { status: 404, code: "PURCHASE_REQUEST_NOT_FOUND", message: "Purchase request not found." },
  conflict: {
    status: 409,
    code: "IDEMPOTENCY_CONFLICT",
    message: "This key was already used with different input.",
    field: "Idempotency-Key",
  },
  version_not_found: {
    status: 404,
    code: "QUOTE_VERSION_NOT_FOUND",
    message: "Quote version not found for this purchase request.",
    field: "supersedesQuoteVersionId",
  },
  version_superseded: {
    status: 409,
    code: "QUOTE_VERSION_SUPERSEDED",
    message: "This version has already been superseded. Revise the latest version.",
    field: "supersedesQuoteVersionId",
  },
  supplier_mismatch: {
    status: 409,
    code: "QUOTE_SUPPLIER_MISMATCH",
    message: "Use the supplier name of the quote being revised.",
    field: "supplierName",
  },
};

function defaultUploadOptions(): UploadOptions {
  return {
    directory: process.env.QUOTE_ORIGINALS_DIRECTORY?.trim() || join(homedir(), ".supplier-quotation", "originals"),
    maxBytes: Number(process.env.QUOTE_MAX_UPLOAD_BYTES ?? 10 * 1024 * 1024),
  };
}

function sendError(response: Response, status: number, code: string, message: string, field?: string) {
  response.status(status).json({ code, message, requestId: response.locals.requestId, field });
}

const handleMultipartError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }

  const type = typeof error === "object" && error !== null && "type" in error ? error.type : undefined;
  if (type === "entity.too.large") {
    sendError(response, 413, "FILE_TOO_LARGE", "The upload exceeds the size limit.", "file");
  } else if (type === "encoding.unsupported") {
    sendError(response, 415, "UNSUPPORTED_MEDIA_TYPE", "Send the multipart upload without content encoding.", "body");
  } else if (type === "request.size.invalid" || type === "request.aborted") {
    sendError(response, 400, "INVALID_INPUT", "Send a complete multipart upload.", "body");
  } else {
    console.error("Quote upload failed.", { requestId: response.locals.requestId });
    sendError(response, 500, "INTERNAL_ERROR", "Could not process the quote upload.");
  }
};

export function createQuoteUploadsRouter(
  actor: AuthenticatedActor | null,
  getDatabase: () => Pick<Pool, "connect">,
  options: UploadOptions = defaultUploadOptions(),
) {
  const bodyLimit = options.maxBytes + multipartOverhead;
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0 || !Number.isSafeInteger(bodyLimit)) {
    throw new RangeError("QUOTE_MAX_UPLOAD_BYTES must be a positive upload size in bytes.");
  }

  const router = express.Router({ mergeParams: true });
  router.use((_request, response, next) => {
    const requestId = randomUUID();
    response.locals.requestId = requestId;
    response.set("X-Request-Id", requestId);
    next();
  });

  if (!actor) {
    router.post("/", (_request, response) => {
      sendError(response, 401, "UNAUTHENTICATED", "A configured local test identity is required.");
    });
    return router;
  }

  router.post(
    "/",
    (request, response, next) => {
      const organizationId = request.get("X-Organization-Id");
      if (!organizationId || !isUuid(organizationId)) {
        sendError(response, 400, "INVALID_INPUT", "Send a valid organization ID in X-Organization-Id.", "organizationId");
        return;
      }

      const { purchaseRequestId } = request.params as { purchaseRequestId?: string };
      if (typeof purchaseRequestId !== "string" || !isUuid(purchaseRequestId)) {
        sendError(response, 400, "INVALID_INPUT", "Send a valid purchase request ID.", "purchaseRequestId");
        return;
      }

      const idempotencyKey = request.get("Idempotency-Key");
      if (idempotencyKey !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) {
        sendError(response, 400, "INVALID_INPUT", "Send a valid Idempotency-Key of up to 128 characters.", "Idempotency-Key");
        return;
      }

      if (!request.is("multipart/form-data")) {
        sendError(response, 415, "UNSUPPORTED_MEDIA_TYPE", "Send multipart/form-data.", "body");
        return;
      }

      response.locals.uploadRequest = { organizationId, purchaseRequestId, idempotencyKey } satisfies UploadRequest;
      next();
    },
    express.raw({ type: "multipart/form-data", limit: bodyLimit, inflate: false }),
    async (request, response) => {
      let form: FormData;
      try {
        if (!Buffer.isBuffer(request.body)) {
          sendError(response, 400, "INVALID_INPUT", "Send a valid multipart upload.", "body");
          return;
        }
        const multipart = new globalThis.Response(Uint8Array.from(request.body), {
          headers: { "Content-Type": request.get("Content-Type") ?? "" },
        });
        form = await multipart.formData();
      } catch {
        sendError(response, 400, "INVALID_INPUT", "Send a valid multipart upload.", "body");
        return;
      }

      if ([...form.keys()].some((field) => !uploadFields.has(field))) {
        sendError(response, 400, "INVALID_INPUT", "Send supplierName, file, and optionally supersedesQuoteVersionId.", "body");
        return;
      }

      const supplierName = form.get("supplierName");
      if (form.getAll("supplierName").length !== 1 || typeof supplierName !== "string" || !supplierName.trim() || supplierName.includes("\0")) {
        sendError(response, 400, "INVALID_INPUT", "Send one nonblank supplier name.", "supplierName");
        return;
      }

      const supersedes = form.get("supersedesQuoteVersionId");
      if (form.getAll("supersedesQuoteVersionId").length > 1 ||
          (supersedes !== null && (typeof supersedes !== "string" || !isUuid(supersedes)))) {
        sendError(response, 400, "INVALID_INPUT", "Send one valid quote version ID.", "supersedesQuoteVersionId");
        return;
      }

      const file = form.get("file");
      if (form.getAll("file").length !== 1 || !file || typeof file === "string") {
        sendError(response, 400, "INVALID_INPUT", "Select one PDF or DOCX file.", "file");
        return;
      }
      if (file.size > options.maxBytes) {
        sendError(response, 413, "FILE_TOO_LARGE", "The uploaded file exceeds the size limit.", "file");
        return;
      }

      const original = validateQuoteOriginal({ filename: file.name, bytes: Buffer.from(await file.arrayBuffer()) }, options.maxBytes);
      if (!original.ok) {
        sendError(response, original.status, original.code, original.message, "file");
        return;
      }

      const uploadRequest: UploadRequest = response.locals.uploadRequest;
      try {
        const outcome = await uploadQuote(getDatabase(), actor, {
          ...uploadRequest,
          supplierName: supplierName.trim(),
          supersedesQuoteVersionId: supersedes ?? undefined,
          original,
          storageDirectory: options.directory,
        });
        if (outcome.state === "accepted") {
          if (outcome.replayed) {
            response.set("Idempotency-Replayed", "true");
          }
          response.status(202).json(outcome.result);
        } else {
          const { status, code, message, field } = uploadFailures[outcome.state];
          sendError(response, status, code, message, field);
        }
      } catch {
        console.error("Quote upload storage failed.", { requestId: response.locals.requestId });
        sendError(response, 503, "STORAGE_UNAVAILABLE", "Could not store the quotation.");
      }
    },
  );

  router.use(handleMultipartError);
  return router;
}
