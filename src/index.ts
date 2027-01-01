import express from "express";
import { isUuid, type AuthenticatedActor } from "./auth/organization-access.ts";
import { createPostgresPool } from "./db/connection.ts";
import { createPurchaseRequestsRouter } from "./purchase-requests/router.ts";
import { createQuoteUploadsRouter } from "./quotes/router.ts";
import { createQuoteVersionsRouter } from "./quotes/version-router.ts";

const host = "127.0.0.1";
const port = 3000;
const app = express();

app.disable("x-powered-by");

app.get("/health", (_request, response) => {
  response.status(200).json({ status: "ok" });
});

const localUserId = process.env.LOCAL_USER_ID?.trim();
const localActor: AuthenticatedActor | null =
  process.env.NODE_ENV === "development" && localUserId && isUuid(localUserId) ? { userId: localUserId } : null;
let database: ReturnType<typeof createPostgresPool> | undefined;

function getDatabase() {
  if (!database) {
    database = createPostgresPool();
    database.on("error", () => console.error("An idle PostgreSQL connection failed."));
  }

  return database;
}

app.use("/purchase-requests/:purchaseRequestId/quotes", createQuoteUploadsRouter(localActor, getDatabase));
app.use("/purchase-requests", createPurchaseRequestsRouter(localActor, getDatabase));
app.use("/quote-versions", createQuoteVersionsRouter(localActor, getDatabase));

app.use((_request, response) => {
  response.status(404).json({ message: "Route not found" });
});

const server = app.listen(port, host);
server.once("listening", () => {
  console.log(`Supplier Quotation Assistant listening at http://${host}:${port}`);
});
