/**
 * Processing, quality, and provenance/audit report exporter.
 */

import fs from "node:fs";
import path from "node:path";
import { DecisionCategory, isRightsCleared, utcNowIso } from "../schemas/questionSchema.js";

/**
 * Generate a transparent processing + provenance + audit report.
 *
 * @param {object[]} records
 * @returns {object}
 */
export function buildProcessingReport(records) {
  const ordered = [...(records ?? [])].sort((a, b) => {
    const dsCmp = String(a.dataset_id ?? "").localeCompare(String(b.dataset_id ?? ""));
    if (dsCmp !== 0) return dsCmp;
    const idxA = Number(a.raw?.source?.record_index ?? 0);
    const idxB = Number(b.raw?.source?.record_index ?? 0);
    if (idxA !== idxB) return idxA - idxB;
    return String(a.record_id ?? "").localeCompare(String(b.record_id ?? ""));
  });

  const approved = ordered.filter(
    (r) => r.quality?.category === DecisionCategory.APPROVED_FOR_STAGING
  ).length;
  const review = ordered.filter(
    (r) => r.quality?.category === DecisionCategory.REVIEW_REQUIRED
  ).length;
  const rejected = ordered.filter(
    (r) => r.quality?.category === DecisionCategory.REJECTED
  ).length;
  const mathVerified = ordered.filter((r) => Boolean(r.verification?.math_verified)).length;
  const rightsCleared = ordered.filter(
    (r) => isRightsCleared(r.rights?.status) && Boolean(String(r.rights?.evidence ?? "").trim())
  ).length;
  const aiCandidateAnswers = ordered.filter(
    (r) => Boolean(r.purified?.answer_is_ai_candidate)
  ).length;

  const datasets = [...new Set(ordered.map((r) => r.dataset_id).filter(Boolean))].sort();
  const sources = [
    ...new Set(ordered.map((r) => r.raw?.source?.source_filename).filter(Boolean)),
  ].sort();
  const modelsUsed = [
    ...new Set(ordered.map((r) => r.purified?.model_used).filter(Boolean)),
  ].sort();

  const items = ordered.map((rec) => ({
    record_id: rec.record_id,
    dataset_id: rec.dataset_id,
    source: rec.raw?.source ?? null,
    rights: rec.rights ?? null,
    decision: rec.quality?.category ?? null,
    quality_score: rec.quality?.score ?? 0.0,
    critical_failures: rec.quality?.critical_failures ?? [],
    warnings: rec.quality?.warnings ?? [],
    verified_flag: rec.target_question ? Boolean(rec.target_question.verified) : false,
    verification_state: rec.verification?.overall_state ?? null,
    math_verified: rec.verification ? Boolean(rec.verification.math_verified) : false,
    duplicate_status: rec.verification?.duplicate_status ?? null,
    model_used: rec.purified?.model_used ?? null,
    prompt_version: rec.purified?.prompt_version ?? null,
    answer_is_ai_candidate: rec.purified ? Boolean(rec.purified.answer_is_ai_candidate) : false,
    explanation_is_ai_candidate: rec.purified
      ? Boolean(rec.purified.explanation_is_ai_candidate)
      : false,
    difficulty_calibrated: rec.purified ? Boolean(rec.purified.difficulty_calibrated) : false,
    stats: rec.stats ?? null,
    review: rec.review ?? null,
    audit_events: Array.isArray(rec.audit_log) ? rec.audit_log.length : 0,
  }));

  return {
    generated_at: utcNowIso(),
    schema_note:
      "The strict Firebase question document schema does not store provenance, rights evidence, model names, or audit history. Keep this companion report with every staging export.",
    summary: {
      total_records: ordered.length,
      datasets,
      source_files: sources,
      approved_for_staging: approved,
      review_required: review,
      rejected,
      math_verified: mathVerified,
      rights_cleared: rightsCleared,
      ai_candidate_answers: aiCandidateAnswers,
      models_used: modelsUsed,
    },
    records: items,
  };
}

/**
 * Write processing report as UTF-8 JSON.
 *
 * @param {object} report
 * @param {string} outputPath
 * @returns {string}
 */
export function writeProcessingReport(report, outputPath) {
  const resolved = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(report, null, 2), "utf-8");
  return resolved;
}
