/**
 * Immutable raw file reading for CSV, XLSX/XLS, JSON, JSONL, TXT, PDF, and DOCX.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseCsv } from "csv-parse/sync";
import mammoth from "mammoth";
import XLSX from "xlsx";
import { SUPPORTED_EXTENSIONS, getLogger } from "../config.js";

const logger = getLogger("qbp.file_reader");

export class FileReadError extends Error {
  constructor(message) {
    super(message);
    this.name = "FileReadError";
  }
}

export function computeSha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function computeFileSha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return computeSha256(buf);
}

export function sanitizeFilename(filename) {
  const base = path.basename(String(filename ?? ""));
  const cleaned = base.replace(/[^A-Za-z0-9._\- ]+/g, "_").trim();
  return cleaned || "uploaded_dataset";
}

/**
 * Save uploaded bytes without ever overwriting an existing raw file.
 * @param {Buffer|Uint8Array|string} data
 * @param {string} filename
 * @param {string} rawDir
 * @param {number} [maxUploadMb=50]
 * @returns {{ storedPath: string, fileSha256: string, datasetId: string }}
 */
export function saveRawFileImmutable(data, filename, rawDir, maxUploadMb = 50) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (!buf || buf.length === 0) {
    throw new FileReadError("Uploaded file is empty.");
  }

  const maxBytes = maxUploadMb * 1024 * 1024;
  if (buf.length > maxBytes) {
    throw new FileReadError(
      `File size (${(buf.length / (1024 * 1024)).toFixed(1)} MB) exceeds maximum limit (${maxUploadMb} MB).`
    );
  }

  const safeName = sanitizeFilename(filename);
  const ext = path.extname(safeName).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    throw new FileReadError(
      `Unsupported file format '${ext || "none"}'. Supported: ${SUPPORTED_EXTENSIONS.join(", ")}`
    );
  }

  fs.mkdirSync(rawDir, { recursive: true });
  const fileSha256 = computeSha256(buf);
  const datasetId = `ds_${fileSha256.slice(0, 12)}`;
  const stem = path.basename(safeName, ext);
  const storedPath = path.join(rawDir, `${datasetId}_${stem}${ext}`);

  if (fs.existsSync(storedPath)) {
    logger.info(`Raw file already archived immutably at ${path.basename(storedPath)}`);
  } else {
    fs.writeFileSync(storedPath, buf, { flag: "wx" });
    logger.info(
      `Archived immutable raw file ${path.basename(storedPath)} (${buf.length} bytes)`
    );
  }

  return { storedPath, fileSha256, datasetId };
}

function decodeTextBuffer(buf) {
  const warnings = [];
  let text = buf.toString("utf-8");
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  if (text.includes("\uFFFD")) {
    // Fallback to latin1 if utf-8 produced replacement characters
    text = buf.toString("latin1");
    warnings.push("Decoded using fallback encoding 'latin-1'.");
  }
  return { text, warnings };
}

function normalizeCellValue(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === "number") {
    return Number.isNaN(val) ? null : val;
  }
  if (typeof val === "boolean" || Array.isArray(val) || typeof val === "object") {
    if (val instanceof Date) return val.toISOString();
    return val;
  }
  const str = String(val);
  return str === "" ? null : str;
}

function readCsvFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const { text, warnings } = decodeTextBuffer(buf);
  if (!text.trim()) {
    throw new FileReadError("CSV file contains no data.");
  }

  let rows;
  try {
    rows = parseCsv(text, {
      columns: (header) => header.map((h) => String(h ?? "").trim()),
      skip_empty_lines: true,
      relax_column_count: true,
      trim: false,
    });
  } catch (err) {
    throw new FileReadError(`Failed to parse CSV file: ${err.message}`);
  }

  const columns = [];
  for (const row of rows) {
    for (const k of Object.keys(row)) {
      if (!columns.includes(k)) columns.push(k);
    }
  }

  const records = rows.map((row, idx) => {
    const rec = {};
    for (const col of columns) {
      rec[col] = normalizeCellValue(row[col]);
    }
    rec.__source_row__ = idx + 2;
    return rec;
  });

  return { records, columns, warnings, malformed: [] };
}

function readExcelFile(filePath, sheetName = null) {
  const warnings = [];
  let workbook;
  try {
    workbook = XLSX.readFile(filePath, { cellDates: true });
  } catch (err) {
    throw new FileReadError(`Failed to open Excel workbook: ${err.message}`);
  }

  const sheetNames = workbook.SheetNames ?? [];
  if (sheetNames.length === 0) {
    throw new FileReadError("Excel workbook contains no sheets.");
  }

  const chosen = sheetName && sheetNames.includes(sheetName) ? sheetName : sheetNames[0];
  if (sheetName && !sheetNames.includes(sheetName)) {
    warnings.push(`Requested sheet '${sheetName}' not found; loaded '${chosen}'.`);
  }

  const sheet = workbook.Sheets[chosen];
  let rawRows;
  try {
    rawRows = XLSX.utils.sheet_to_json(sheet, { defval: null });
  } catch (err) {
    throw new FileReadError(`Failed to read Excel sheet '${chosen}': ${err.message}`);
  }

  const columns = [];
  for (const row of rawRows) {
    for (const k of Object.keys(row)) {
      const cleanKey = String(k).trim();
      if (!columns.includes(cleanKey)) columns.push(cleanKey);
    }
  }

  const records = rawRows.map((row, idx) => {
    const rec = {};
    for (const [k, v] of Object.entries(row)) {
      rec[String(k).trim()] = normalizeCellValue(v);
    }
    for (const col of columns) {
      if (!(col in rec)) rec[col] = null;
    }
    rec.__source_row__ = idx + 2;
    rec.__sheet_name__ = chosen;
    return rec;
  });

  return { records, columns, warnings, sheetNames, selectedSheet: chosen };
}

function extractJsonRecords(payload) {
  const warnings = [];
  if (Array.isArray(payload)) {
    return { items: payload, warnings };
  }
  if (payload && typeof payload === "object") {
    for (const key of ["questions", "data", "items", "records", "results"]) {
      if (Array.isArray(payload[key])) {
        if (key !== "questions") {
          warnings.push(`Detected record array under top-level key '${key}'.`);
        }
        return { items: payload[key], warnings };
      }
    }
    warnings.push("JSON root is a single object; treated as a 1-record dataset.");
    return { items: [payload], warnings };
  }
  throw new FileReadError("JSON root must be an object or array of question objects.");
}

function readJsonFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const { text, warnings } = decodeTextBuffer(buf);
  if (!text.trim()) {
    throw new FileReadError("JSON file is empty.");
  }

  let payload;
  try {
    payload = JSON.parse(text);
  } catch (err) {
    throw new FileReadError(`Malformed JSON: ${err.message}`);
  }

  const { items, warnings: extraWarnings } = extractJsonRecords(payload);
  warnings.push(...extraWarnings);

  const records = [];
  const malformed = [];
  const columns = [];

  items.forEach((item, idx) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = { ...item, __item_ref__: `item[${idx}]` };
      for (const k of Object.keys(item)) {
        const ks = String(k);
        if (!columns.includes(ks)) columns.push(ks);
      }
      records.push(rec);
    } else {
      malformed.push({
        index: idx,
        reason: `Expected object, got ${Array.isArray(item) ? "array" : typeof item}`,
        raw: String(item).slice(0, 200),
      });
      warnings.push(`Skipped non-object JSON item at index ${idx}.`);
    }
  });

  return { records, columns, warnings, malformed };
}

function readJsonlFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const { text, warnings } = decodeTextBuffer(buf);
  if (!text.trim()) {
    throw new FileReadError("JSONL file is empty.");
  }

  const records = [];
  const malformed = [];
  const columns = [];
  const lines = text.split(/\r?\n/);

  lines.forEach((rawLine, idx) => {
    const lineNo = idx + 1;
    const stripped = rawLine.trim();
    if (!stripped) return;

    let obj;
    try {
      obj = JSON.parse(stripped);
    } catch (err) {
      malformed.push({
        line: lineNo,
        reason: `JSONParseError: ${err.message}`,
        raw: stripped.slice(0, 200),
      });
      return;
    }

    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      malformed.push({
        line: lineNo,
        reason: `Expected JSON object, got ${Array.isArray(obj) ? "array" : typeof obj}`,
        raw: stripped.slice(0, 200),
      });
      return;
    }

    const rec = {
      ...obj,
      __source_row__: lineNo,
      __item_ref__: `line:${lineNo}`,
    };
    for (const k of Object.keys(obj)) {
      const ks = String(k);
      if (!columns.includes(ks)) columns.push(ks);
    }
    records.push(rec);
  });

  if (malformed.length > 0) {
    warnings.push(`Found ${malformed.length} malformed line(s) in JSONL file.`);
  }

  return { records, columns, warnings, malformed };
}

const QUESTION_START_RE = /^\s*(?:Q(?:uestion)?\s*\.?\s*(\d+)|(\d{1,4})\s*[.):])\s+(.*\S)\s*$/i;
const OPTION_LINE_RE = /^\s*(?:\(([A-Fa-f])\)|([A-Fa-f])[.):])\s+(.*\S)\s*$/;
const ANSWER_LINE_RE = /^\s*(?:Ans(?:wer)?|Correct\s*Answer|Key)\s*[:=\-]\s*(.*\S)\s*$/i;
const EXPLANATION_LINE_RE = /^\s*(?:Exp(?:lanation)?|Sol(?:ution)?|Rationale)\s*[:=\-]\s*(.*\S)\s*$/i;

/**
 * Parse question blocks from PDF/DOCX/TXT text blocks while retaining provenance.
 * @param {Array<{text: string, page_number?: number|null, item_ref?: string|null, ocr_confidence?: number|null}>} blocks
 * @param {string} extractionMethod
 */
export function parseUnstructuredBlocks(blocks, extractionMethod = "text") {
  const warnings = [];
  const parsedQuestions = [];
  let current = null;
  let activeField = null;

  function flush() {
    if (current && String(current.question ?? "").trim()) {
      current.question = current.question.trim();
      if (current.explanation) {
        current.explanation = current.explanation.trim();
      }
      current.options = (current.options ?? []).map((o) => o.trim()).filter(Boolean);
      parsedQuestions.push(current);
    }
    current = null;
    activeField = null;
  }

  for (const block of blocks) {
    const textChunk = String(block.text ?? "");
    const pageNum = block.page_number ?? null;
    const itemRef = block.item_ref ?? null;
    const ocrConf = block.ocr_confidence ?? null;

    for (const rawLine of textChunk.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;

      const qMatch = QUESTION_START_RE.exec(line);
      if (qMatch) {
        flush();
        const qNum = qMatch[1] || qMatch[2];
        current = {
          question: qMatch[3],
          options: [],
          correctAnswer: "",
          explanation: "",
          __page_number__: pageNum,
          __item_ref__: itemRef || `q:${qNum}`,
          __extraction_method__: extractionMethod,
          __ocr_confidence__: ocrConf,
        };
        activeField = "question";
        continue;
      }

      if (!current) {
        current = {
          question: line,
          options: [],
          correctAnswer: "",
          explanation: "",
          __page_number__: pageNum,
          __item_ref__: itemRef || `block:${parsedQuestions.length + 1}`,
          __extraction_method__: extractionMethod,
          __ocr_confidence__: ocrConf,
        };
        activeField = "question";
        continue;
      }

      const ansMatch = ANSWER_LINE_RE.exec(line);
      if (ansMatch) {
        current.correctAnswer = ansMatch[1].trim();
        activeField = "answer";
        continue;
      }

      const expMatch = EXPLANATION_LINE_RE.exec(line);
      if (expMatch) {
        const val = expMatch[1].trim();
        current.explanation = `${current.explanation} ${val}`.trim();
        activeField = "explanation";
        continue;
      }

      const optMatch = OPTION_LINE_RE.exec(line);
      if (optMatch) {
        current.options.push(optMatch[3].trim());
        activeField = "option";
        continue;
      }

      if (activeField === "explanation") {
        current.explanation = `${current.explanation} ${line}`.trim();
      } else if (activeField === "option" && current.options.length > 0) {
        current.options[current.options.length - 1] =
          `${current.options[current.options.length - 1]} ${line}`.trim();
      } else if (activeField === "question") {
        current.question = `${current.question} ${line}`.trim();
      } else {
        current.explanation = `${current.explanation} ${line}`.trim();
      }
    }
  }

  flush();

  if (parsedQuestions.length === 0) {
    warnings.push("No structured question blocks could be parsed from text.");
  }

  return { records: parsedQuestions, warnings };
}

function readTxtFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const { text, warnings } = decodeTextBuffer(buf);
  if (!text.trim()) {
    throw new FileReadError("TXT file is empty.");
  }
  const { records, warnings: parseWarnings } = parseUnstructuredBlocks(
    [{ text, page_number: null, item_ref: "txt:1" }],
    "text"
  );
  warnings.push(...parseWarnings);
  return {
    records,
    columns: ["question", "options", "correctAnswer", "explanation"],
    warnings,
    metadata: { char_count: text.length },
  };
}

async function readPdfFile(filePath, { ocrMinCharsPerPage = 40 } = {}) {
  const buf = fs.readFileSync(filePath);
  let parsed;
  try {
    const mod = await import("pdf-parse/lib/pdf-parse.js");
    const pdfParse = mod.default ?? mod;
    parsed = await pdfParse(new Uint8Array(buf));
  } catch (err) {
    throw new FileReadError(`Failed to parse PDF file: ${err.message}`);
  }

  const pageCount = parsed.numpages ?? 1;
  const text = String(parsed.text ?? "").trim();
  const warnings = [];
  let lowTextPages = 0;

  if (text.length < ocrMinCharsPerPage) {
    lowTextPages = pageCount;
    warnings.push(
      `PDF contains very little embedded text (${text.length} chars across ${pageCount} page(s)). Scanned PDFs require OCR preprocessing.`
    );
  }

  if (!text) {
    warnings.push("No text could be extracted from this PDF.");
    return {
      records: [],
      columns: ["question", "options", "correctAnswer", "explanation"],
      warnings,
      metadata: { page_count: pageCount, ocr_pages: 0, low_text_pages: lowTextPages },
    };
  }

  const { records, warnings: parseWarnings } = parseUnstructuredBlocks(
    [{ text, page_number: 1, item_ref: "pdf:1" }],
    "pdf_text"
  );
  warnings.push(...parseWarnings);

  return {
    records,
    columns: ["question", "options", "correctAnswer", "explanation"],
    warnings,
    metadata: { page_count: pageCount, ocr_pages: 0, low_text_pages: lowTextPages },
  };
}

async function readDocxFile(filePath) {
  let result;
  try {
    result = await mammoth.extractRawText({ path: filePath });
  } catch (err) {
    throw new FileReadError(`Failed to read DOCX file: ${err.message}`);
  }

  const warnings = (result.messages ?? []).map((m) => m.message).filter(Boolean);
  const text = String(result.value ?? "").trim();
  if (!text) {
    warnings.push("DOCX file contains no extractable text.");
    return {
      records: [],
      columns: ["question", "options", "correctAnswer", "explanation"],
      warnings,
      metadata: { char_count: 0, mode: "text" },
    };
  }

  const { records, warnings: parseWarnings } = parseUnstructuredBlocks(
    [{ text, page_number: null, item_ref: "docx:body" }],
    "docx_text"
  );
  warnings.push(...parseWarnings);

  return {
    records,
    columns: ["question", "options", "correctAnswer", "explanation"],
    warnings,
    metadata: { char_count: text.length, mode: "text" },
  };
}

/**
 * Read a supported raw dataset file from disk into a LoadedDataset object.
 * @param {string} filePath
 * @param {object} [options]
 */
export async function readDatasetFile(
  filePath,
  {
    originalFilename = null,
    fileSha256 = null,
    datasetId = null,
    sheetName = null,
    ocrEnabled = false,
    ocrMinCharsPerPage = 40,
  } = {}
) {
  if (!fs.existsSync(filePath)) {
    throw new FileReadError(`File not found: ${filePath}`);
  }

  const ext = path.extname(filePath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    throw new FileReadError(
      `Unsupported file format '${ext}'. Supported: ${SUPPORTED_EXTENSIONS.join(", ")}`
    );
  }

  const stat = fs.statSync(filePath);
  if (stat.size === 0) {
    throw new FileReadError("File is empty (0 bytes).");
  }

  const sha = fileSha256 || computeFileSha256(filePath);
  const dsId = datasetId || `ds_${sha.slice(0, 12)}`;
  const fname = originalFilename || path.basename(filePath);

  let records = [];
  let columns = [];
  let warnings = [];
  let malformed = [];
  let sheetNames = [];
  let selectedSheet = null;
  let isUnstructured = false;
  let metadata = {};

  if (ext === ".csv") {
    ({ records, columns, warnings, malformed } = readCsvFile(filePath));
  } else if (ext === ".xlsx" || ext === ".xls") {
    ({
      records,
      columns,
      warnings,
      sheetNames,
      selectedSheet,
    } = readExcelFile(filePath, sheetName));
  } else if (ext === ".json") {
    ({ records, columns, warnings, malformed } = readJsonFile(filePath));
  } else if (ext === ".jsonl") {
    ({ records, columns, warnings, malformed } = readJsonlFile(filePath));
  } else if (ext === ".txt") {
    ({ records, columns, warnings, metadata } = readTxtFile(filePath));
    isUnstructured = true;
  } else if (ext === ".pdf") {
    ({ records, columns, warnings, metadata } = await readPdfFile(filePath, {
      ocrEnabled,
      ocrMinCharsPerPage,
    }));
    isUnstructured = true;
  } else if (ext === ".docx") {
    ({ records, columns, warnings, metadata } = await readDocxFile(filePath));
    isUnstructured = true;
  }

  return {
    dataset_id: dsId,
    filename: fname,
    stored_path: filePath,
    file_sha256: sha,
    file_size_bytes: stat.size,
    file_format: ext.replace(/^\./, ""),
    records,
    columns,
    sheet_names: sheetNames,
    selected_sheet: selectedSheet,
    is_unstructured: isUnstructured,
    warnings,
    malformed_lines: malformed,
    metadata,
  };
}
