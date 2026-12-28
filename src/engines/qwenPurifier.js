/**
 * Qwen-assisted question purification, classification, and candidate completion engine.
 */

import { PROMPT_VERSION, getLogger } from '../config.js';
import { ProviderError, ProviderNotConfiguredError } from '../providers/baseProvider.js';
import { addAudit, createPurifiedDraft } from '../schemas/questionSchema.js';

const logger = getLogger('qbp.qwen_purifier');

export function buildSystemPrompt(schema) {
  return (
    "You are QBP's academic question-bank purification engine.\n" +
    'Your job is to normalize formatting and classify the question into strict JSON.\n' +
    'CRITICAL RULES:\n' +
    '1. Do NOT change the academic meaning of the question or options.\n' +
    '2. Do NOT invent missing source facts, citations, IDs, timestamps, or student stats.\n' +
    '3. Do NOT declare copyright/rights cleared.\n' +
    '4. Do NOT mark the question as verified.\n' +
    '5. For non-MCQ_SINGLE questions, do NOT invent fake options.\n' +
    '6. If the correct answer cannot be established confidently, set correctAnswer to "" ' +
    'and include "correctAnswer" in unresolved_fields.\n' +
    '7. If you supply a candidate answer or explanation not present verbatim in the source, ' +
    'set answer_is_ai_candidate / explanation_is_ai_candidate to true.\n' +
    '8. Allowed schema hints (configurable):\n' +
    `   - Confirmed question types: ${JSON.stringify(schema.confirmed_question_types)}\n` +
    `   - Extended question types: ${JSON.stringify(schema.extended_question_types)}\n` +
    `   - Difficulties: ${JSON.stringify(schema.allowed_difficulties)}\n` +
    `   - Exams: ${JSON.stringify(schema.allowed_exams)}\n` +
    `   - Classes: ${JSON.stringify(schema.allowed_classes)}\n` +
    `   - Subjects: ${JSON.stringify(schema.allowed_subjects)}\n` +
    'Return ONLY a JSON object with these keys:\n' +
    '{\n' +
    '  "exam": string,\n' +
    '  "class": string,\n' +
    '  "subject": string,\n' +
    '  "chapter": string,\n' +
    '  "topic": string,\n' +
    '  "concepts": [string],\n' +
    '  "type": string,\n' +
    '  "difficulty": string,\n' +
    '  "question": string,\n' +
    '  "options": [string],\n' +
    '  "correctAnswer": string,\n' +
    '  "explanation": string,\n' +
    '  "explanation_steps": [string],\n' +
    '  "answer_is_ai_candidate": boolean,\n' +
    '  "explanation_is_ai_candidate": boolean,\n' +
    '  "unresolved_fields": [string],\n' +
    '  "ambiguity_flags": [string],\n' +
    '  "suspected_errors": [string]\n' +
    '}'
  );
}

export function buildUserPrompt(record) {
  const raw = record.raw;
  const payload = {
    source_filename: raw.source.source_filename,
    original_question: raw.original_question,
    original_options: raw.original_options,
    original_answer: raw.original_answer,
    original_explanation: raw.original_explanation,
    original_exam: raw.original_exam,
    original_class: raw.original_class,
    original_subject: raw.original_subject,
    original_chapter: raw.original_chapter,
    original_topic: raw.original_topic,
    original_difficulty: raw.original_difficulty,
    original_type: raw.original_type,
    extraction_warnings: raw.extraction_warnings,
  };
  return (
    'Purify and classify the following raw educational question record. ' +
    'Preserve meaning strictly and report every uncertainty or suspected error.\n\n' +
    JSON.stringify(payload, null, 2)
  );
}

function asStrList(val) {
  if (!Array.isArray(val)) return [];
  return val.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function asStr(val) {
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

/**
 * Call Qwen to purify a single record.
 * Never fabricates a Qwen response if provider is unconfigured; throws ProviderNotConfiguredError
 * or captures runtime provider failure cleanly on the baseline draft.
 */
export async function purifyRecordWithQwen(record, provider, schema) {
  if (!provider || !provider.isConfigured) {
    throw new ProviderNotConfiguredError(
      'Qwen API is not configured. Add QWEN_API_BASE_URL, QWEN_API_KEY, and QWEN_MODEL to .env to enable AI purification.'
    );
  }

  const baseline = record.purified;
  const systemPrompt = buildSystemPrompt(schema);
  const userPrompt = buildUserPrompt(record);

  let response;
  try {
    response = await provider.completeJson({
      systemPrompt,
      userPrompt,
      promptVersion: PROMPT_VERSION,
    });
  } catch (err) {
    if (err instanceof ProviderError) {
      logger.error(`Qwen purification failed for ${record.record_id}: ${err.message}`);
      if (baseline) {
        baseline.errors = [...(baseline.errors ?? []), `Qwen error: ${err.message}`];
        addAudit(record, 'qwen_purifier', 'qwen_failed', { error: err.message });
        return baseline;
      }
    }
    throw err;
  }

  const data = response.parsed_json ?? {};
  const qText =
    asStr(data.question) || (baseline ? baseline.question : record.raw.original_question);
  let options = asStrList(data.options);
  if (options.length === 0 && (record.raw.original_options ?? []).length > 0) {
    options = [...(baseline ? baseline.options : record.raw.original_options)];
  }

  const qtype = asStr(data.type) || (baseline ? baseline.type : '');
  const rawAnswerPresent = Boolean(String(record.raw.original_answer ?? '').trim());
  const rawExplanationPresent = Boolean(String(record.raw.original_explanation ?? '').trim());

  const ans = asStr(data.correctAnswer);
  let exp = asStr(data.explanation);
  const expSteps = asStrList(data.explanation_steps);
  if (!exp && expSteps.length > 0) {
    exp = expSteps.join('\n');
  }

  // Explicitly mark AI-generated candidates whenever source lacked them OR model flagged it
  const ansIsCandidate =
    Boolean(data.answer_is_ai_candidate) || (Boolean(ans) && !rawAnswerPresent);
  const expIsCandidate =
    Boolean(data.explanation_is_ai_candidate) || (Boolean(exp) && !rawExplanationPresent);

  const unresolved = asStrList(data.unresolved_fields);
  const requiredFields = [
    ['exam', asStr(data.exam)],
    ['class', asStr(data.class)],
    ['subject', asStr(data.subject)],
    ['topic', asStr(data.topic)],
    ['difficulty', asStr(data.difficulty)],
    ['type', qtype],
    ['question', qText],
    ['correctAnswer', ans],
    ['explanation', exp],
  ];
  for (const [fieldName, val] of requiredFields) {
    if (!val && !unresolved.includes(fieldName)) {
      unresolved.push(fieldName);
    }
  }

  if (qtype === 'MCQ_SINGLE' && options.length < 2 && !unresolved.includes('options')) {
    unresolved.push('options');
  }

  const ambiguityFlags = asStrList(data.ambiguity_flags);
  for (const warn of record.raw.extraction_warnings ?? []) {
    if (!ambiguityFlags.includes(warn)) {
      ambiguityFlags.push(warn);
    }
  }
  if (response.repaired_json) {
    ambiguityFlags.push('Qwen JSON output required syntactic cleanup.');
  }

  const draft = createPurifiedDraft({
    exam: asStr(data.exam).toLowerCase(),
    class_level: asStr(data.class),
    subject: asStr(data.subject),
    chapter: asStr(data.chapter),
    topic: asStr(data.topic),
    concepts: asStrList(data.concepts),
    difficulty: asStr(data.difficulty),
    difficulty_calibrated: false, // Never calibrated without student performance data
    type: qtype,
    question: qText,
    options,
    correct_answer: ans,
    explanation: exp,
    explanation_steps: expSteps,
    answer_is_ai_candidate: ansIsCandidate,
    explanation_is_ai_candidate: expIsCandidate,
    unresolved_fields: unresolved,
    ambiguity_flags: ambiguityFlags,
    suspected_errors: asStrList(data.suspected_errors),
    purification_method: 'qwen',
    model_used: response.model,
    prompt_version: response.prompt_version,
    token_usage: response.token_usage,
    latency_ms: response.latency_ms,
    raw_ai_response_excerpt: String(response.content ?? '').slice(0, 1500),
  });

  record.purified = draft;
  record.stage = 'purified';
  addAudit(record, `qwen:${response.model}`, 'question_purified', {
    prompt_version: response.prompt_version,
    tokens: response.token_usage?.total_tokens ?? 0,
    latency_ms: response.latency_ms,
    answer_is_ai_candidate: ansIsCandidate,
    explanation_is_ai_candidate: expIsCandidate,
    unresolved_fields: unresolved,
    suspected_errors: draft.suspected_errors,
    repaired_json: response.repaired_json,
  });

  return draft;
}
