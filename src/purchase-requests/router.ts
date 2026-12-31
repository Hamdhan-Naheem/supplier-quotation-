import { randomUUID } from "node:crypto";
import express, { type ErrorRequestHandler, type Response } from "express";
import type { Pool } from "pg";
import { isUuid, type AuthenticatedActor } from "../auth/organization-access.ts";
import { createIdempotentPurchaseRequest } from "./idempotency.ts";
import { createPurchaseRequest } from "./storage.ts";
import { validatePurchaseRequest } from "./validation.ts";

function sendError(response: Response, status: number, code: string, message: string, field?: string) {
  response.status(status).json({ code, message, requestId: response.locals.requestId, field });
}

const handleJsonError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }

  const type = typeof error === "object" && error !== null && "type" in error ? error.type : undefined;
  if (type === "entity.parse.failed" || type === "request.size.invalid") {
    sendError(response, 400, "INVALID_INPUT", "Send a valid JSON body.", "body");
  } else if (type === "entity.too.large") {
    sendError(response, 413, "BODY_TOO_LARGE", "The request body exceeds the size limit.", "body");
  } else if (type === "charset.unsupported" || type === "encoding.unsupported") {
    sendError(response, 415, "UNSUPPORTED_MEDIA_TYPE", "Use a supported JSON encoding.", "body");
  } else {
    console.error("Purchase request failed.", { requestId: response.locals.requestId });
    sendError(response, 500, "INTERNAL_ERROR", "Could not process the purchase request.");
  }
};

export function createPurchaseRequestsRouter(
  actor: AuthenticatedActor | null,
  getDatabase: () => Pick<Pool, "query" | "connect">,
) {
  const router = express.Router();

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
      if (!request.is("application/json")) {
        sendError(response, 415, "UNSUPPORTED_MEDIA_TYPE", "Send Content-Type: application/json.", "body");
        return;
      }

      next();
    },
    express.json({ strict: false }),
    async (request, response) => {
      const organizationId = request.get("X-Organization-Id");
      if (!organizationId || !isUuid(organizationId)) {
        sendError(response, 400, "INVALID_INPUT", "Send a valid organization ID in X-Organization-Id.", "organizationId");
        return;
      }

      const key = request.get("Idempotency-Key");
      if (key !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
        sendError(response, 400, "INVALID_INPUT", "Use 1 to 128 letters, digits, periods, underscores, colons, or hyphens.", "Idempotency-Key");
        return;
      }

      const result = validatePurchaseRequest(request.body);
      if (!result.ok) {
        sendError(response, 400, "INVALID_INPUT", result.message, result.field);
        return;
      }

      try {
        const database = getDatabase();
        const outcome = key === undefined
          ? { result: await createPurchaseRequest(database, actor, organizationId, result.value), replayed: false }
          : await createIdempotentPurchaseRequest(database, actor, organizationId, key, result.value);
        if ("conflict" in outcome) {
          sendError(response, 409, "IDEMPOTENCY_CONFLICT", "This key was already used with different input.", "Idempotency-Key");
          return;
        }
        if (!outcome.result) {
          sendError(response, 403, "FORBIDDEN", "You do not have access to this organization.");
          return;
        }

        if (outcome.replayed) {
          response.set("Idempotency-Replayed", "true");
        }
        response.status(201).json(outcome.result);
      } catch {
        console.error("Purchase request storage failed.", { requestId: response.locals.requestId });
        sendError(response, 503, "STORAGE_UNAVAILABLE", "Purchase request storage is unavailable.");
      }
    },
  );

  router.use(handleJsonError);
  return router;
}
