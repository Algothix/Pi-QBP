/**
 * Question extractor preserving full source provenance and immutable raw references.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getLogger } from "../config.js";
import {
  CLEARED_RIGHTS_STATUSES,
  RightsStatus,
  addAudit,
  createProcessingRecord,
  createRawQuestionRecord,
  createRightsInfo,
  createSourceReference,
  utcNowIso,
} from "../schemas/questionSchema.js";

const logger = getLogger("qbp.extractor");

function cleanStr(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val.trim();
  if (typeof val === "object") return JSON.stringify(val);
  return String(val).trim();
}

export function parseOptionsValue(value) {
  const warnings = [];
  if (value === null || value === undefined) {
    return { options: [], warnings };
  }
  if (Array.isArray(value)) {
    return {
      options: value.map((v) => String(v ?? "").trim()).filter(Boolean),
      warnings,
    };
  }
  if (typeof value === "object") {
    const items = Object.entries(value).sort((a, b) =>
      String(a[0]).trim().toUpperCase().localeCompare(String(b[0]).trim().toUpperCase())
    );
    return {
      options: items.map(([, v]) => String(v ?? "").trim()).filter(Boolean),
      warnings,
    };
  }

  const raw = String(value).trim();
  if (!raw) {
    return { options: [], warnings };
  }

  if (raw.startsWith("[") || raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      return parseOptionsValue(parsed);
    } catch {
      // Fallback: try normalizing single-quoted Python-style list literals if safe
      try {
        if (raw.startsWith("[") && raw.endsWith("]") && !raw.includes('"')) {
          const jsonified = raw.replace(/'([^']*)'/g, (_, inner) =>
            JSON.stringify(inner)
          );
          const parsed = JSON.parse(jsonified);
          return parseOptionsValue(parsed);
        }
      } catch {
        // fall through
      }
      warnings.push("Options field looked like JSON/list but failed to parse.");
    }
  }

  if (raw.includes("||")) {
    return {
      options: raw.split("||").map((p) => p.trim()).filter(Boolean),
      warnings,
    };
  }
  if (raw.includes("|")) {
    return {
      options: raw.split("|").map((p) => p.trim()).filter(Boolean),
      warnings,
    };
  }
  if (raw.includes("\n")) {
    const lines = raw
      .split(/\r?\n/)
      .map((ln) => ln.trim())
      .filter(Boolean)
      .map((ln) => ln.replace(/^(?:\([A-Za-z0-9]+\)|[A-Za-z0-9][.):])\s+/, "").trim())
      .filter(Boolean);
    return { options: lines, warnings };
  }

  warnings.push("Options value could not be split into multiple choices cleanly.");
  return { options: [raw], warnings };
}

export function computeContentHash(question, options) {
  const normQ = String(question ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const normOpts = (options ?? []).map((o) =>
    String(o ?? "").trim().toLowerCase().replace(/\s+/g, " ")
  );
  const blob = JSON.stringify({ o: normOpts, q: normQ });
  return crypto.createHash("sha256").update(blob, "utf-8").digest("hex");
}

export function parseRightsStatus(rawStatus) {
  const norm = String(rawStatus ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "_");
  const mapping = {
    LICENSED: RightsStatus.LICENSED,
    ORIGINAL: RightsStatus.ORIGINAL,
    PUBLIC_DOMAIN: RightsStatus.PUBLIC_DOMAIN,
    PERMISSION_PENDING: RightsStatus.PERMISSION_PENDING,
    PROHIBITED: RightsStatus.PROHIBITED,
    COPYRIGHTED: RightsStatus.PROHIBITED,
    UNKNOWN: RightsStatus.UNKNOWN,
  };
  return mapping[norm] ?? RightsStatus.UNKNOWN;
}

/**
 * Extract traceable ProcessingRecord items from a LoadedDataset.
 * Never overwrites raw source files.
 * @param {object} dataset
 * @param {object} mapping
 * @param {object} [options]
 */
export function extractQuestions(
  dataset,
  mapping = {},
  {
    defaultRightsStatus = RightsStatus.UNKNOWN,
    defaultRightsEvidence = "",
    persistDir = null,
  } = {}
) {
  const records = [];
  const rows = dataset.records ?? [];

  rows.forEach((row, idx) => {
    const warnings = [];
    const rawFields = {};
    for (const [k, v] of Object.entries(row)) {
      if (!k.startsWith("__")) {
        rawFields[k] = v;
      }
    }

    const qText = mapping.question ? cleanStr(row[mapping.question]) : "";
    if (!qText) {
      warnings.push("Missing question text in source record.");
    }

    let options = [];
    if (Array.isArray(mapping.option_columns) && mapping.option_columns.length > 0) {
      for (const col of mapping.option_columns) {
        const val = cleanStr(row[col]);
        if (val) options.push(val);
      }
    } else if (mapping.options) {
      const parsed = parseOptionsValue(row[mapping.options]);
      options = parsed.options;
      warnings.push(...parsed.warnings);
    }

    const answer = mapping.answer ? cleanStr(row[mapping.answer]) : "";
    const explanation = mapping.explanation ? cleanStr(row[mapping.explanation]) : "";
    const exam = mapping.exam ? cleanStr(row[mapping.exam]) : "";
    const classLevel = mapping.class_level ? cleanStr(row[mapping.class_level]) : "";
    const subject = mapping.subject ? cleanStr(row[mapping.subject]) : "";
    const chapter = mapping.chapter ? cleanStr(row[mapping.chapter]) : "";
    const topic = mapping.topic ? cleanStr(row[mapping.topic]) : "";
    const difficulty = mapping.difficulty ? cleanStr(row[mapping.difficulty]) : "";
    const qtype = mapping.type ? cleanStr(row[mapping.type]) : "";

    let rightsStatus = defaultRightsStatus || RightsStatus.UNKNOWN;
    let rightsEvidence = String(defaultRightsEvidence ?? "");
    if (mapping.rights_status) {
      const rowStatus = cleanStr(row[mapping.rights_status]);
      if (rowStatus) rightsStatus = parseRightsStatus(rowStatus);
    }
    if (mapping.rights_evidence) {
      const rowEv = cleanStr(row[mapping.rights_evidence]);
      if (rowEv) rightsEvidence = rowEv;
    }

    const ocrConf = row.__ocr_confidence__;
    if (typeof ocrConf === "number" && ocrConf < 0.75) {
      warnings.push(
        `Low OCR confidence (${ocrConf.toFixed(2)}); manual text verification required.`
      );
    }

    const sourceRef = createSourceReference({
      source_filename: dataset.filename,
      file_sha256: dataset.file_sha256,
      file_format: dataset.file_format,
      dataset_id: dataset.dataset_id,
      record_index: idx,
      row_number: row.__source_row__ ?? null,
      page_number: row.__page_number__ ?? null,
      sheet_name: row.__sheet_name__ ?? dataset.selected_sheet ?? null,
      item_ref: row.__item_ref__ ?? `record:${idx}`,
      extraction_method: String(row.__extraction_method__ ?? "structured"),
      ocr_confidence: typeof ocrConf === "number" ? ocrConf : null,
    });

    const idSeed = `${dataset.dataset_id}:${idx}:${String(dataset.file_sha256).slice(0, 8)}`;
    const recordId = `q_${crypto.createHash("sha256").update(idSeed, "utf-8").digest("hex").slice(0, 12)}`;

    const rawRecord = createRawQuestionRecord({
      record_id: recordId,
      source: sourceRef,
      original_question: qText,
      original_options: options,
      original_answer: answer,
      original_explanation: explanation,
      original_exam: exam,
      original_class: classLevel,
      original_subject: subject,
      original_chapter: chapter,
      original_topic: topic,
      original_difficulty: difficulty,
      original_type: qtype,
      raw_fields: rawFields,
      extraction_warnings: warnings,
      content_hash: computeContentHash(qText, options),
    });

    const isClearedWithEvidence =
      CLEARED_RIGHTS_STATUSES.has(rightsStatus) && Boolean(rightsEvidence.trim());

    const rights = createRightsInfo({
      status: rightsStatus,
      evidence: rightsEvidence,
      source_note:
        rightsEvidence || rightsStatus !== RightsStatus.UNKNOWN
          ? "Rights derived from source metadata / user declaration."
          : "No rights documentation supplied.",
      cleared_by: isClearedWithEvidence ? "source_metadata" : null,
      cleared_at: isClearedWithEvidence ? utcNowIso() : null,
    });

    const proc = createProcessingRecord({
      record_id: recordId,
      dataset_id: dataset.dataset_id,
      stage: "extracted",
      raw: rawRecord,
      rights,
    });

    addAudit(proc, "extractor", "question_extracted", {
      source_filename: dataset.filename,
      record_index: idx,
      row_number: sourceRef.row_number,
      page_number: sourceRef.page_number,
      warnings,
    });

    records.push(proc);
  });

  if (persistDir) {
    fs.mkdirSync(persistDir, { recursive: true });
    const outPath = path.join(persistDir, `${dataset.dataset_id}_extracted.json`);
    fs.writeFileSync(outPath, JSON.stringify(records, null, 2), "utf-8");
    logger.info(`Persisted ${records.length} extracted records to ${path.basename(outPath)}`);
  }

  return records;
}
