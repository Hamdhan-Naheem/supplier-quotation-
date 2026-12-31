import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import express from "express";
import pg, { type Pool } from "pg";
import { createPostgresPool } from "../db/connection.ts";
import { createPurchaseRequestsRouter } from "./router.ts";

const purchase = {
  title: "Buy 10 laptops",
  currency: "LKR",
  requirements: [
    { field: "RAM", operator: "gte", value: 16, unit: "GB", priority: "mandatory" },
    { field: "Storage", operator: "gte", value: 512, unit: "GB", priority: "preferred" },
  ],
};

async function startApi(pool: Pool, userId: string) {
  const app = express();
  app.use("/purchase-requests", createPurchaseRequestsRouter({ userId }, () => pool));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  return {
    url: "http://127.0.0.1:" + address.port + "/purchase-requests",
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function submit(url: string, organizationId: string, key?: string, body: unknown = purchase) {
  const headers = new Headers({
    "Content-Type": "application/json",
    "X-Organization-Id": organizationId,
  });
  if (key !== undefined) {
    headers.set("Idempotency-Key", key);
  }

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });

  return {
    status: response.status,
    replayed: response.headers.get("Idempotency-Replayed"),
    body: await response.json() as { purchaseRequestId?: string; code?: string; field?: string },
  };
}

test("T08 purchase request idempotency", { timeout: 60_000 }, async (suite) => {
  const database = createPostgresPool();
  const schema = "t08_test_" + randomUUID().replaceAll("-", "");
  const url = new URL(process.env.DATABASE_URL?.trim() ?? "");
  url.searchParams.set("options", "-c search_path=" + schema);
  const databaseOptions = { connectionString: url.toString(), connectionTimeoutMillis: 5_000 };
  const pool = new pg.Pool(databaseOptions);
  const reloadPool = new pg.Pool(databaseOptions);
  const servers: Array<Awaited<ReturnType<typeof startApi>>> = [];
  let schemaCreated = false;

  suite.after(async () => {
    try {
      await Promise.all(servers.map((server) => server.close()));
    } finally {
      try {
        await Promise.all([pool.end(), reloadPool.end()]);
      } finally {
        try {
          if (schemaCreated) {
            await database.query("DROP SCHEMA " + schema + " CASCADE");
          }
        } finally {
          await database.end();
        }
      }
    }
  });

  await database.query("CREATE SCHEMA " + schema);
  schemaCreated = true;

  const migrationRoot = new URL("../../prisma/migrations/", import.meta.url);
  const idempotencyMigration = "20261229000000_create_idempotency_records";
  const migrations = await readdir(migrationRoot, { withFileTypes: true });
  const migrationNames = migrations
    .filter((entry) => entry.isDirectory() && entry.name <= idempotencyMigration)
    .map((entry) => entry.name)
    .sort();
  assert.ok(migrationNames.includes(idempotencyMigration));

  const migrationClient = await pool.connect();
  try {
    for (const name of migrationNames) {
      const sql = await readFile(new URL(name + "/migration.sql", migrationRoot), "utf8");
      await migrationClient.query(sql);
    }
  } catch (error) {
    await migrationClient.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    migrationClient.release();
  }

  const [buyer, otherBuyer, organization, otherOrganization] = Array.from({ length: 4 }, () => randomUUID());
  await pool.query(
    "INSERT INTO users (id, display_name) VALUES ($1, 'Test buyer'), ($2, 'Other test buyer')",
    [buyer, otherBuyer],
  );
  await pool.query(
    "INSERT INTO organizations (id, name) VALUES ($1, 'Test organization'), ($2, 'Other test organization')",
    [organization, otherOrganization],
  );
  await pool.query(
    "INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $3, 'buyer'), ($1, $4, 'buyer'), ($2, $3, 'buyer')",
    [buyer, otherBuyer, organization, otherOrganization],
  );

  const primary = await startApi(pool, buyer);
  servers.push(primary);
  const secondary = await startApi(pool, otherBuyer);
  servers.push(secondary);

  await suite.test("creates once and returns the original result through another API instance", async () => {
    const initial = await submit(primary.url, organization, "same-input");
    assert.equal(initial.status, 201);
    assert.equal(initial.replayed, null);
    assert.ok(initial.body.purchaseRequestId);

    const freshApi = await startApi(reloadPool, buyer);
    servers.push(freshApi);
    const replay = await submit(freshApi.url, organization, "same-input", {
      requirements: purchase.requirements,
      currency: purchase.currency,
      title: purchase.title,
    });
    assert.equal(replay.status, 201);
    assert.equal(replay.replayed, "true");
    assert.deepEqual(replay.body, initial.body);

    const newSubmission = await submit(freshApi.url, organization, "distinct-key");
    assert.equal(newSubmission.status, 201);
    assert.ok(newSubmission.body.purchaseRequestId);
    assert.notEqual(newSubmission.body.purchaseRequestId, initial.body.purchaseRequestId);
  });

  await suite.test("returns 409 when the body or requirement order changes", async () => {
    const initial = await submit(primary.url, organization, "changed-input");
    assert.equal(initial.status, 201);

    for (const body of [
      { ...purchase, title: "Buy 20 laptops" },
      { ...purchase, requirements: [...purchase.requirements].reverse() },
    ]) {
      const result = await submit(primary.url, organization, "changed-input", body);
      assert.equal(result.status, 409);
      assert.equal(result.body.code, "IDEMPOTENCY_CONFLICT");
      assert.equal(result.replayed, null);
    }

    const replay = await submit(primary.url, organization, "changed-input");
    assert.equal(replay.replayed, "true");
    assert.deepEqual(replay.body, initial.body);
  });

  await suite.test("concurrent submissions create one database record", async () => {
    const input = { ...purchase, title: "Concurrent T08 purchase" };
    const results = await Promise.all([
      submit(primary.url, organization, "concurrent", input),
      submit(primary.url, organization, "concurrent", input),
    ]);
    assert.ok(results.every((result) => result.status === 201));
    assert.equal(results.filter((result) => result.replayed === "true").length, 1);
    assert.ok(results[0].body.purchaseRequestId);
    assert.equal(results[0].body.purchaseRequestId, results[1].body.purchaseRequestId);

    const { rows: [record] } = await pool.query(
      "SELECT count(*)::int AS count FROM purchase_requests WHERE organization_id = $1 AND title = $2",
      [organization, input.title],
    );
    assert.equal(record.count, 1);
  });

  await suite.test("scopes the same key to the current organization and buyer", async () => {
    const responses = await Promise.all([
      submit(primary.url, organization, "scope"),
      submit(primary.url, otherOrganization, "scope"),
      submit(secondary.url, organization, "scope"),
    ]);
    for (const response of responses) {
      assert.equal(response.status, 201);
      assert.equal(response.replayed, null);
      assert.ok(response.body.purchaseRequestId);
    }
    assert.equal(new Set(responses.map((response) => response.body.purchaseRequestId)).size, 3);
  });

  await suite.test("checks current membership before replaying a stored result", async () => {
    const original = await submit(secondary.url, organization, "revoked-membership");
    assert.equal(original.status, 201);
    await pool.query("DELETE FROM memberships WHERE user_id = $1 AND organization_id = $2", [otherBuyer, organization]);

    const retry = await submit(secondary.url, organization, "revoked-membership");
    assert.equal(retry.status, 403);
    assert.equal(retry.body.code, "FORBIDDEN");
    assert.equal(retry.replayed, null);
  });

  await suite.test("rejects malformed keys and leaves a valid key usable after an invalid body", async () => {
    for (const key of ["bad key", "a".repeat(129)]) {
      const response = await submit(primary.url, organization, key);
      assert.equal(response.status, 400);
      assert.equal(response.body.code, "INVALID_INPUT");
      assert.equal(response.body.field, "Idempotency-Key");
    }

    const invalid = await submit(primary.url, organization, "validate-first", { ...purchase, title: "" });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, "INVALID_INPUT");

    const valid = await submit(primary.url, organization, "validate-first");
    assert.equal(valid.status, 201);
    assert.equal(valid.replayed, null);
  });

  await suite.test("allows requests without an idempotency key", async () => {
    const first = await submit(primary.url, organization);
    const second = await submit(primary.url, organization);
    for (const response of [first, second]) {
      assert.equal(response.status, 201);
      assert.equal(response.replayed, null);
      assert.ok(response.body.purchaseRequestId);
    }
    assert.notEqual(first.body.purchaseRequestId, second.body.purchaseRequestId);
  });

  await suite.test("allows a new submission after the key expires", async () => {
    const original = await submit(primary.url, organization, "expiring");
    assert.equal(original.status, 201);
    const expiry = await pool.query(
      "UPDATE idempotency_records SET expires_at = now() - interval '1 minute' WHERE organization_id = $1 AND user_id = $2 AND idempotency_key = $3",
      [organization, buyer, "expiring"],
    );
    assert.equal(expiry.rowCount, 1);

    const next = await submit(primary.url, organization, "expiring", { ...purchase, title: "New after expiry" });
    assert.equal(next.status, 201);
    assert.equal(next.replayed, null);
    assert.ok(next.body.purchaseRequestId);
    assert.notEqual(next.body.purchaseRequestId, original.body.purchaseRequestId);
  });

  await suite.test("rolls back both writes when storing the replay result fails", async () => {
    const key = "forced-replay-write-failure";
    const input = { ...purchase, title: "Rollback T08 purchase" };
    await pool.query(
      "ALTER TABLE idempotency_records ADD CONSTRAINT simulate_completion_failure CHECK (state <> 'completed' OR idempotency_key <> 'forced-replay-write-failure')",
    );
    try {
      const failed = await submit(primary.url, organization, key, input);
      assert.equal(failed.status, 503);
      assert.equal(failed.body.code, "STORAGE_UNAVAILABLE");

      const { rows: [records] } = await pool.query(
        "SELECT EXISTS (SELECT 1 FROM purchase_requests WHERE organization_id = $1 AND title = $2) AS purchase_exists, " +
        "EXISTS (SELECT 1 FROM idempotency_records WHERE organization_id = $1 AND idempotency_key = $3) AS key_exists",
        [organization, input.title, key],
      );
      assert.deepEqual(records, { purchase_exists: false, key_exists: false });
    } finally {
      await pool.query("ALTER TABLE idempotency_records DROP CONSTRAINT simulate_completion_failure");
    }

    const recovered = await submit(primary.url, organization, key, input);
    assert.equal(recovered.status, 201);
    assert.equal(recovered.replayed, null);
    assert.ok(recovered.body.purchaseRequestId);
  });
});
