import type { Pool } from "pg";

export type AuthenticatedActor = Readonly<{ userId: string }>;

type OrganizationMembership = {
  userId: string;
  organizationId: string;
  role: "admin" | "buyer";
};

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return uuidPattern.test(value);
}

export function readLocalActor(): AuthenticatedActor | null {
  const userId = process.env.LOCAL_USER_ID?.trim();
  return process.env.NODE_ENV === "development" && userId && isUuid(userId) ? { userId } : null;
}

export async function findOrganizationMembership(
  database: Pick<Pool, "query">,
  actor: AuthenticatedActor,
  organizationId: string,
): Promise<OrganizationMembership | null> {
  if (!isUuid(actor.userId) || !isUuid(organizationId)) {
    return null;
  }

  // The actor comes from the server's identity source. The requested organization can come from the caller.
  const { rows } = await database.query<OrganizationMembership>(
    `SELECT user_id AS "userId", organization_id AS "organizationId", role
     FROM memberships
     WHERE user_id = $1 AND organization_id = $2`,
    [actor.userId, organizationId],
  );

  return rows[0] ?? null;
}
