import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPostgresPool } from "../db/connection.ts";
import { findOrganizationMembership, type AuthenticatedActor } from "./organization-access.ts";

async function checkOrganizationAccess() {
  const actor: AuthenticatedActor = { userId: randomUUID() };
  const lankaRetailId = randomUUID();
  const oceanTechId = randomUUID();

  const pool = createPostgresPool();
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO users (id, display_name) VALUES ($1, $2)", [actor.userId, "Asha"]);
      await client.query(
        "INSERT INTO organizations (id, name) VALUES ($1, $2), ($3, $4)",
        [lankaRetailId, "Lanka Retail", oceanTechId, "Ocean Tech"],
      );
      await client.query(
        "INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, $3)",
        [actor.userId, lankaRetailId, "buyer"],
      );

      const ownMembership = await findOrganizationMembership(client, actor, lankaRetailId);
      assert.deepEqual(
        ownMembership,
        { userId: actor.userId, organizationId: lankaRetailId, role: "buyer" },
        "Asha should have buyer access to Lanka Retail.",
      );

      const otherMembership = await findOrganizationMembership(client, actor, oceanTechId);
      assert.equal(otherMembership, null, "Asha should be denied access to Ocean Tech.");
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

  console.log("Asha can access Lanka Retail as a buyer.");
  console.log("Asha is denied access to Ocean Tech.");
  console.log("Temporary records rolled back.");
}

try {
  await checkOrganizationAccess();
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown error.";
  console.error(`Organization access check failed: ${message}`);
  process.exitCode = 1;
}
