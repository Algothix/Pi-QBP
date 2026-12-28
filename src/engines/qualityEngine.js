/**
 * Quality decision engine separating critical failures from numerical scores.
 * A numerical quality score can NEVER override a critical failure or rights block.
 */

import {
  CheckStatus,
  DecisionCategory,
  RightsStatus,
  VerificationState,
  addAudit,
  buildFirebaseQuestion,
  createQualityDecision,
  validateSingleQuestionDict,
} from '../schemas/questionSchema.js';

/**
 * Classify a verified record into APPROVED_FOR_STAGING, REVIEW_REQUIRED, or REJECTED.
 */
export function decideQuality(record) {
  const ver = record.verification;
  const draft = record.purified;

  const criticalFailures = [];
  const warnings = [];
  let reasons = [];

  if (!draft || !ver) {
    criticalFailures.push('Missing purified draft or verification summary.');
    const decision = createQualityDecision({
      category: DecisionCategory.REJECTED,
      score: 0.0,
      score_breakdown: {},
      critical_failures: criticalFailures,
      reasons: ['Unrecoverable pipeline state: draft or verification missing.'],
      calibrated: false,
    });
    record.quality = decision;
    record.target_question = null;
    record.stage = 'decided';
    return decision;
  }

  // Transparent scoring breakdown (max 100)
  const breakdown = {
    structural: 25.0,
    mcq_or_format: 20.0,
    academic_and_math: 25.0,
    provenance_and_rights: 15.0,
    uniqueness: 15.0,
  };

  const rejectTriggers = [];
  const reviewTriggers = [];

  // Check raw unrecoverable extraction failure
  if (!String(draft.question ?? '').trim()) {
    rejectTriggers.push('Empty question text (unrecoverable extraction error).');
    breakdown.structural = 0.0;
  }

  // Check prohibited rights status
  if (record.rights?.status === RightsStatus.PROHIBITED) {
    rejectTriggers.push('Content rights status is PROHIBITED.');
    breakdown.provenance_and_rights = 0.0;
  }

  for (const chk of ver.checks ?? []) {
    if (chk.status === CheckStatus.FAIL) {
      criticalFailures.push(`[${chk.category}/${chk.name}] ${chk.message}`);
      if (chk.name === 'firebase_schema') {
        breakdown.structural = 0.0;
        if (!String(draft.question ?? '').trim()) {
          rejectTriggers.push(chk.message);
        } else {
          reviewTriggers.push(chk.message);
        }
      } else if (
        chk.name === 'math_check' ||
        chk.name === 'sympy_check' ||
        chk.name === 'explanation_option_alignment'
      ) {
        breakdown.academic_and_math = Math.max(0.0, breakdown.academic_and_math - 20.0);
        reviewTriggers.push(chk.message);
      } else if (chk.name === 'independent_blind_solve') {
        breakdown.academic_and_math = Math.max(0.0, breakdown.academic_and_math - 15.0);
        reviewTriggers.push(chk.message);
      } else if (
        chk.name === 'duplicate_options' ||
        chk.name === 'answer_option_id' ||
        chk.name === 'option_count'
      ) {
        breakdown.mcq_or_format = 0.0;
        reviewTriggers.push(chk.message);
      } else if (chk.name === 'duplicate_detection') {
        breakdown.uniqueness = 0.0;
        reviewTriggers.push(chk.message);
      } else if (chk.name === 'rights_and_provenance') {
        breakdown.provenance_and_rights = 0.0;
        if (record.rights?.status === RightsStatus.PROHIBITED) {
          rejectTriggers.push(chk.message);
        } else {
          reviewTriggers.push(chk.message);
        }
      } else {
        reviewTriggers.push(chk.message);
      }
    } else if (chk.status === CheckStatus.WARN) {
      warnings.push(`[${chk.category}/${chk.name}] ${chk.message}`);
      if (chk.category === 'rights') {
        breakdown.provenance_and_rights = 5.0;
        reviewTriggers.push(chk.message);
      } else if (chk.category === 'duplicate') {
        breakdown.uniqueness = 8.0;
        reviewTriggers.push(chk.message);
      } else if (chk.category === 'academic') {
        breakdown.academic_and_math = Math.max(0.0, breakdown.academic_and_math - 8.0);
        reviewTriggers.push(chk.message);
      } else if (chk.category === 'mcq') {
        breakdown.mcq_or_format = Math.max(0.0, breakdown.mcq_or_format - 7.0);
        reviewTriggers.push(chk.message);
      } else if (chk.category === 'structural') {
        breakdown.structural = Math.max(0.0, breakdown.structural - 5.0);
        reviewTriggers.push(chk.message);
      }
    }
  }

  const totalScore =
    Math.round(
      Object.values(breakdown).reduce((acc, v) => acc + v, 0) * 10
    ) / 10;

  let category;
  if (rejectTriggers.length > 0) {
    category = DecisionCategory.REJECTED;
    reasons = rejectTriggers;
  } else if (
    criticalFailures.length > 0 ||
    reviewTriggers.length > 0 ||
    !ver.rights_passed
  ) {
    category = DecisionCategory.REVIEW_REQUIRED;
    reasons = [...criticalFailures, ...reviewTriggers];
    if (!ver.rights_passed && !reasons.some((r) => r.toLowerCase().includes('rights'))) {
      reasons.push('Rights status is not cleared with documented evidence.');
    }
  } else {
    category = DecisionCategory.APPROVED_FOR_STAGING;
    reasons = [
      'Passed all required automated checks with cleared provenance and no unresolved issues.',
    ];
  }

  // Build strict FirebaseQuestion only if candidate_document validates cleanly
  let targetQ = null;
  if (record.candidate_document) {
    const isVerified =
      category === DecisionCategory.APPROVED_FOR_STAGING &&
      ver.overall_state === VerificationState.VERIFIED &&
      !draft.answer_is_ai_candidate &&
      ver.rights_passed;

    const candidate = buildFirebaseQuestion({
      ...record.candidate_document,
      verified: isVerified,
    });

    const validationErrors = validateSingleQuestionDict(candidate);
    if (validationErrors.length === 0) {
      targetQ = candidate;
    } else {
      targetQ = null;
      if (category === DecisionCategory.APPROVED_FOR_STAGING) {
        category = DecisionCategory.REVIEW_REQUIRED;
        reasons.push(
          `Failed final FirebaseQuestion schema validation: ${validationErrors[0]}`
        );
      }
    }
  }

  const decision = createQualityDecision({
    category,
    score: totalScore,
    score_breakdown: breakdown,
    critical_failures: criticalFailures,
    warnings,
    reasons,
    calibrated: false,
  });

  record.quality = decision;
  record.target_question = targetQ;
  record.stage = category.toLowerCase();
  addAudit(record, 'quality_engine', 'quality_decided', {
    category,
    score: totalScore,
    critical_failures_count: criticalFailures.length,
    warnings_count: warnings.length,
    verified_flag: targetQ ? Boolean(targetQ.verified) : false,
  });

  return decision;
}
