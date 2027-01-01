import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { pipeline } from "node:stream/promises";
import express, { type Request, type Response } from "express";
import type { Pool } from "pg";
import { isUuid, type AuthenticatedActor } from "../auth/organization-access.ts";
import { getQuoteOriginalsDirectory, openQuoteOriginal } from "./original-files.ts";
import { readQuoteVersionOriginal, readQuoteVersionStatus } from "./version-status.ts";

function sendError(response: Response, status: number, code: string, message: string, field?: string) {
  response.status(status).json({ code, message, requestId: response.locals.requestId, field });
}

function readVersionScope(request: Request<{ versionId: string }>, response: Response, actor: AuthenticatedActor | null) {
  if (!actor) {
    sendError(response, 401, "UNAUTHENTICATED", "A configured local test identity is required.");
    return null;
  }

  const organizationId = request.get("X-Organization-Id");
  if (!organizationId || !isUuid(organizationId)) {
    sendError(response, 400, "INVALID_INPUT", "Send a valid organization ID in X-Organization-Id.", "organizationId");
    return null;
  }

  const { versionId } = request.params;
  if (!isUuid(versionId)) {
    sendError(response, 400, "INVALID_INPUT", "Send a valid quote version ID.", "versionId");
    return null;
  }
  return { actor, organizationId, versionId };
}

export function createQuoteVersionsRouter(
  actor: AuthenticatedActor | null,
  getDatabase: () => Pick<Pool, "query">,
  originalsDirectory = getQuoteOriginalsDirectory(),
) {
  const router = express.Router();
  router.use((_request, response, next) => {
    const requestId = randomUUID();
    response.locals.requestId = requestId;
    response.set({ "X-Request-Id": requestId, "Cache-Control": "no-store" });
    next();
  });

  router.get("/:versionId", async (request, response) => {
    const scope = readVersionScope(request, response, actor);
    if (!scope) {
      return;
    }

    try {
      const version = await readQuoteVersionStatus(getDatabase(), scope.actor, scope.organizationId, scope.versionId);
      if (!version) {
        sendError(response, 404, "QUOTE_VERSION_NOT_FOUND", "Quote version not found.");
        return;
      }
      response.status(200).json(version);
    } catch {
      console.error("Could not read quote version status.", { requestId: response.locals.requestId });
      sendError(response, 503, "STORAGE_UNAVAILABLE", "Could not read the quote version.");
    }
  });

  router.get("/:versionId/document", async (request, response) => {
    const scope = readVersionScope(request, response, actor);
    if (!scope) {
      return;
    }

    try {
      const version = await readQuoteVersionOriginal(getDatabase(), scope.actor, scope.organizationId, scope.versionId);
      if (!version) {
        sendError(response, 404, "QUOTE_VERSION_NOT_FOUND", "Quote version not found.");
        return;
      }
      const original = await openQuoteOriginal(originalsDirectory, version.fileKey);
      if (!original) {
        sendError(response, 404, "QUOTE_DOCUMENT_NOT_FOUND", "The original quote document is unavailable.");
        return;
      }

      try {
        if (response.destroyed) {
          return;
        }
        response.status(200).attachment("quotation-v" + version.versionNumber + extname(version.fileKey));
        response.set({ "Content-Length": original.size.toString(), "X-Content-Type-Options": "nosniff" });
        if (request.method === "HEAD") {
          response.end();
          return;
        }
        await pipeline(original.file.createReadStream(), response);
      } finally {
        await original.file.close();
      }
    } catch {
      console.error("Could not read quote version document.", { requestId: response.locals.requestId });
      if (!response.headersSent && !response.destroyed) {
        response.removeHeader("Content-Disposition");
        response.removeHeader("Content-Length");
        response.removeHeader("Content-Type");
        sendError(response, 503, "STORAGE_UNAVAILABLE", "Could not read the original quote document.");
      }
    }
  });

  return router;
}
