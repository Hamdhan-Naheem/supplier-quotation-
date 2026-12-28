import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPostgresPool } from "../db/connection.ts";
import { createPurchaseRequest, readPurchaseRequest, type PurchaseRequestInput } from "./storage.ts";

async function checkPurchaseRequestStorage() {
  const actor = { userId: randomUUID() };
  const organizationId = randomUUID();
  const otherOrganizationId = randomUUID();
  const input: PurchaseRequestInput = {
    title: "20 laptops for the Colombo office",
    currency: "LKR",
    requirements: [
      { field: "quantity", operator: "gte", value: 20, unit: "unit", priority: "mandatory" },
      { field: "ram", operator: "gte", value: 16, unit: "GB", priority: "mandatory" },
      { field: "warranty", operator: "gte", value: 36, unit: "month", priority: "mandatory" },
      { field: "delivery", operator: "lte", value: 10, unit: "business_day", priority: "preferred" },
    ],
  };

  const pool = createPostgresPool();
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO users (id, display_name) VALUES ($1, $2)", [actor.userId, "Nimal"]);
      await client.query(
        "INSERT INTO organizations (id, name) VALUES ($1, $2), ($3, $4)",
        [organizationId, "Lanka Retail", otherOrganizationId, "Ocean Tech"],
      );
      await client.query(
        "INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, $3)",
        [actor.userId, organizationId, "buyer"],
      );

      const created = await createPurchaseRequest(client, actor, organizationId, input);
      assert.ok(created, "Nimal should be able to create Lanka Retail's request.");
      assert.equal(created.requirementsRevision, 1);

      const stored = await readPurchaseRequest(client, actor, organizationId, created.purchaseRequestId);
      assert.ok(stored, "Nimal should be able to read Lanka Retail's request.");
      assert.equal(stored.organizationId, organizationId);
      assert.equal(stored.createdBy, actor.userId);
      assert.equal(stored.requirementsRevision, 1);
      assert.equal(stored.title, input.title);
      assert.equal(stored.currency, input.currency);
      assert.equal(stored.requirements.length, input.requirements.length);
      const expected = new Map(input.requirements.map((requirement) => [requirement.field, requirement]));
      const actual = new Map(stored.requirements.map(({ id, ...requirement }) => [requirement.field, requirement]));
      assert.deepEqual(actual, expected, "Requirements should retain their values, units, and priorities.");

      const denied = await readPurchaseRequest(client, actor, otherOrganizationId, created.purchaseRequestId);
      assert.equal(denied, null, "A request ID should give no access through another organization.");
    } finally {
      try {
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    }
  } finally {
    await pool.end();
  }

  console.log("Saved and read back the laptop request at requirements revision 1.");
  console.log("Mandatory and preferred requirements were preserved.");
  console.log("Access through another organization was denied. Temporary records rolled back.");
}

try {
  await checkPurchaseRequestStorage();
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown error.";
  console.error(`Purchase request storage check failed: ${message}`);
  process.exitCode = 1;
}
