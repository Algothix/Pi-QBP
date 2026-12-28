/**
 * Deterministic question normalization without altering academic meaning.
 */

import {
  addAudit,
  createPurifiedDraft,
  optionIndexToLabel,
} from "../schemas/questionSchema.js";

const HTML_TAG_RE = /<[^>]+>/g;
const LEADING_OPT_PREFIX_RE = /^\s*(?:\([A-Za-z]\)|[A-Za-z][.):])\s+/;
const MULTISPACE_RE = /[ \t\r\f\v]+/g;
const MULTINEWLINE_RE = /\n{3,}/g;

const HTML_ENTITIES = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
  "&ndash;": "–",
  "&mdash;": "—",
  "&times;": "×",
  "&divide;": "÷",
  "&plusmn;": "±",
  "&le;": "≤",
  "&ge;": "≥",
  "&ne;": "≠",
  "&deg;": "°",
};

function decodeHtmlEntities(text) {
  return text
    .replace(/&(amp|lt|gt|quot|apos|nbsp|ndash|mdash|times|divide|plusmn|le|ge|ne|deg);|#39;/gi, (m) => {
      const key = m.toLowerCase();
      return HTML_ENTITIES[key] ?? m;
    })
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

/**
 * Clean whitespace, Unicode NFC anomalies, and HTML entities without changing math meaning.
 * @param {string} text
 * @returns {string}
 */
export function normalizeText(text) {
  if (!text) return "";
  let cleaned = decodeHtmlEntities(String(text));
  cleaned = cleaned.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (cleaned.includes("<") && cleaned.includes(">")) {
    cleaned = cleaned.replace(HTML_TAG_RE, " ");
  }
  cleaned = cleaned
    .replace(/\u00a0/g, " ")
    .replace(/\u200b/g, "")
    .replace(/\ufeff/g, "");
  cleaned = cleaned.normalize("NFC");
  const lines = cleaned
    .split("\n")
    .map((ln) => ln.replace(MULTISPACE_RE, " ").trim());
  cleaned = lines.join("\n").trim();
  cleaned = cleaned.replace(MULTINEWLINE_RE, "\n\n");
  return cleaned;
}

/**
 * Strip redundant A)/B. prefixes from options while keeping content intact.
 * @param {string[]} options
 * @returns {string[]}
 */
export function normalizeOptions(options) {
  const result = [];
  for (const opt of options ?? []) {
    let text = normalizeText(opt);
    text = text.replace(LEADING_OPT_PREFIX_RE, "").trim();
    if (text) result.push(text);
  }
  return result;
}

/**
 * Map raw answer text to an option letter (A..Z) when unambiguous.
 * @param {string} rawAnswer
 * @param {string[]} options
 * @returns {{ answer: string, resolved: boolean }}
 */
export function normalizeAnswerForMcq(rawAnswer, options = []) {
  const ans = normalizeText(rawAnswer);
  if (!ans) return { answer: "", resolved: false };

  const letterMatch = /^(?:option\s*)?\(?([A-Za-z])\)?[.)]?$/i.exec(ans);
  if (letterMatch) {
    const letter = letterMatch[1].toUpperCase();
    if (!options || options.length === 0 || letter.charCodeAt(0) - 65 < options.length) {
      return { answer: letter, resolved: true };
    }
    return { answer: letter, resolved: false };
  }

  if (/^[1-9]$/.test(ans) && options.length >= Number.parseInt(ans, 10)) {
    const idx = Number.parseInt(ans, 10) - 1;
    if (!options.some((opt) => opt.trim() === ans)) {
      return { answer: optionIndexToLabel(idx), resolved: true };
    }
  }

  const ansLow = ans.toLowerCase().replace(/\s+/g, " ");
  const matches = [];
  options.forEach((opt, idx) => {
    const optLow = normalizeText(opt).toLowerCase().replace(/\s+/g, " ");
    if (optLow === ansLow) matches.push(idx);
  });
  if (matches.length === 1) {
    return { answer: optionIndexToLabel(matches[0]), resolved: true };
  }

  return { answer: ans, resolved: false };
}

export function normalizeDifficulty(rawDiff, schema) {
  if (!rawDiff) return "";
  const cleaned = String(rawDiff).trim().toLowerCase();
  const synonyms = {
    easy: "Easy",
    basic: "Easy",
    low: "Easy",
    moderate: "Moderate",
    medium: "Moderate",
    intermediate: "Moderate",
    hard: "Hard",
    difficult: "Hard",
    tough: "Hard",
    high: "Hard",
  };
  if (synonyms[cleaned]) return synonyms[cleaned];
  for (const allowed of schema?.allowed_difficulties ?? []) {
    if (allowed.toLowerCase() === cleaned) return allowed;
  }
  return String(rawDiff).trim();
}

export function normalizeType(rawType, options = [], schema = null) {
  const cleaned = String(rawType ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
  const aliases = {
    MCQ: "MCQ_SINGLE",
    SINGLE: "MCQ_SINGLE",
    SINGLE_CHOICE: "MCQ_SINGLE",
    MCQ_SINGLE: "MCQ_SINGLE",
    SINGLE_CORRECT: "MCQ_SINGLE",
    MULTI: "MCQ_MULTI",
    MCQ_MULTI: "MCQ_MULTI",
    MULTIPLE_CHOICE: "MCQ_MULTI",
    MULTIPLE_CORRECT: "MCQ_MULTI",
    NUMERICAL: "NUMERICAL",
    NUMERIC: "NUMERICAL",
    INTEGER: "NUMERICAL",
    TRUE_FALSE: "TRUE_FALSE",
    BOOLEAN: "TRUE_FALSE",
    SUBJECTIVE: "SUBJECTIVE",
    SHORT_ANSWER: "SUBJECTIVE",
    ASSERTION_REASON: "ASSERTION_REASON",
  };
  if (aliases[cleaned]) return aliases[cleaned];
  for (const known of schema?.all_known_question_types ?? []) {
    if (known.toUpperCase() === cleaned) return known;
  }
  if (!cleaned && options.length >= 2) return "MCQ_SINGLE";
  return cleaned;
}

export function normalizeExam(rawExam) {
  return rawExam ? normalizeText(rawExam).toLowerCase() : "";
}

export function normalizeClass(rawClass) {
  if (!rawClass) return "";
  const cleaned = normalizeText(rawClass);
  const m = /\b(\d{1,2})\b/.exec(cleaned);
  if (m && cleaned.length <= 12) return m[1];
  return cleaned;
}

/**
 * Create a deterministic PurifiedDraft from record.raw without inventing facts.
 * @param {object} record - ProcessingRecord
 * @param {object} schema - SchemaConfig
 * @param {object} [options]
 */
export function normalizeRecord(record, schema, { defaults = {} } = {}) {
  const raw = record.raw;
  const fallback = defaults ?? {};

  const question = normalizeText(raw.original_question);
  const options = normalizeOptions(raw.original_options);
  const qtype = normalizeType(raw.original_type, options, schema);

  let answer = "";
  let ansOk = false;
  if (qtype === "MCQ_SINGLE") {
    ({ answer, resolved: ansOk } = normalizeAnswerForMcq(raw.original_answer, options));
  } else {
    answer = normalizeText(raw.original_answer);
    ansOk = Boolean(answer);
  }

  const explanation = normalizeText(raw.original_explanation);
  const exam = normalizeExam(raw.original_exam || fallback.exam || "");
  const classLevel = normalizeClass(raw.original_class || fallback.class || "");
  const subject = normalizeText(raw.original_subject || fallback.subject || "");
  const chapter = normalizeText(raw.original_chapter);
  const topic = normalizeText(raw.original_topic || fallback.topic || "");
  const difficulty = normalizeDifficulty(
    raw.original_difficulty || fallback.difficulty || "",
    schema
  );

  const unresolved = [];
  if (!question) unresolved.push("question");
  if (!exam) unresolved.push("exam");
  if (!classLevel) unresolved.push("class");
  if (!subject) unresolved.push("subject");
  if (!topic) unresolved.push("topic");
  if (!difficulty) unresolved.push("difficulty");
  if (!qtype) unresolved.push("type");
  if (qtype === "MCQ_SINGLE" && options.length < 2) unresolved.push("options");
  if (!answer || !ansOk) unresolved.push("correctAnswer");
  if (!explanation) unresolved.push("explanation");

  const explanationSteps = explanation
    ? explanation
        .split("\n")
        .map((ln) => ln.trim())
        .filter(Boolean)
    : [];

  const draft = createPurifiedDraft({
    exam,
    class_level: classLevel,
    subject,
    chapter,
    topic,
    difficulty,
    difficulty_calibrated: false,
    type: qtype,
    question,
    options,
    correct_answer: answer,
    explanation,
    explanation_steps: explanationSteps,
    answer_is_ai_candidate: false,
    explanation_is_ai_candidate: false,
    unresolved_fields: unresolved,
    ambiguity_flags: [...(raw.extraction_warnings ?? [])],
    purification_method: "deterministic",
  });

  record.purified = draft;
  record.stage = "normalized";
  addAudit(record, "normalizer", "question_normalized", {
    unresolved_fields: unresolved,
  });

  return draft;
}
