import type { Pool } from "pg";
import { isUuid, type AuthenticatedActor } from "../auth/organization-access.ts";

export type RequirementInput = {
  field: string;
  operator: string;
  value: string | number | boolean;
  unit?: string | null;
  priority: "mandatory" | "preferred";
};

export type PurchaseRequestInput = {
  title: string;
  currency?: string | null;
  requirements: readonly RequirementInput[];
};

export type PurchaseRequestSummary = {
  purchaseRequestId: string;
  requirementsRevision: number;
};

type StoredPurchaseRequest = PurchaseRequestSummary & {
  organizationId: string;
  createdBy: string;
  title: string;
  currency: string | null;
  requirements: (RequirementInput & { id: string; unit: string | null })[];
};

export async function createPurchaseRequest(
  database: Pick<Pool, "query">,
  actor: AuthenticatedActor,
  organizationId: string,
  input: PurchaseRequestInput,
): Promise<PurchaseRequestSummary | null> {
  if (!isUuid(actor.userId) || !isUuid(organizationId)) {
    return null;
  }

  // Both inserts run in one statement. If a requirement fails, the request insert is rolled back too.
  const { rows } = await database.query<PurchaseRequestSummary>(
    `WITH organization_access AS (
       SELECT organization_id, user_id
       FROM memberships
       WHERE user_id = $1 AND organization_id = $2
       FOR KEY SHARE
     ), saved_request AS (
       INSERT INTO purchase_requests (organization_id, created_by, title, currency)
       SELECT organization_id, user_id, $3, $4
       FROM organization_access
       RETURNING id, requirements_revision
     ), saved_requirements AS (
       INSERT INTO requirements (purchase_request_id, field, operator, expected_value, unit, priority)
       SELECT saved_request.id, requirement.field, requirement.operator, requirement.value,
              requirement.unit, requirement.priority
       FROM saved_request
       CROSS JOIN jsonb_to_recordset($5::jsonb) AS requirement(
         field text, operator text, value jsonb, unit text, priority requirement_priority
       )
     )
     SELECT id AS "purchaseRequestId", requirements_revision AS "requirementsRevision"
     FROM saved_request`,
    [actor.userId, organizationId, input.title, input.currency ?? null, JSON.stringify(input.requirements)],
  );

  return rows[0] ?? null;
}

export async function readPurchaseRequest(
  database: Pick<Pool, "query">,
  actor: AuthenticatedActor,
  organizationId: string,
  purchaseRequestId: string,
): Promise<StoredPurchaseRequest | null> {
  if (!isUuid(actor.userId) || !isUuid(organizationId) || !isUuid(purchaseRequestId)) {
    return null;
  }

  const { rows } = await database.query<StoredPurchaseRequest>(
    `SELECT request.id AS "purchaseRequestId", request.organization_id AS "organizationId",
            request.created_by AS "createdBy", request.title, request.currency,
            request.requirements_revision AS "requirementsRevision",
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object(
                'id', requirement.id,
                'field', requirement.field,
                'operator', requirement.operator,
                'value', requirement.expected_value,
                'unit', requirement.unit,
                'priority', requirement.priority
              ) ORDER BY requirement.field, requirement.operator, requirement.id)
              FROM requirements AS requirement
              WHERE requirement.purchase_request_id = request.id
            ), '[]'::jsonb) AS requirements
     FROM purchase_requests AS request
     JOIN memberships AS membership ON membership.organization_id = request.organization_id
     WHERE membership.user_id = $1 AND request.organization_id = $2 AND request.id = $3`,
    [actor.userId, organizationId, purchaseRequestId],
  );

  return rows[0] ?? null;
}
