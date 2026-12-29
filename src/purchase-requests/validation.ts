import type { PurchaseRequestInput, RequirementInput } from "./storage.ts";

type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; field: string; message: string };

const operators = new Set(["eq", "gt", "gte", "lt", "lte"]);
const decimalPattern = /^[+-]?\d+(?:\.\d+)?$/;
const invalidTextPattern = /[\u0000\uD800-\uDFFF]/u;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string | null {
  if (typeof value !== "string" || invalidTextPattern.test(value)) {
    return null;
  }

  return value.trim() || null;
}

function invalid(field: string, message: string): ValidationResult<never> {
  return { ok: false, field, message };
}

function validateRequirement(input: unknown, index: number): ValidationResult<RequirementInput> {
  const path = `requirements[${index}]`;
  if (!isObject(input)) {
    return invalid(path, "Each requirement must be an object.");
  }

  const field = readText(input.field);
  if (!field) {
    return invalid(`${path}.field`, "Enter a requirement field.");
  }

  const operator = readText(input.operator);
  if (!operator || !operators.has(operator)) {
    return invalid(`${path}.operator`, "Use eq, gt, gte, lt, or lte.");
  }

  const value = typeof input.value === "string" ? readText(input.value) : input.value;
  if (typeof value !== "string" && typeof value !== "boolean" && (typeof value !== "number" || !Number.isFinite(value))) {
    return invalid(`${path}.value`, "Enter a finite number, nonempty text, or a boolean.");
  }

  if (operator !== "eq" && typeof value !== "number" && (typeof value !== "string" || !decimalPattern.test(value))) {
    return invalid(`${path}.value`, "Enter a finite number or decimal string for this comparison.");
  }

  const unit = input.unit == null ? null : readText(input.unit);
  if (input.unit != null && unit === null) {
    return invalid(`${path}.unit`, "Enter a nonempty unit or omit it.");
  }

  const priority = input.priority;
  if (priority !== "mandatory" && priority !== "preferred") {
    return invalid(`${path}.priority`, "Use mandatory or preferred.");
  }

  return { ok: true, value: { field, operator, value, unit, priority } };
}

export function validatePurchaseRequest(input: unknown): ValidationResult<PurchaseRequestInput> {
  if (!isObject(input)) {
    return invalid("body", "Send a JSON object.");
  }

  const title = readText(input.title);
  if (!title) {
    return invalid("title", "Enter a purchase request title.");
  }

  const currency = input.currency == null ? null : readText(input.currency);
  if (input.currency != null && (!currency || !/^[A-Z]{3}$/.test(currency))) {
    return invalid("currency", "Use a three-letter uppercase currency code, such as LKR.");
  }

  if (!Array.isArray(input.requirements)) {
    return invalid("requirements", "Send an array of requirements.");
  }

  const requirements: RequirementInput[] = [];
  for (const [index, requirement] of input.requirements.entries()) {
    const result = validateRequirement(requirement, index);
    if (!result.ok) {
      return result;
    }
    requirements.push(result.value);
  }

  return { ok: true, value: { title, currency, requirements } };
}
