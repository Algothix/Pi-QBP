/**
 * Dataset structure analysis and heuristic column role detection engine.
 */

import crypto from "node:crypto";

export const FIELD_SYNONYMS = Object.freeze({
  question: [
    "question",
    "question_text",
    "q_text",
    "stem",
    "prompt",
    "problem",
    "query",
    "q",
  ],
  options: [
    "options",
    "choices",
    "alternatives",
    "mcq_options",
    "option_list",
  ],
  answer: [
    "correctanswer",
    "correct_answer",
    "answer",
    "ans",
    "correct",
    "correct_option",
    "key",
    "answer_key",
    "solution_key",
  ],
  explanation: [
    "explanation",
    "solution",
    "rationale",
    "hint",
    "exp",
    "sol",
    "steps",
    "detailed_solution",
  ],
  exam: ["exam", "exam_name", "test", "category", "source_exam"],
  class_level: ["class", "class_level", "grade", "standard", "level"],
  subject: ["subject", "discipline", "course"],
  chapter: ["chapter", "unit", "module", "lesson"],
  topic: ["topic", "subtopic", "concept", "tag", "tags"],
  difficulty: ["difficulty", "difficulty_level", "hardness", "diff"],
  type: ["type", "question_type", "qtype", "format"],
  rights_status: ["rights_status", "rights", "license", "licence", "copyright_status"],
  rights_evidence: ["rights_evidence", "license_url", "source_license", "permission_ref"],
});

export const OPTION_COLUMN_PATTERNS = [
  /^(?:opt(?:ion)?[\s_\-]*([a-f1-6]))$/i,
  /^([a-f])$/i,
  /^choice[\s_\-]*([a-f1-6])$/i,
];

export function createColumnMapping(overrides = {}) {
  return {
    question: null,
    options: null,
    option_columns: [],
    answer: null,
    explanation: null,
    exam: null,
    class_level: null,
    subject: null,
    chapter: null,
    topic: null,
    difficulty: null,
    type: null,
    rights_status: null,
    rights_evidence: null,
    ...overrides,
  };
}

function normCol(name) {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s\-]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * Heuristically detect column roles and report confidence scores.
 * @param {string[]} columns
 * @returns {{ mapping: object, confidence: Record<string, number>, uncertain: string[] }}
 */
export function detectColumnMapping(columns) {
  const visibleCols = (columns ?? []).filter((c) => !String(c).startsWith("__"));
  const normalizedMap = new Map(visibleCols.map((c) => [c, normCol(c)]));
  const mapping = createColumnMapping();
  const confidence = {};
  const uncertain = [];

  // 1. Detect individual option columns (option_a, option_b, A, B, etc.)
  const matchedOptCols = [];
  for (const col of visibleCols) {
    const norm = normalizedMap.get(col);
    for (const pattern of OPTION_COLUMN_PATTERNS) {
      const m = pattern.exec(norm);
      if (m) {
        matchedOptCols.push([m[1].toUpperCase(), col]);
        break;
      }
    }
  }

  if (matchedOptCols.length >= 2) {
    matchedOptCols.sort((a, b) => a[0].localeCompare(b[0]));
    mapping.option_columns = matchedOptCols.map((pair) => pair[1]);
    confidence.option_columns = 0.95;
  }

  const usedCols = new Set(mapping.option_columns);

  // 2. Match canonical roles
  for (const [role, synonyms] of Object.entries(FIELD_SYNONYMS)) {
    if (role === "options" && mapping.option_columns.length > 0) {
      continue;
    }
    let bestCol = null;
    let bestScore = 0.0;

    for (const col of visibleCols) {
      if (usedCols.has(col)) continue;
      const norm = normalizedMap.get(col);
      let score = 0.0;
      if (norm === role || synonyms.includes(norm)) {
        score = norm === synonyms[0] ? 1.0 : 0.92;
      } else if (synonyms.some((syn) => syn.length >= 4 && norm.includes(syn))) {
        score = 0.65;
      }
      if (score > bestScore) {
        bestScore = score;
        bestCol = col;
      }
    }

    if (bestCol && bestScore >= 0.65) {
      mapping[role] = bestCol;
      confidence[role] = bestScore;
      usedCols.add(bestCol);
      if (bestScore < 0.85) {
        uncertain.push(
          `Column '${bestCol}' tentatively mapped to '${role}' (confidence ${Math.round(bestScore * 100)}%).`
        );
      }
    }
  }

  if (!mapping.question) {
    uncertain.push("No question column was automatically detected; manual mapping required.");
  }
  if (!mapping.answer) {
    uncertain.push(
      "No answer column was detected; answers will remain unresolved until supplied/verified."
    );
  }

  return { mapping, confidence, uncertain };
}

function isMissing(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === "string" && !value.trim()) return true;
  if (Array.isArray(value) && value.length === 0) return true;
  if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) {
    return true;
  }
  return false;
}

function distinctSample(records, col, limit = 12) {
  if (!col) return [];
  const counts = new Map();
  for (const rec of records) {
    const val = rec[col];
    if (!isMissing(val)) {
      const key = String(val).trim();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([item]) => item);
}

/**
 * Analyze dataset schema, missing values, exact duplicates, and formatting consistency.
 * @param {object} dataset - LoadedDataset from readDatasetFile
 */
export function analyzeDataset(dataset) {
  const visibleCols = (dataset.columns ?? []).filter((c) => !String(c).startsWith("__"));
  const { mapping, confidence, uncertain } = detectColumnMapping(visibleCols);

  const records = dataset.records ?? [];
  const recordCount = records.length;
  const missingValues = {};
  const missingPct = {};

  for (const col of visibleCols) {
    let miss = 0;
    for (const rec of records) {
      if (isMissing(rec[col])) miss++;
    }
    missingValues[col] = miss;
    missingPct[col] = recordCount ? Math.round((miss / recordCount) * 10000) / 100 : 0.0;
  }

  const seenHashes = new Set();
  let dupCount = 0;
  const inconsistencyFlags = [];
  const answerFormats = new Map();
  let htmlTagCount = 0;
  let unescapedNewlines = 0;

  const qCol = mapping.question;
  const aCol = mapping.answer;

  for (const rec of records) {
    if (qCol) {
      const qRaw = rec[qCol];
      if (!isMissing(qRaw)) {
        const qStr = String(qRaw);
        const norm = qStr.trim().toLowerCase().replace(/\s+/g, " ");
        const digest = crypto.createHash("sha256").update(norm, "utf-8").digest("hex");
        if (seenHashes.has(digest)) {
          dupCount++;
        } else {
          seenHashes.add(digest);
        }
        if (/<[a-zA-Z][^>]*>/.test(qStr)) {
          htmlTagCount++;
        }
        if (qStr.includes("\r\n") || qStr.includes("\t")) {
          unescapedNewlines++;
        }
      }
    }

    if (aCol) {
      const ansRaw = rec[aCol];
      if (!isMissing(ansRaw)) {
        const ansS = String(ansRaw).trim();
        let fmt = "text_or_other";
        if (/^[A-Za-z]$/.test(ansS)) fmt = "single_letter";
        else if (/^\(?[A-Za-z]\)?$/.test(ansS)) fmt = "bracketed_letter";
        else if (/^[1-6]$/.test(ansS)) fmt = "numeric_index";
        else if (/^-?\d+(?:\.\d+)?$/.test(ansS)) fmt = "numeric_value";
        answerFormats.set(fmt, (answerFormats.get(fmt) ?? 0) + 1);
      }
    }
  }

  if (answerFormats.size > 1) {
    const fmtSummary = [...answerFormats.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}: ${v}`)
      .join(", ");
    inconsistencyFlags.push(`Mixed answer formats detected (${fmtSummary}).`);
  }
  if (htmlTagCount > 0) {
    inconsistencyFlags.push(`HTML tags detected in ${htmlTagCount} question record(s).`);
  }
  if (unescapedNewlines > 0) {
    inconsistencyFlags.push(
      `Windows CRLF or tab characters found in ${unescapedNewlines} question record(s).`
    );
  }

  const warnings = [...(dataset.warnings ?? [])];
  if (recordCount === 0) {
    warnings.push("Dataset contains zero extractable records.");
  }
  if (dupCount > 0) {
    warnings.push(`Detected ${dupCount} exact duplicate question record(s).`);
  }

  const malformed = dataset.malformed_lines ?? [];

  return {
    dataset_id: dataset.dataset_id,
    filename: dataset.filename,
    file_format: dataset.file_format,
    record_count: recordCount,
    columns: visibleCols,
    detected_mapping: mapping,
    mapping_confidence: confidence,
    missing_values: missingValues,
    missing_pct: missingPct,
    duplicate_exact_count: dupCount,
    inconsistent_formatting_flags: inconsistencyFlags,
    possible_subjects: distinctSample(records, mapping.subject),
    possible_chapters: distinctSample(records, mapping.chapter),
    possible_exams: distinctSample(records, mapping.exam),
    possible_difficulties: distinctSample(records, mapping.difficulty),
    malformed_record_count: malformed.length,
    malformed_records: malformed.slice(0, 50),
    warnings,
    uncertain_mappings: uncertain,
  };
}
