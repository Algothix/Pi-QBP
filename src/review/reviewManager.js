/**
 * Human review workflow, manual editing, rights clearance, and immutable audit logging.
 */

import fs from "node:fs";
import path from "node:path";
import { getLogger } from "../config.js";
import { saveCategorizedRecord } from "../engines/pipeline.js";
import { buildCandidateFirebaseDict, verifyRecord } from "../engines/verifier.js";
import {
  DecisionCategory,
  RightsStatus,
  addAudit,
  buildFirebaseQuestion,
  createPurifiedDraft,
  createQualityDecision,
  createReviewRecord,
  isRightsCleared,
  utcNowIso,
  validateSingleQuestionDict,
} from "../schemas/questionSchema.js";

const logger = getLogger("qbp.review");

export class ReviewActionError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReviewActionError";
  }
}

function appendCentralAudit(config, payload) {
  fs.mkdirSync(config.paths.audit_dir, { recursive: true });
  const logPath = path.join(config.paths.audit_dir, "review_audit.jsonl");
  fs.appendFileSync(logPath, `${JSON.stringify(payload)}\n`, "utf-8");
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Apply a human reviewer decision and optional edits without mutating `record.raw`.
 *
 * @param {object} record
 * @param {object} config
 * @param {object} opts
 * @returns {Promise<object>}
 */
export async function applyReviewAction(
  record,
  config,
  {
    decision,
    reviewer = "local_reviewer",
    notes = "",
    updates = null,
    rightsStatus = null,
    rightsEvidence = null,
    rights_status = null,
    rights_evidence = null,
    persist = true,
  } = {}
) {
  if (!Object.values(DecisionCategory).includes(decision)) {
    throw new ReviewActionError(`Invalid review decision: ${JSON.stringify(decision)}`);
  }

  const effectiveReviewer = String(reviewer ?? "").trim() || "local_reviewer";
  const effectiveNotes = String(notes ?? "").trim();
  const effectiveRightsStatus = rightsStatus ?? rights_status;
  const effectiveRightsEvidence = rightsEvidence ?? rights_evidence;

  const previousCategory = record.quality?.category ?? null;
  const draft = record.purified
    ? { ...record.purified, options: [...(record.purified.options ?? [])] }
    : createPurifiedDraft({
        question: record.raw?.original_question ?? "",
        options: [...(record.raw?.original_options ?? [])],
        correct_answer: record.raw?.original_answer ?? "",
        explanation: record.raw?.original_explanation ?? "",
        purification_method: "human",
      });

  const editedFields = [];
  if (updates && typeof updates === "object") {
    const fieldMap = {
      exam: "exam",
      class: "class_level",
      class_level: "class_level",
      subject: "subject",
      chapter: "chapter",
      topic: "topic",
      difficulty: "difficulty",
      type: "type",
      question: "question",
      options: "options",
      correctAnswer: "correct_answer",
      correct_answer: "correct_answer",
      explanation: "explanation",
    };

    for (const [key, newVal] of Object.entries(updates)) {
      const attr = fieldMap[key];
      if (!attr) continue;
      const oldVal = draft[attr];
      let cleanedVal;
      if (attr === "options") {
        if (Array.isArray(newVal)) {
          cleanedVal = newVal.map((o) => String(o ?? "").trim()).filter(Boolean);
        } else if (typeof newVal === "string") {
          cleanedVal = newVal
            .split(/\r?\n/)
            .map((o) => o.trim())
            .filter(Boolean);
        } else {
          continue;
        }
        if (!arraysEqual(cleanedVal, oldVal ?? [])) {
          draft[attr] = cleanedVal;
          editedFields.push(key);
        }
      } else {
        cleanedVal = newVal !== null && newVal !== undefined ? String(newVal).trim() : "";
        if (cleanedVal !== oldVal) {
          draft[attr] = cleanedVal;
          editedFields.push(key);
          if (attr === "correct_answer") {
            draft.answer_is_ai_candidate = false;
          }
          if (attr === "explanation") {
            draft.explanation_is_ai_candidate = false;
          }
        }
      }
    }

    if (editedFields.length > 0) {
      draft.purification_method = "human";
      draft.unresolved_fields = (draft.unresolved_fields ?? []).filter(
        (f) => !editedFields.includes(f)
      );
    }
  }

  record.purified = draft;

  // Update rights ONLY via explicit human action
  if (effectiveRightsStatus !== null && effectiveRightsStatus !== undefined) {
    if (!Object.values(RightsStatus).includes(effectiveRightsStatus)) {
      throw new ReviewActionError(
        `Invalid rights status: ${JSON.stringify(effectiveRightsStatus)}`
      );
    }
  }

  if (
    (effectiveRightsStatus !== null && effectiveRightsStatus !== undefined) ||
    (effectiveRightsEvidence !== null && effectiveRightsEvidence !== undefined)
  ) {
    const newStatus = effectiveRightsStatus ?? record.rights.status;
    const newEvidence =
      effectiveRightsEvidence !== null && effectiveRightsEvidence !== undefined
        ? String(effectiveRightsEvidence).trim()
        : String(record.rights.evidence ?? "");

    if (newStatus !== record.rights.status || newEvidence !== record.rights.evidence) {
      record.rights.status = newStatus;
      record.rights.evidence = newEvidence;
      editedFields.push("rights");
      if (isRightsCleared(newStatus) && newEvidence) {
        record.rights.cleared_by = effectiveReviewer;
        record.rights.cleared_at = utcNowIso();
        record.rights.source_note = "Authorized human rights clearance.";
      } else {
        record.rights.cleared_by = null;
        record.rights.cleared_at = null;
      }
    }
  }

  // Enforce rights & strict schema invariants before APPROVED_FOR_STAGING
  if (decision === DecisionCategory.APPROVED_FOR_STAGING) {
    if (record.rights.status === RightsStatus.PROHIBITED) {
      throw new ReviewActionError("Cannot approve a record with PROHIBITED rights status.");
    }
    if (!isRightsCleared(record.rights.status) || !String(record.rights.evidence ?? "").trim()) {
      throw new ReviewActionError(
        "Rights must be set to LICENSED, ORIGINAL, or PUBLIC_DOMAIN with documented evidence before approving for staging."
      );
    }

    const candidate = buildCandidateFirebaseDict(record);
    candidate.verified = true;
    const schemaErrors = validateSingleQuestionDict(candidate);
    if (schemaErrors.length > 0) {
      throw new ReviewActionError(
        `Cannot approve for staging; schema validation failed: ${schemaErrors.join("; ")}`
      );
    }
    const targetQ = buildFirebaseQuestion(candidate);
    record.candidate_document = candidate;
    record.target_question = targetQ;
    await verifyRecord(record, config.schema);
  } else {
    const candidate = buildCandidateFirebaseDict(record);
    candidate.verified = false;
    record.candidate_document = candidate;
    const schemaErrors = validateSingleQuestionDict(candidate);
    record.target_question = schemaErrors.length === 0 ? buildFirebaseQuestion(candidate) : null;
    await verifyRecord(record, config.schema);
  }

  // Update quality decision to reflect authorized human decision
  const priorScore = record.quality?.score ?? 0.0;
  const priorBreakdown = record.quality?.score_breakdown ?? {};
  record.quality = createQualityDecision({
    category: decision,
    score: priorScore,
    score_breakdown: priorBreakdown,
    critical_failures:
      decision === DecisionCategory.APPROVED_FOR_STAGING
        ? []
        : (record.quality?.critical_failures ?? []),
    warnings: record.quality?.warnings ?? [],
    reasons: [
      `Human review decision by '${effectiveReviewer}': ${decision}.` +
        (effectiveNotes ? ` Notes: ${effectiveNotes}` : ""),
    ],
    calibrated: false,
  });

  record.review = createReviewRecord({
    decision,
    notes: effectiveNotes,
    reviewer: effectiveReviewer,
    edited_fields: editedFields,
    previous_category: previousCategory,
  });
  record.stage = decision.toLowerCase();

  const auditDetails = {
    decision,
    previous_category: previousCategory,
    edited_fields: editedFields,
    notes: effectiveNotes,
    rights_status: record.rights.status,
  };
  addAudit(record, `reviewer:${effectiveReviewer}`, "human_review", auditDetails);

  appendCentralAudit(config, {
    timestamp: utcNowIso(),
    record_id: record.record_id,
    dataset_id: record.dataset_id,
    source_filename: record.raw?.source?.source_filename ?? "",
    reviewer: effectiveReviewer,
    ...auditDetails,
  });

  if (persist) {
    saveCategorizedRecord(record, config);
  }

  logger.info(
    `Review recorded for ${record.record_id}: ${previousCategory ?? "none"} -> ${decision} (edited=${JSON.stringify(editedFields)})`
  );
  return record;
}
