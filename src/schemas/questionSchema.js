/**
 * JSON Schema (Draft 2020-12) validators, enums, and ProcessingRecord helpers for Pi-QBP.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SCHEMA_JSON_PATH = path.resolve(__dirname, "../../schemas/question_schema.json");
export const OPTION_LABELS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/**
 * Return current UTC timestamp in ISO-8601 format.
 * @returns {string}
 */
export function utcNowIso() {
  return new Date().toISOString();
}

/**
 * Convert 0-based option index (0..25) to uppercase letter (A..Z).
 * @param {number} index
 * @returns {string}
 */
export function optionIndexToLabel(index) {
  if (!Number.isInteger(index) || index < 0 || index >= OPTION_LABELS.length) {
    throw new Error(`Option index out of range (0..25): ${index}`);
  }
  return OPTION_LABELS[index];
}

/**
 * Convert option letter (A..Z) to 0-based index (0..25).
 * @param {string} label
 * @returns {number}
 */
export function optionLabelToIndex(label) {
  const cleaned = String(label ?? "").trim().toUpperCase();
  if (cleaned.length !== 1 || !OPTION_LABELS.includes(cleaned)) {
    throw new Error(`Invalid option label: ${JSON.stringify(label)}`);
  }
  return OPTION_LABELS.indexOf(cleaned);
}

export const RightsStatus = Object.freeze({
  UNKNOWN: "UNKNOWN",
  LICENSED: "LICENSED",
  ORIGINAL: "ORIGINAL",
  PUBLIC_DOMAIN: "PUBLIC_DOMAIN",
  PERMISSION_PENDING: "PERMISSION_PENDING",
  PROHIBITED: "PROHIBITED",
});

export const CLEARED_RIGHTS_STATUSES = new Set([
  RightsStatus.LICENSED,
  RightsStatus.ORIGINAL,
  RightsStatus.PUBLIC_DOMAIN,
]);

export function isRightsCleared(status) {
  return CLEARED_RIGHTS_STATUSES.has(status);
}

export const DecisionCategory = Object.freeze({
  APPROVED_FOR_STAGING: "APPROVED_FOR_STAGING",
  REVIEW_REQUIRED: "REVIEW_REQUIRED",
  REJECTED: "REJECTED",
});

export const CheckStatus = Object.freeze({
  PASS: "PASS",
  WARN: "WARN",
  FAIL: "FAIL",
  SKIPPED: "SKIPPED",
});

export const VerificationState = Object.freeze({
  VERIFIED: "VERIFIED",
  UNCERTAIN: "UNCERTAIN",
  FAILED: "FAILED",
});

let _cachedSchema = null;
let _cachedValidator = null;

/**
 * Load the strict target JSON Schema from disk.
 * @returns {object}
 */
export function loadQuestionJsonSchema() {
  if (_cachedSchema) return _cachedSchema;
  const raw = fs.readFileSync(SCHEMA_JSON_PATH, "utf-8");
  _cachedSchema = JSON.parse(raw);
  return _cachedSchema;
}

function getExportValidator() {
  if (_cachedValidator) return _cachedValidator;
  const schema = loadQuestionJsonSchema();
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  _cachedValidator = ajv.compile(schema);
  return _cachedValidator;
}

/**
 * Validate an export payload (`{ questions: [...] }`) against `schemas/question_schema.json`.
 * Returns an array of error strings (empty if valid).
 * @param {object} payload
 * @returns {string[]}
 */
export function validateExportAgainstJsonSchema(payload) {
  const validate = getExportValidator();
  const ok = validate(payload);
  if (ok) return [];
  return (validate.errors ?? []).map((err) => {
    const loc = err.instancePath ? err.instancePath.replace(/^\//, "").replace(/\//g, ".") : "$";
    return `${loc}: ${err.message}`;
  });
}

/**
 * Validate a single 11-field FirebaseQuestion object against JSON Schema + strict MCQ bounds.
 * Returns an array of error strings (empty if valid).
 * @param {object} questionDict
 * @returns {string[]}
 */
export function validateSingleQuestionDict(questionDict) {
  if (!questionDict || typeof questionDict !== "object" || Array.isArray(questionDict)) {
    return ["Question must be a non-null object."];
  }

  const errors = validateExportAgainstJsonSchema({ questions: [questionDict] });
  if (errors.length > 0) {
    return errors;
  }

  // Enforce non-empty trimmed strings (matching Pydantic str_strip_whitespace=True + min_length=1)
  const requiredStrings = [
    "exam",
    "class",
    "subject",
    "topic",
    "difficulty",
    "type",
    "question",
    "correctAnswer",
    "explanation",
  ];
  for (const field of requiredStrings) {
    if (typeof questionDict[field] !== "string" || !questionDict[field].trim()) {
      errors.push(`${field}: must be a non-empty string.`);
    }
  }

  if (Array.isArray(questionDict.options)) {
    for (let i = 0; i < questionDict.options.length; i++) {
      if (typeof questionDict.options[i] !== "string" || !questionDict.options[i].trim()) {
        errors.push(`options.${i}: Options must not contain empty strings.`);
      }
    }
  }

  if (questionDict.type === "MCQ_SINGLE") {
    const opts = Array.isArray(questionDict.options) ? questionDict.options : [];
    if (opts.length < 2) {
      errors.push("MCQ_SINGLE questions must have at least 2 options.");
    } else if (opts.length > OPTION_LABELS.length) {
      errors.push("MCQ_SINGLE questions cannot exceed 26 options.");
    } else {
      const validLabels = OPTION_LABELS.slice(0, opts.length);
      const ans = String(questionDict.correctAnswer ?? "").trim();
      if (!validLabels.includes(ans)) {
        errors.push(
          `correctAnswer ${JSON.stringify(ans)} is not a valid option label for ${opts.length} options (${validLabels[0]}..${validLabels[validLabels.length - 1]}).`
        );
      }
    }
  }

  return errors;
}

/**
 * Build the exact 11-field FirebaseQuestion object.
 * @param {object} data
 */
export function buildFirebaseQuestion(data) {
  return {
    exam: String(data.exam ?? "").trim(),
    class: String(data.class ?? data.class_level ?? "").trim(),
    subject: String(data.subject ?? "").trim(),
    topic: String(data.topic ?? "").trim(),
    difficulty: String(data.difficulty ?? "").trim(),
    type: String(data.type ?? "").trim(),
    question: String(data.question ?? "").trim(),
    options: Array.isArray(data.options)
      ? data.options.map((o) => String(o ?? "").trim()).filter(Boolean)
      : [],
    correctAnswer: String(data.correctAnswer ?? data.correct_answer ?? "").trim(),
    explanation: String(data.explanation ?? "").trim(),
    verified: Boolean(data.verified ?? false),
  };
}

export function createSourceReference({
  source_filename,
  file_sha256,
  file_format,
  dataset_id,
  record_index,
  row_number = null,
  page_number = null,
  sheet_name = null,
  item_ref = null,
  extraction_method = "structured",
  ocr_confidence = null,
  ingested_at = utcNowIso(),
}) {
  return {
    source_filename,
    file_sha256,
    file_format,
    dataset_id,
    record_index,
    row_number,
    page_number,
    sheet_name,
    item_ref,
    extraction_method,
    ocr_confidence,
    ingested_at,
  };
}

export function createRightsInfo({
  status = RightsStatus.UNKNOWN,
  evidence = "",
  source_note = "",
  cleared_by = null,
  cleared_at = null,
} = {}) {
  return {
    status,
    evidence,
    source_note,
    cleared_by,
    cleared_at,
  };
}

export function createRawQuestionRecord({
  record_id,
  source,
  original_question = "",
  original_options = [],
  original_answer = "",
  original_explanation = "",
  original_exam = "",
  original_class = "",
  original_subject = "",
  original_chapter = "",
  original_topic = "",
  original_difficulty = "",
  original_type = "",
  raw_fields = {},
  extraction_warnings = [],
  content_hash = "",
}) {
  return {
    record_id,
    source,
    original_question,
    original_options,
    original_answer,
    original_explanation,
    original_exam,
    original_class,
    original_subject,
    original_chapter,
    original_topic,
    original_difficulty,
    original_type,
    raw_fields,
    extraction_warnings,
    content_hash,
  };
}

export function createTokenUsage({
  prompt_tokens = 0,
  completion_tokens = 0,
  total_tokens = 0,
} = {}) {
  return {
    prompt_tokens,
    completion_tokens,
    total_tokens,
  };
}

export function createPurifiedDraft(fields = {}) {
  return {
    exam: "",
    class_level: "",
    subject: "",
    chapter: "",
    topic: "",
    concepts: [],
    difficulty: "",
    difficulty_calibrated: false,
    type: "",
    question: "",
    options: [],
    correct_answer: "",
    explanation: "",
    explanation_steps: [],
    answer_is_ai_candidate: false,
    explanation_is_ai_candidate: false,
    unresolved_fields: [],
    ambiguity_flags: [],
    suspected_errors: [],
    purification_method: "deterministic",
    model_used: null,
    prompt_version: null,
    token_usage: createTokenUsage(),
    latency_ms: null,
    raw_ai_response_excerpt: null,
    errors: [],
    ...fields,
  };
}

export function createVerificationCheck({
  category,
  name,
  status,
  message,
  details = {},
}) {
  return {
    category,
    name,
    status,
    message,
    details,
  };
}

export function createVerificationSummary(fields = {}) {
  return {
    overall_state: VerificationState.UNCERTAIN,
    checks: [],
    math_verified: false,
    independent_verifier_used: false,
    verifier_model: null,
    verifier_prompt_version: null,
    verifier_answer: null,
    verifier_agreement: null,
    verifier_notes: "",
    duplicate_status: "UNIQUE",
    matched_record_ids: [],
    max_similarity: 0.0,
    rights_passed: false,
    verified_at: utcNowIso(),
    ...fields,
  };
}

export function createQualityDecision(fields = {}) {
  return {
    category: DecisionCategory.REVIEW_REQUIRED,
    score: 0.0,
    score_breakdown: {},
    critical_failures: [],
    warnings: [],
    reasons: [],
    calibrated: false,
    decided_at: utcNowIso(),
    ...fields,
  };
}

export function createAuditEvent(actor, action, details = {}) {
  return {
    timestamp: utcNowIso(),
    actor,
    action,
    details,
  };
}

export function createReviewRecord({
  decision,
  notes = "",
  reviewer = "local_reviewer",
  edited_fields = [],
  previous_category = null,
  reviewed_at = utcNowIso(),
}) {
  return {
    decision,
    notes,
    reviewer,
    edited_fields,
    previous_category,
    reviewed_at,
  };
}

export function createInitialStats() {
  return {
    attempts: 0,
    correct_attempts: 0,
    skips: 0,
    reports: 0,
    avg_time_seconds: 0.0,
  };
}

export function createProcessingRecord({
  record_id,
  dataset_id,
  stage = "extracted",
  raw,
  purified = null,
  target_question = null,
  candidate_document = null,
  rights = createRightsInfo(),
  verification = null,
  quality = null,
  stats = createInitialStats(),
  review = null,
  audit_log = [],
}) {
  const now = utcNowIso();
  return {
    record_id,
    dataset_id,
    stage,
    created_at: now,
    updated_at: now,
    raw,
    purified,
    target_question,
    candidate_document,
    rights,
    verification,
    quality,
    stats,
    review,
    audit_log: [...audit_log],
  };
}

export function addAudit(record, actor, action, details = {}) {
  record.updated_at = utcNowIso();
  if (!Array.isArray(record.audit_log)) {
    record.audit_log = [];
  }
  record.audit_log.push(createAuditEvent(actor, action, details));
  return record;
}
