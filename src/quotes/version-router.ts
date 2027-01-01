import { randomUUID } from "node:crypto";
import express, { type Response } from "express";
import type { Pool } from "pg";
import { isUuid, type AuthenticatedActor } from "../auth/organization-access.ts";
import { readQuoteVersionStatus } from "./version-status.ts";

function sendError(response: Response, status: number, code: string, message: string, field?: string) {
  response.status(status).json({ code, message, requestId: response.locals.requestId, field });
}

export function createQuoteVersionsRouter(
  actor: AuthenticatedActor | null,
  getDatabase: () => Pick<Pool, "query">,
) {
  const router = express.Router();
  router.use((_request, response, next) => {
    const requestId = randomUUID();
    response.locals.requestId = requestId;
    response.set({ "X-Request-Id": requestId, "Cache-Control": "no-store" });
    next();
  });

  router.get("/:versionId", async (request, response) => {
    if (!actor) {
      sendError(response, 401, "UNAUTHENTICATED", "A configured local test identity is required.");
      return;
    }

    const organizationId = request.get("X-Organization-Id");
    if (!organizationId || !isUuid(organizationId)) {
      sendError(response, 400, "INVALID_INPUT", "Send a valid organization ID in X-Organization-Id.", "organizationId");
      return;
    }

    const { versionId } = request.params;
    if (!isUuid(versionId)) {
      sendError(response, 400, "INVALID_INPUT", "Send a valid quote version ID.", "versionId");
      return;
    }

    try {
      const version = await readQuoteVersionStatus(getDatabase(), actor, organizationId, versionId);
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

  return router;
}
