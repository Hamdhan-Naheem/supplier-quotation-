import { createPostgresPool } from "./connection.ts";

async function checkConnection() {
  const pool = createPostgresPool();
  try {
    await pool.query("SELECT 1");
    console.log("PostgreSQL connection successful.");
  } finally {
    await pool.end();
  }
}

try {
  await checkConnection();
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown error.";
  console.error(`PostgreSQL connection check failed: ${message}`);
  process.exitCode = 1;
}
