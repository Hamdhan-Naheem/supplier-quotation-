import { createPostgresPool } from "../db/connection.ts";

const userId = "55baf0b7-8edf-4a7b-a049-f34fa7f47e80";
const organizationId = "c2e76e46-01de-4ec9-9421-7a156608f667";

async function seedLocalIdentity() {
  if (process.env.NODE_ENV !== "development") {
    throw new Error("Set NODE_ENV=development to seed the local test identity.");
  }

  const pool = createPostgresPool();
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO users (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
        [userId, "Nimal (local test)"],
      );
      await client.query(
        "INSERT INTO organizations (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
        [organizationId, "Lanka Retail (local test)"],
      );
      await client.query(
        `INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, organization_id) DO NOTHING`,
        [userId, organizationId, "buyer"],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }

  console.log("Local buyer and organization are ready.");
  console.log(`LOCAL_USER_ID=${userId}`);
  console.log(`Postman X-Organization-Id: ${organizationId}`);
}

try {
  await seedLocalIdentity();
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown error.";
  console.error(`Local identity setup failed: ${message}`);
  process.exitCode = 1;
}
