import pg from "pg";

export function createPostgresPool() {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error("Set DATABASE_URL to your PostgreSQL connection URL.");
  }

  const url = URL.parse(connectionString);
  if (url?.protocol !== "postgresql:" && url?.protocol !== "postgres:") {
    throw new Error("DATABASE_URL must be a PostgreSQL connection URL.");
  }

  return new pg.Pool({
    connectionString,
    connectionTimeoutMillis: 5_000,
  });
}
