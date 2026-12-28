/**
 * Independent 6-layer verification engine for Pi-QBP:
 * 1. Structural (JSON Schema + enums)
 * 2. Mathematical (mathjs deterministic checks)
 * 3. MCQ (option count, uniqueness, equivalent options, answer ID, explanation alignment)
 * 4. Academic (AI candidate flags, suspected errors, optional independent blind-solve)
 * 5. Duplicate (exact / near-duplicate / variant)
 * 6. Rights & provenance
 */

import { VERIFIER_PROMPT_VERSION, getLogger } from '../config.js';
import { ProviderError } from '../providers/baseProvider.js';
import {
  CheckStatus,
  RightsStatus,
  VerificationState,
  addAudit,
  createVerificationCheck,
  createVerificationSummary,
  isRightsCleared,
  optionIndexToLabel,
  optionLabelToIndex,
  validateSingleQuestionDict,
} from '../schemas/questionSchema.js';
import { verifyMathClaims } from './mathChecker.js';

const logger = getLogger('qbp.verifier');

const VERIFIER_SYSTEM_PROMPT =
  'You are an independent academic verifier performing a BLIND solve.\n' +
  'Solve the question strictly from first principles WITHOUT assuming any prior answer.\n' +
  'Return ONLY JSON:\n' +
  '{\n' +
  '  "answer": string,\n' +
  '  "confidence": "high" | "medium" | "low",\n' +
  '  "reasoning": string,\n' +
  '  "ambiguity_or_error": string\n' +
  '}';

/**
 * Construct the exact 11-field target Firebase dictionary from purified draft.
 */
export function buildCandidateFirebaseDict(record) {
  const d = record?.purified;
  if (!d) return {};
  return {
    exam: d.exam,
    class: d.class_level,
    subject: d.subject,
    topic: d.topic,
    difficulty: d.difficulty,
    type: d.type,
    question: d.question,
    options: [...(d.options ?? [])],
    correctAnswer: d.correct_answer,
    explanation: d.explanation,
    verified: false, // Always starts false until quality engine approves
  };
}

function checkStructural(candidate, schema) {
  const checks = [];
  const schemaErrors = validateSingleQuestionDict(candidate);
  if (schemaErrors.length > 0) {
    checks.push(
      createVerificationCheck({
        category: 'structural',
        name: 'firebase_schema',
        status: CheckStatus.FAIL,
        message: `Schema validation failed: ${schemaErrors.slice(0, 5).join('; ')}`,
        details: { errors: schemaErrors },
      })
    );
  } else {
    checks.push(
      createVerificationCheck({
        category: 'structural',
        name: 'firebase_schema',
        status: CheckStatus.PASS,
        message: 'Passed JSON Schema validation with exact target fields.',
      })
    );
  }

  const qtype = String(candidate.type ?? '');
  if (qtype && !schema.confirmed_question_types.includes(qtype)) {
    if (schema.extended_question_types.includes(qtype)) {
      checks.push(
        createVerificationCheck({
          category: 'structural',
          name: 'question_type_confirmation',
          status: CheckStatus.WARN,
          message: `Question type '${qtype}' is a configurable extended assumption, not yet confirmed in the production Firebase schema (confirmed: ${JSON.stringify(schema.confirmed_question_types)}).`,
        })
      );
    } else {
      checks.push(
        createVerificationCheck({
          category: 'structural',
          name: 'question_type_confirmation',
          status: CheckStatus.FAIL,
          message: `Unsupported question type '${qtype}'.`,
        })
      );
    }
  }

  const diff = String(candidate.difficulty ?? '');
  if (diff && !schema.allowed_difficulties.includes(diff)) {
    checks.push(
      createVerificationCheck({
        category: 'structural',
        name: 'difficulty_enum',
        status: CheckStatus.WARN,
        message: `Difficulty '${diff}' is outside configured allowed list ${JSON.stringify(schema.allowed_difficulties)}.`,
      })
    );
  }

  return checks;
}

function checkMcq(options, correctAnswer, qtype, explanation, equivalentPairs) {
  if (qtype !== 'MCQ_SINGLE') {
    return [
      createVerificationCheck({
        category: 'mcq',
        name: 'mcq_checks',
        status: CheckStatus.SKIPPED,
        message: `Skipped MCQ_SINGLE checks for question type '${qtype || 'unknown'}'.`,
      }),
    ];
  }

  const checks = [];
  const opts = Array.isArray(options) ? options : [];
  const labels =
    opts.length <= 26 ? opts.map((_, idx) => optionIndexToLabel(idx)) : [];

  if (opts.length < 2) {
    checks.push(
      createVerificationCheck({
        category: 'mcq',
        name: 'option_count',
        status: CheckStatus.FAIL,
        message: `MCQ_SINGLE requires at least 2 options, found ${opts.length}.`,
      })
    );
    return checks;
  }

  const normOpts = opts.map((o) => String(o ?? '').trim().toLowerCase().replace(/\s+/g, ' '));
  if (new Set(normOpts).size !== normOpts.length) {
    checks.push(
      createVerificationCheck({
        category: 'mcq',
        name: 'duplicate_options',
        status: CheckStatus.FAIL,
        message: 'Duplicate identical options detected.',
      })
    );
  } else if (equivalentPairs && equivalentPairs.length > 0) {
    const pairLabels = equivalentPairs
      .filter(([i, j]) => i < 26 && j < 26)
      .map(([i, j]) => `${optionIndexToLabel(i)}=${optionIndexToLabel(j)}`);
    checks.push(
      createVerificationCheck({
        category: 'mcq',
        name: 'equivalent_options',
        status: CheckStatus.WARN,
        message: `mathjs found mathematically equivalent options: ${pairLabels.join(', ')}.`,
      })
    );
  } else {
    checks.push(
      createVerificationCheck({
        category: 'mcq',
        name: 'option_uniqueness',
        status: CheckStatus.PASS,
        message: `All ${opts.length} option IDs (${labels[0]}..${labels[labels.length - 1]}) and texts are unique.`,
      })
    );
  }

  const ansStr = String(correctAnswer ?? '').trim();
  if (/^[A-Z]$/.test(ansStr) && labels.includes(ansStr)) {
    const ansIdx = optionLabelToIndex(ansStr);
    checks.push(
      createVerificationCheck({
        category: 'mcq',
        name: 'answer_option_id',
        status: CheckStatus.PASS,
        message: `Answer '${ansStr}' maps cleanly to option index ${ansIdx}.`,
      })
    );

    const optVal = String(opts[ansIdx] ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const expStr = String(explanation ?? '');
    const expClean = expStr.toLowerCase().replace(/[^a-z0-9]/g, '');
    const explicitRefRe = new RegExp(
      `(?:option|answer|correct(?:\\s+option)?|choice)\\s*(?:is|:)?\\s*\\(?${ansStr}\\)?\\b`,
      'i'
    );
    const explicitRef = explicitRefRe.test(expStr);
    const otherLetters = labels.filter((lbl) => lbl !== ansStr);
    const contradictingRef = otherLetters.some((lbl) =>
      new RegExp(`(?:correct\\s+answer\\s*(?:is|:)|answer\\s*(?:is|:))\\s*\\(?${lbl}\\)?\\b`, 'i').test(
        expStr
      )
    );

    if (contradictingRef) {
      checks.push(
        createVerificationCheck({
          category: 'mcq',
          name: 'explanation_option_alignment',
          status: CheckStatus.FAIL,
          message: `Explanation appears to state a different option letter than '${ansStr}'.`,
        })
      );
    } else if (explicitRef || (optVal.length >= 2 && expClean.includes(optVal))) {
      checks.push(
        createVerificationCheck({
          category: 'mcq',
          name: 'explanation_option_alignment',
          status: CheckStatus.PASS,
          message: 'Explanation aligns with the selected answer option.',
        })
      );
    } else if (expStr) {
      checks.push(
        createVerificationCheck({
          category: 'mcq',
          name: 'explanation_option_alignment',
          status: CheckStatus.WARN,
          message: 'Could not confirm heuristically that explanation supports the selected option.',
        })
      );
    }
  } else {
    checks.push(
      createVerificationCheck({
        category: 'mcq',
        name: 'answer_option_id',
        status: CheckStatus.FAIL,
        message: `Answer '${ansStr}' is not a valid single option ID (${labels[0]}..${labels[labels.length - 1]}).`,
      })
    );
  }

  return checks;
}

function checkRights(record) {
  const rights = record.rights;
  if (rights.status === RightsStatus.PROHIBITED) {
    return createVerificationCheck({
      category: 'rights',
      name: 'rights_and_provenance',
      status: CheckStatus.FAIL,
      message: 'Source content is marked PROHIBITED. Approval for staging is blocked.',
    });
  }
  if (!record.raw?.source?.source_filename || !record.raw?.source?.file_sha256) {
    return createVerificationCheck({
      category: 'rights',
      name: 'rights_and_provenance',
      status: CheckStatus.FAIL,
      message: 'Missing immutable source filename or file hash provenance.',
    });
  }
  if (isRightsCleared(rights.status) && String(rights.evidence ?? '').trim()) {
    return createVerificationCheck({
      category: 'rights',
      name: 'rights_and_provenance',
      status: CheckStatus.PASS,
      message: `Rights status '${rights.status}' backed by documented evidence.`,
      details: { evidence: rights.evidence, cleared_by: rights.cleared_by },
    });
  }
  return createVerificationCheck({
    category: 'rights',
    name: 'rights_and_provenance',
    status: CheckStatus.WARN,
    message: `Rights status is '${rights.status}' (evidence ${String(rights.evidence ?? '').trim() ? 'present' : 'missing'}). Rights must be cleared with documented evidence before approval for staging.`,
  });
}

/**
 * Run all 6 verification layers on a ProcessingRecord.
 */
export async function verifyRecord(
  record,
  schema,
  { duplicateResult = null, verifierProvider = null } = {}
) {
  const draft = record.purified;
  if (!draft) {
    const summary = createVerificationSummary({
      overall_state: VerificationState.FAILED,
      checks: [
        createVerificationCheck({
          category: 'structural',
          name: 'purified_draft_exists',
          status: CheckStatus.FAIL,
          message: 'No normalized or purified draft available to verify.',
        }),
      ],
    });
    record.verification = summary;
    record.stage = 'verified';
    return summary;
  }

  const candidate = buildCandidateFirebaseDict(record);
  record.candidate_document = candidate;
  const checks = [];

  // 1. Structural
  checks.push(...checkStructural(candidate, schema));

  // 2. Mathematical (mathjs)
  const mathRes = verifyMathClaims(draft.question, draft.options, draft.explanation);
  if (mathRes.performed) {
    checks.push(
      createVerificationCheck({
        category: 'math',
        name: 'math_check',
        status: mathRes.passed ? CheckStatus.PASS : CheckStatus.FAIL,
        message: mathRes.message,
        details: { expressions: mathRes.checked_expressions },
      })
    );
  } else {
    checks.push(
      createVerificationCheck({
        category: 'math',
        name: 'math_check',
        status: CheckStatus.SKIPPED,
        message: mathRes.message,
      })
    );
  }

  // 3. MCQ checks
  checks.push(
    ...checkMcq(
      draft.options,
      draft.correct_answer,
      draft.type,
      draft.explanation,
      mathRes.equivalent_option_pairs
    )
  );

  // 4. Academic checks (source vs candidate, suspected errors, optional blind solve)
  if ((draft.suspected_errors ?? []).length > 0) {
    checks.push(
      createVerificationCheck({
        category: 'academic',
        name: 'suspected_errors',
        status: CheckStatus.WARN,
        message: `Purifier flagged ${draft.suspected_errors.length} suspected error(s): ${draft.suspected_errors.slice(0, 3).join('; ')}`,
      })
    );
  }
  if (draft.answer_is_ai_candidate) {
    checks.push(
      createVerificationCheck({
        category: 'academic',
        name: 'ai_candidate_answer',
        status: CheckStatus.WARN,
        message: 'Answer is an AI-generated candidate and requires human verification before being marked verified.',
      })
    );
  }
  if (draft.explanation_is_ai_candidate) {
    checks.push(
      createVerificationCheck({
        category: 'academic',
        name: 'ai_candidate_explanation',
        status: CheckStatus.WARN,
        message: 'Explanation is an AI-generated candidate and requires inspection.',
      })
    );
  }
  if ((draft.unresolved_fields ?? []).length > 0) {
    checks.push(
      createVerificationCheck({
        category: 'academic',
        name: 'unresolved_fields',
        status: CheckStatus.WARN,
        message: `Unresolved fields remain: ${draft.unresolved_fields.join(', ')}.`,
      })
    );
  }
  if ((record.raw?.extraction_warnings ?? []).length > 0) {
    checks.push(
      createVerificationCheck({
        category: 'academic',
        name: 'extraction_warnings',
        status: CheckStatus.WARN,
        message: `Source extraction warnings: ${record.raw.extraction_warnings.slice(0, 3).join('; ')}`,
      })
    );
  }

  let indUsed = false;
  let indModel = null;
  let indAnswer = null;
  let indAgree = null;
  let indNotes = '';

  if (verifierProvider && verifierProvider.isConfigured) {
    const userPayload = {
      question: draft.question,
      options:
        draft.type === 'MCQ_SINGLE' && (draft.options ?? []).length <= 26
          ? draft.options.map((opt, idx) => `${optionIndexToLabel(idx)}. ${opt}`)
          : draft.options,
      type: draft.type,
    };
    try {
      const resp = await verifierProvider.completeJson({
        systemPrompt: VERIFIER_SYSTEM_PROMPT,
        userPrompt: JSON.stringify(userPayload, null, 2),
        promptVersion: VERIFIER_PROMPT_VERSION,
      });
      indUsed = true;
      indModel = resp.model;
      const vdata = resp.parsed_json ?? {};
      indAnswer = String(vdata.answer ?? '').trim();
      indNotes = String(vdata.reasoning ?? '').trim().slice(0, 500);
      const vAmb = String(vdata.ambiguity_or_error ?? '').trim();
      indAgree = Boolean(
        indAnswer &&
          draft.correct_answer &&
          indAnswer.toUpperCase() === String(draft.correct_answer).trim().toUpperCase()
      );

      if (indAgree) {
        checks.push(
          createVerificationCheck({
            category: 'academic',
            name: 'independent_blind_solve',
            status: CheckStatus.PASS,
            message: `Independent verifier (${indModel}) agreed on '${indAnswer}'. Note: model agreement is supporting evidence, not proof of correctness.`,
            details: { confidence: vdata.confidence ?? '' },
          })
        );
      } else {
        checks.push(
          createVerificationCheck({
            category: 'academic',
            name: 'independent_blind_solve',
            status: CheckStatus.FAIL,
            message: `Disagreement: candidate '${draft.correct_answer}' vs independent verifier (${indModel}) '${indAnswer}'.`,
            details: { verifier_reasoning: indNotes },
          })
        );
      }

      if (vAmb) {
        checks.push(
          createVerificationCheck({
            category: 'academic',
            name: 'verifier_ambiguity',
            status: CheckStatus.WARN,
            message: `Independent verifier noted ambiguity/issue: ${vAmb}`,
          })
        );
      }
    } catch (err) {
      if (err instanceof ProviderError) {
        logger.warn(`Independent verifier failed for ${record.record_id}: ${err.message}`);
        checks.push(
          createVerificationCheck({
            category: 'academic',
            name: 'independent_blind_solve',
            status: CheckStatus.WARN,
            message: `Independent verifier call failed: ${err.message}`,
          })
        );
      } else {
        throw err;
      }
    }
  } else {
    checks.push(
      createVerificationCheck({
        category: 'academic',
        name: 'independent_blind_solve',
        status: CheckStatus.SKIPPED,
        message: 'Independent verifier provider is not configured (skipped).',
      })
    );
  }

  // 5. Duplicate check
  const dup = duplicateResult ?? {
    status: 'UNIQUE',
    matched_record_ids: [],
    max_similarity: 0.0,
    details: 'No duplicates detected.',
  };

  if (dup.status === 'EXACT_DUPLICATE') {
    checks.push(
      createVerificationCheck({
        category: 'duplicate',
        name: 'duplicate_detection',
        status: CheckStatus.FAIL,
        message: dup.details,
        details: { matched_record_ids: dup.matched_record_ids },
      })
    );
  } else if (dup.status === 'NEAR_DUPLICATE' || dup.status === 'VARIANT') {
    checks.push(
      createVerificationCheck({
        category: 'duplicate',
        name: 'duplicate_detection',
        status: CheckStatus.WARN,
        message: dup.details,
        details: {
          matched_record_ids: dup.matched_record_ids,
          similarity: dup.max_similarity,
        },
      })
    );
  } else {
    checks.push(
      createVerificationCheck({
        category: 'duplicate',
        name: 'duplicate_detection',
        status: CheckStatus.PASS,
        message: dup.details,
      })
    );
  }

  // 6. Rights & provenance
  const rightsCheck = checkRights(record);
  checks.push(rightsCheck);
  const rightsPassed = rightsCheck.status === CheckStatus.PASS;

  // Overall state
  const hasFail = checks.some((c) => c.status === CheckStatus.FAIL);
  const hasWarn = checks.some((c) => c.status === CheckStatus.WARN);
  let overall = VerificationState.VERIFIED;
  if (hasFail) overall = VerificationState.FAILED;
  else if (hasWarn) overall = VerificationState.UNCERTAIN;

  const summary = createVerificationSummary({
    overall_state: overall,
    checks,
    math_verified: Boolean(mathRes.performed && mathRes.passed),
    independent_verifier_used: indUsed,
    verifier_model: indModel,
    verifier_prompt_version: indUsed ? VERIFIER_PROMPT_VERSION : null,
    verifier_answer: indAnswer,
    verifier_agreement: indAgree,
    verifier_notes: indNotes,
    duplicate_status: dup.status,
    matched_record_ids: dup.matched_record_ids ?? [],
    max_similarity: dup.max_similarity ?? 0.0,
    rights_passed: rightsPassed,
  });

  record.verification = summary;
  record.stage = 'verified';
  addAudit(record, 'verifier', 'question_verified', {
    overall_state: overall,
    math_verified: summary.math_verified,
    rights_passed: rightsPassed,
    duplicate_status: dup.status,
    independent_verifier_used: indUsed,
  });

  return summary;
}
