/**
 * Deterministic, schema-strict JSON and JSONL exporters (export-only, no Firebase writes).
 */

import fs from "node:fs";
import path from "node:path";
import { getLogger } from "../config.js";
import { buildCandidateFirebaseDict } from "../engines/verifier.js";
import {
  DecisionCategory,
  buildFirebaseQuestion,
  validateExportAgainstJsonSchema,
  validateSingleQuestionDict,
} from "../schemas/questionSchema.js";

const logger = getLogger("qbp.exporters.json");

export class ExportValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ExportValidationError";
  }
}

function sortRecordsDeterministic(records) {
  return [...(records ?? [])].sort((a, b) => {
    const dsCmp = String(a.dataset_id ?? "").localeCompare(String(b.dataset_id ?? ""));
    if (dsCmp !== 0) return dsCmp;
    const idxA = Number(a.raw?.source?.record_index ?? 0);
    const idxB = Number(b.raw?.source?.record_index ?? 0);
    if (idxA !== idxB) return idxA - idxB;
    return String(a.record_id ?? "").localeCompare(String(b.record_id ?? ""));
  });
}

function recordToValidatedFirebaseQuestion(
  record,
  { forceVerifiedFalseIfUnapproved = true } = {}
) {
  let qDict = record.target_question
    ? buildFirebaseQuestion(record.target_question)
    : buildCandidateFirebaseDict(record);

  if (!qDict || Object.keys(qDict).length === 0) {
    return { question: null, error: "No candidate question data available." };
  }

  const isApproved = record.quality?.category === DecisionCategory.APPROVED_FOR_STAGING;
  if (forceVerifiedFalseIfUnapproved && !isApproved) {
    qDict = { ...qDict, verified: false };
  }

  const errors = validateSingleQuestionDict(qDict);
  if (errors.length > 0) {
    return { question: null, error: errors.join("; ") };
  }

  return { question: buildFirebaseQuestion(qDict), error: null };
}

function stableJsonLine(obj) {
  const sorted = {};
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = obj[key];
  }
  return JSON.stringify(sorted);
}

/**
 * Build deterministic UTF-8 Firebase-compatible JSON `{"questions": [...]}`.
 *
 * @param {object[]} records
 * @param {object} [opts]
 * @returns {{ content: string, exported_count: number, skipped_count: number, skipped_reasons: object[], schema_valid: boolean, validation_errors: string[] }}
 */
export function buildFirebaseJsonExport(records, { strictFailOnInvalid = false } = {}) {
  const ordered = sortRecordsDeterministic(records);
  const validQuestions = [];
  const skipped = [];

  for (const rec of ordered) {
    const { question, error } = recordToValidatedFirebaseQuestion(rec);
    if (!question) {
      const reason = error || "Unknown validation error.";
      skipped.push({ record_id: rec.record_id, reason });
      if (strictFailOnInvalid) {
        throw new ExportValidationError(
          `Record ${rec.record_id} failed target schema validation: ${reason}`
        );
      }
      continue;
    }
    validQuestions.push(question);
  }

  const payload = { questions: validQuestions };
  const schemaErrors = validateExportAgainstJsonSchema(payload);

  if (schemaErrors.length > 0 && strictFailOnInvalid) {
    throw new ExportValidationError(
      `Export failed JSON Schema validation: ${schemaErrors.slice(0, 5).join("; ")}`
    );
  }

  const content = JSON.stringify(payload, null, 2);
  return {
    content,
    exported_count: validQuestions.length,
    skipped_count: skipped.length,
    skipped_reasons: skipped,
    schema_valid: schemaErrors.length === 0,
    validation_errors: schemaErrors,
  };
}

/**
 * Build deterministic UTF-8 JSONL where every line validates against the target schema.
 *
 * @param {object[]} records
 * @param {object} [opts]
 * @returns {{ content: string, exported_count: number, skipped_count: number, skipped_reasons: object[], schema_valid: boolean, validation_errors: string[] }}
 */
export function buildFirebaseJsonlExport(records, { strictFailOnInvalid = false } = {}) {
  const ordered = sortRecordsDeterministic(records);
  const lines = [];
  const skipped = [];
  const errors = [];

  for (const rec of ordered) {
    const { question, error } = recordToValidatedFirebaseQuestion(rec);
    if (!question) {
      const reason = error || "Unknown validation error.";
      skipped.push({ record_id: rec.record_id, reason });
      if (strictFailOnInvalid) {
        throw new ExportValidationError(
          `Record ${rec.record_id} failed target schema validation: ${reason}`
        );
      }
      continue;
    }

    const itemErrs = validateExportAgainstJsonSchema({ questions: [question] });
    if (itemErrs.length > 0) {
      for (const e of itemErrs) {
        errors.push(`${rec.record_id}: ${e}`);
      }
      if (strictFailOnInvalid) {
        throw new ExportValidationError(
          `Record ${rec.record_id} failed JSON Schema validation: ${itemErrs.join("; ")}`
        );
      }
      skipped.push({ record_id: rec.record_id, reason: itemErrs.join("; ") });
      continue;
    }

    lines.push(stableJsonLine(question));
  }

  return {
    content: lines.length > 0 ? `${lines.join("\n")}\n` : "",
    exported_count: lines.length,
    skipped_count: skipped.length,
    skipped_reasons: skipped,
    schema_valid: errors.length === 0,
    validation_errors: errors,
  };
}

/**
 * Write validated export content using UTF-8 encoding.
 *
 * @param {{ content: string, exported_count: number, skipped_count: number, schema_valid: boolean }} bundle
 * @param {string} outputPath
 * @returns {string}
 */
export function writeExportFile(bundle, outputPath) {
  const resolved = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, bundle.content, "utf-8");
  logger.info(
    `Wrote export ${path.basename(resolved)} (exported=${bundle.exported_count}, skipped=${bundle.skipped_count}, schema_valid=${bundle.schema_valid})`
  );
  return resolved;
}

/**
 * Export full traceable QBP records (including raw source, verification, and audit log).
 *
 * @param {object[]} records
 * @param {object} [opts]
 * @returns {string}
 */
export function buildInternalRecordsExport(records, { asJsonl = false } = {}) {
  const ordered = sortRecordsDeterministic(records);
  if (asJsonl) {
    return ordered.length > 0
      ? `${ordered.map((d) => JSON.stringify(d)).join("\n")}\n`
      : "";
  }
  return JSON.stringify(ordered, null, 2);
}
