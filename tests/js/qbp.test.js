/**
 * Comprehensive synthetic test suite for Pi-QBP (Node.js 22 ESM).
 * Uses node:test + node:assert/strict. All fixtures are synthetic.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import zlib from "node:zlib";
import XLSX from "xlsx";

import { ProviderConfig, loadConfig } from "../../src/config.js";
import { analyzeDataset, detectColumnMapping } from "../../src/engines/datasetAnalyzer.js";
import { detectDuplicates } from "../../src/engines/duplicateDetector.js";
import { extractQuestions } from "../../src/engines/extractor.js";
import {
  FileReadError,
  readDatasetFile,
  saveRawFileImmutable,
} from "../../src/engines/fileReader.js";
import { findEquivalentOptions, verifyMathClaims } from "../../src/engines/mathChecker.js";
import {
  normalizeAnswerForMcq,
  normalizeRecord,
  normalizeText,
} from "../../src/engines/normalizer.js";
import { runPipeline } from "../../src/engines/pipeline.js";
import {
  buildFirebaseJsonExport,
  buildFirebaseJsonlExport,
  writeExportFile,
} from "../../src/exporters/jsonExporter.js";
import { buildProcessingReport } from "../../src/exporters/reportExporter.js";
import {
  BaseAIProvider,
  ProviderNotConfiguredError,
  ProviderResponseError,
  parseJsonSyntacticRepair,
} from "../../src/providers/baseProvider.js";
import { QwenProvider } from "../../src/providers/qwenProvider.js";
import { ReviewActionError, applyReviewAction } from "../../src/review/reviewManager.js";
import {
  DecisionCategory,
  RightsStatus,
  VerificationState,
  buildFirebaseQuestion,
  createTokenUsage,
  validateExportAgainstJsonSchema,
  validateSingleQuestionDict,
} from "../../src/schemas/questionSchema.js";
import { createApp } from "../../src/server.js";

const tempDirs = [];

function makeTmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qbp-test-"));
  tempDirs.push(dir);
  return loadConfig(dir);
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sampleRow(overrides = {}) {
  return {
    exam: "jee",
    class: "12",
    subject: "Physics",
    topic: "Kinematics",
    difficulty: "Moderate",
    type: "MCQ_SINGLE",
    question: "A car moves with constant speed 10 m/s for 5 s. What distance does it travel?",
    option_a: "25 m",
    option_b: "50 m",
    option_c: "15 m",
    option_d: "100 m",
    correctAnswer: "B",
    explanation: "Distance = speed * time = 10 * 5 = 50 m. So option B is correct.",
    rights_status: "ORIGINAL",
    rights_evidence: "Synthetic QBP test fixture #1",
    ...overrides,
  };
}

/**
 * Build a minimal valid PDF buffer containing the given lines of text.
 */
function buildSyntheticPdf(lines) {
  const escapePdf = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const textOps = lines
    .map((ln, i) => `BT /F1 12 Tf 72 ${740 - i * 18} Td (${escapePdf(ln)}) Tj ET`)
    .join("\n");
  const streamBuf = Buffer.from(textOps, "utf-8");

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${streamBuf.length} >>\nstream\n${textOps}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf-8"));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, "utf-8");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, "utf-8");
}

/**
 * Build a minimal valid uncompressed (STORE) ZIP buffer for a synthetic .docx file.
 */
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf-8");
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf-8");
    const crc = zlib.crc32(dataBuf) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildSyntheticDocx(paragraphs) {
  const esc = (s) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = paragraphs
    .map((p) => `<w:p><w:r><w:t>${esc(p)}</w:t></w:r></w:p>`)
    .join("");
  const docXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${body}</w:body></w:document>`;
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    "</Types>";
  const rels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    "</Relationships>";

  return buildZip([
    { name: "[Content_Types].xml", data: contentTypes },
    { name: "_rels/.rels", data: rels },
    { name: "word/document.xml", data: docXml },
  ]);
}

describe("Pi-QBP Comprehensive Suite", () => {
  it("01. CSV extraction preserves raw fields and provenance", async () => {
    const cfg = makeTmpConfig();
    const csvText =
      "question,option_a,option_b,option_c,option_d,answer,explanation,subject,class,exam,topic,difficulty,type\n" +
      '"What is 2 + 2?",3,4,5,6,B,"2 + 2 = 4 so option B.",Mathematics,6,other,Arithmetic,Easy,MCQ_SINGLE\n';

    const { storedPath, fileSha256, datasetId } = saveRawFileImmutable(
      Buffer.from(csvText, "utf-8"),
      "synthetic.csv",
      cfg.paths.raw_dir
    );
    const ds = await readDatasetFile(storedPath, {
      originalFilename: "synthetic.csv",
      fileSha256,
      datasetId,
    });
    const analysis = analyzeDataset(ds);
    const recs = extractQuestions(ds, analysis.detected_mapping);

    assert.equal(recs.length, 1);
    assert.equal(recs[0].raw.original_question, "What is 2 + 2?");
    assert.deepEqual(recs[0].raw.original_options, ["3", "4", "5", "6"]);
    assert.equal(recs[0].raw.original_answer, "B");
    assert.equal(recs[0].raw.source.source_filename, "synthetic.csv");
    assert.equal(recs[0].raw.source.row_number, 2);
    assert.equal(recs[0].raw.source.file_sha256, fileSha256);
  });

  it("02. XLSX extraction reads active sheet and option columns", async () => {
    const cfg = makeTmpConfig();
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ["question", "A", "B", "C", "D", "correct_answer", "explanation", "subject"],
      [
        "SI unit of force?",
        "Joule",
        "Newton",
        "Watt",
        "Pascal",
        "B",
        "Force is measured in Newton.",
        "Physics",
      ],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, "Physics");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    const { storedPath, fileSha256, datasetId } = saveRawFileImmutable(
      buf,
      "synth.xlsx",
      cfg.paths.raw_dir
    );
    const ds = await readDatasetFile(storedPath, {
      originalFilename: "synth.xlsx",
      fileSha256,
      datasetId,
    });
    assert.equal(ds.selected_sheet, "Physics");
    const analysis = analyzeDataset(ds);
    const recs = extractQuestions(ds, analysis.detected_mapping);

    assert.equal(recs.length, 1);
    assert.deepEqual(recs[0].raw.original_options, ["Joule", "Newton", "Watt", "Pascal"]);
    assert.equal(recs[0].raw.source.sheet_name, "Physics");
  });

  it("03. JSON extraction reads questions array", async () => {
    const cfg = makeTmpConfig();
    const payload = {
      questions: [
        {
          exam: "jee",
          class: "12",
          subject: "Chemistry",
          topic: "Stoichiometry",
          difficulty: "Easy",
          type: "MCQ_SINGLE",
          question: "How many moles are in 18 g of water?",
          options: ["0.5", "1", "2", "18"],
          correctAnswer: "B",
          explanation: "Molar mass of water is 18 g/mol, so 18 / 18 = 1 mol.",
        },
      ],
    };
    const raw = Buffer.from(JSON.stringify(payload), "utf-8");
    const { storedPath, fileSha256, datasetId } = saveRawFileImmutable(
      raw,
      "synth.json",
      cfg.paths.raw_dir
    );
    const ds = await readDatasetFile(storedPath, {
      originalFilename: "synth.json",
      fileSha256,
      datasetId,
    });
    const analysis = analyzeDataset(ds);
    const recs = extractQuestions(ds, analysis.detected_mapping);

    assert.equal(recs.length, 1);
    assert.deepEqual(recs[0].raw.original_options, ["0.5", "1", "2", "18"]);
    assert.equal(recs[0].raw.source.item_ref, "item[0]");
  });

  it("04. JSONL extraction tracks malformed lines", async () => {
    const cfg = makeTmpConfig();
    const content =
      `${JSON.stringify({ question: "Q1: 1+1=?", options: ["1", "2"], answer: "B" })}\n` +
      "{bad json line\n" +
      `${JSON.stringify({ question: "Q2: 3+3=?", options: ["6", "7"], answer: "A" })}\n`;

    const { storedPath, fileSha256, datasetId } = saveRawFileImmutable(
      Buffer.from(content, "utf-8"),
      "synth.jsonl",
      cfg.paths.raw_dir
    );
    const ds = await readDatasetFile(storedPath, {
      originalFilename: "synth.jsonl",
      fileSha256,
      datasetId,
    });
    assert.equal(ds.records.length, 2);
    assert.equal(ds.malformed_lines.length, 1);
    assert.equal(ds.malformed_lines[0].line, 2);
    const analysis = analyzeDataset(ds);
    assert.equal(analysis.malformed_record_count, 1);
  });

  it("05. PDF text extraction parses unstructured question block", async () => {
    const cfg = makeTmpConfig();
    const pdfBuf = buildSyntheticPdf([
      "Q1. What is the chemical symbol for Sodium?",
      "A) So",
      "B) Na",
      "C) S",
      "D) Sn",
      "Answer: B",
      "Explanation: Sodium is derived from Latin Natrium, symbol Na.",
    ]);
    const { storedPath, fileSha256, datasetId } = saveRawFileImmutable(
      pdfBuf,
      "synth.pdf",
      cfg.paths.raw_dir
    );
    const ds = await readDatasetFile(storedPath, {
      originalFilename: "synth.pdf",
      fileSha256,
      datasetId,
    });
    assert.equal(ds.records.length, 1);
    const analysis = analyzeDataset(ds);
    const recs = extractQuestions(ds, analysis.detected_mapping);
    assert.ok(recs[0].raw.original_question.includes("Sodium"));
    assert.deepEqual(recs[0].raw.original_options, ["So", "Na", "S", "Sn"]);
    assert.equal(recs[0].raw.original_answer, "B");
  });

  it("06. DOCX extraction parses unstructured question block", async () => {
    const cfg = makeTmpConfig();
    const docxBuf = buildSyntheticDocx([
      "1. Which planet is known as the Red Planet?",
      "A) Venus",
      "B) Mars",
      "C) Jupiter",
      "D) Saturn",
      "Answer: B",
      "Explanation: Iron oxide on Mars gives it a reddish appearance.",
    ]);
    const { storedPath, fileSha256, datasetId } = saveRawFileImmutable(
      docxBuf,
      "synth.docx",
      cfg.paths.raw_dir
    );
    const ds = await readDatasetFile(storedPath, {
      originalFilename: "synth.docx",
      fileSha256,
      datasetId,
    });
    assert.equal(ds.records.length, 1);
    const analysis = analyzeDataset(ds);
    const recs = extractQuestions(ds, analysis.detected_mapping);
    assert.ok(recs[0].raw.original_question.includes("Red Planet"));
    assert.equal(recs[0].raw.original_options.length, 4);
    assert.equal(recs[0].raw.original_answer, "B");
  });

  it("06b. Immutable raw storage and unsupported format rejection", () => {
    const cfg = makeTmpConfig();
    const r1 = saveRawFileImmutable(
      Buffer.from("question\nHello\n", "utf-8"),
      "a.csv",
      cfg.paths.raw_dir
    );
    const r2 = saveRawFileImmutable(
      Buffer.from("question\nHello\n", "utf-8"),
      "a.csv",
      cfg.paths.raw_dir
    );
    assert.equal(r1.storedPath, r2.storedPath);
    assert.equal(r1.fileSha256, r2.fileSha256);
    assert.equal(r1.datasetId, r2.datasetId);

    assert.throws(
      () => saveRawFileImmutable(Buffer.from("data", "utf-8"), "notes.exe", cfg.paths.raw_dir),
      FileReadError
    );
  });

  it("07. Column mapping detection", () => {
    const cols = [
      "stem",
      "choice_a",
      "choice_b",
      "choice_c",
      "choice_d",
      "key",
      "rationale",
      "grade",
    ];
    const { mapping, confidence } = detectColumnMapping(cols);
    assert.equal(mapping.question, "stem");
    assert.deepEqual(mapping.option_columns, ["choice_a", "choice_b", "choice_c", "choice_d"]);
    assert.equal(mapping.answer, "key");
    assert.equal(mapping.explanation, "rationale");
    assert.equal(mapping.class_level, "grade");
    assert.ok(confidence.option_columns >= 0.9);
  });

  it("08. Question normalization", () => {
    assert.equal(
      normalizeText("  <b>Hello&nbsp;World</b>\r\n\r\n\r\nNext  "),
      "Hello World\n\nNext"
    );
    const r1 = normalizeAnswerForMcq("(b)", ["First", "Second", "Third"]);
    assert.equal(r1.answer, "B");
    assert.equal(r1.resolved, true);

    const r2 = normalizeAnswerForMcq("Second", ["First", "Second", "Third"]);
    assert.equal(r2.answer, "B");
    assert.equal(r2.resolved, true);

    const r3 = normalizeAnswerForMcq("Z", ["First", "Second"]);
    assert.equal(r3.answer, "Z");
    assert.equal(r3.resolved, false);
  });

  it("09. Strict schema validation rejects extra fields", () => {
    const valid = {
      exam: "jee",
      class: "12",
      subject: "Physics",
      topic: "Electrostatics",
      difficulty: "Moderate",
      type: "MCQ_SINGLE",
      question: "What is the potential at midpoint of +q and -q?",
      options: ["Zero", "kq/d", "2kq/d", "-2kq/d"],
      correctAnswer: "A",
      explanation: "Equal and opposite potentials cancel to zero.",
      verified: true,
    };
    const fq = buildFirebaseQuestion(valid);
    assert.deepEqual(fq, valid);
    assert.deepEqual(validateSingleQuestionDict(valid), []);
    assert.deepEqual(validateExportAgainstJsonSchema({ questions: [valid] }), []);

    const extra = { ...valid, extra_field: "forbidden" };
    assert.ok(validateSingleQuestionDict(extra).length > 0);
    assert.ok(validateExportAgainstJsonSchema({ questions: [extra] }).length > 0);
  });

  it("10. Invalid option IDs fail strict validation", () => {
    const invalid = {
      exam: "jee",
      class: "12",
      subject: "Physics",
      topic: "Optics",
      difficulty: "Easy",
      type: "MCQ_SINGLE",
      question: "Which lens converges parallel rays?",
      options: ["Convex", "Concave"],
      correctAnswer: "C",
      explanation: "Convex lens converges rays.",
      verified: false,
    };
    const errs = validateSingleQuestionDict(invalid);
    assert.ok(errs.length > 0);
  });

  it("11. Missing answers route to REVIEW_REQUIRED", async () => {
    const cfg = makeTmpConfig();
    const row = sampleRow({ correctAnswer: "" });
    const raw = Buffer.from(JSON.stringify({ questions: [row] }), "utf-8");
    const { storedPath, fileSha256, datasetId } = saveRawFileImmutable(
      raw,
      "missing_ans.json",
      cfg.paths.raw_dir
    );
    const ds = await readDatasetFile(storedPath, {
      originalFilename: "missing_ans.json",
      fileSha256,
      datasetId,
    });
    const mapping = analyzeDataset(ds).detected_mapping;
    const summary = await runPipeline(ds, mapping, cfg);

    assert.equal(summary.approved_for_staging, 0);
    assert.equal(summary.review_required, 1);
    assert.ok(
      summary.records[0].target_question === null ||
        summary.records[0].target_question.verified === false
    );
  });

  it("12. Duplicate detection & mathjs checks", async () => {
    const cfg = makeTmpConfig();
    const rows = [
      sampleRow({ question: "Calculate velocity when distance is 20 m and time is 4 s." }),
      sampleRow({ question: "Calculate velocity when distance is 20 m and time is 4 s." }),
      sampleRow({ question: "Calculate velocity when distance is 20m and time is 4s!" }),
    ];
    const raw = Buffer.from(JSON.stringify({ questions: rows }), "utf-8");
    const { storedPath, fileSha256, datasetId } = saveRawFileImmutable(
      raw,
      "dups.json",
      cfg.paths.raw_dir
    );
    const ds = await readDatasetFile(storedPath, {
      originalFilename: "dups.json",
      fileSha256,
      datasetId,
    });
    const recs = extractQuestions(ds, analyzeDataset(ds).detected_mapping);
    for (const r of recs) {
      normalizeRecord(r, cfg.schema);
    }
    const dupMap = detectDuplicates(recs, { nearThreshold: 90.0, variantThreshold: 78.0 });
    const statuses = recs.map((r) => dupMap[r.record_id].status);
    assert.equal(statuses[0], "UNIQUE");
    assert.equal(statuses[1], "EXACT_DUPLICATE");
    assert.ok(["EXACT_DUPLICATE", "NEAR_DUPLICATE"].includes(statuses[2]));

    const ok = verifyMathClaims("Compute 2+3", ["4", "5"], "We get 2 + 3 = 5.");
    assert.equal(ok.performed, true);
    assert.equal(ok.passed, true);

    const bad = verifyMathClaims("Compute 2+3", ["4", "5"], "We get 2 + 3 = 6.");
    assert.equal(bad.performed, true);
    assert.equal(bad.passed, false);

    const skipped = verifyMathClaims(
      "Which gas is most abundant in Earth's atmosphere?",
      ["Oxygen", "Nitrogen"],
      "Nitrogen makes up about 78% of dry air."
    );
    assert.equal(skipped.performed, false);
    assert.equal(skipped.passed, null);

    const pairs = findEquivalentOptions(["\\frac{1}{2}", "0.5", "2"]);
    assert.deepEqual(pairs, [[0, 1]]);
  });

  it("13. Rights status blocks staging (UNKNOWN -> REVIEW_REQUIRED, PROHIBITED -> REJECTED)", async () => {
    const cfg = makeTmpConfig();
    const rowUnknown = sampleRow({ rights_status: "UNKNOWN", rights_evidence: "" });
    const r1 = saveRawFileImmutable(
      Buffer.from(JSON.stringify({ questions: [rowUnknown] }), "utf-8"),
      "r_unknown.json",
      cfg.paths.raw_dir
    );
    const ds1 = await readDatasetFile(r1.storedPath, {
      originalFilename: "r_unknown.json",
      fileSha256: r1.fileSha256,
      datasetId: r1.datasetId,
    });
    const resU = await runPipeline(ds1, analyzeDataset(ds1).detected_mapping, cfg);
    assert.equal(resU.review_required, 1);
    assert.equal(resU.records[0].quality.category, DecisionCategory.REVIEW_REQUIRED);
    assert.equal(resU.records[0].target_question.verified, false);

    const rowProh = sampleRow({
      rights_status: "PROHIBITED",
      rights_evidence: "Restricted source",
    });
    const r2 = saveRawFileImmutable(
      Buffer.from(JSON.stringify({ questions: [rowProh] }), "utf-8"),
      "r_proh.json",
      cfg.paths.raw_dir
    );
    const ds2 = await readDatasetFile(r2.storedPath, {
      originalFilename: "r_proh.json",
      fileSha256: r2.fileSha256,
      datasetId: r2.datasetId,
    });
    const resP = await runPipeline(ds2, analyzeDataset(ds2).detected_mapping, cfg);
    assert.equal(resP.rejected, 1);
    assert.equal(resP.records[0].quality.category, DecisionCategory.REJECTED);
  });

  it("14. Verification state and human review audit trail", async () => {
    const cfg = makeTmpConfig();
    const row = sampleRow({ rights_status: "UNKNOWN", rights_evidence: "" });
    const r1 = saveRawFileImmutable(
      Buffer.from(JSON.stringify({ questions: [row] }), "utf-8"),
      "ver_state.json",
      cfg.paths.raw_dir
    );
    const ds = await readDatasetFile(r1.storedPath, {
      originalFilename: "ver_state.json",
      fileSha256: r1.fileSha256,
      datasetId: r1.datasetId,
    });
    const summary = await runPipeline(ds, analyzeDataset(ds).detected_mapping, cfg);
    const rec = summary.records[0];
    assert.equal(rec.verification.overall_state, VerificationState.UNCERTAIN);

    await assert.rejects(
      () =>
        applyReviewAction(rec, cfg, {
          decision: DecisionCategory.APPROVED_FOR_STAGING,
          reviewer: "qa_lead",
          notes: "Trying without rights.",
        }),
      ReviewActionError
    );

    const originalQ = rec.raw.original_question;
    const updated = await applyReviewAction(rec, cfg, {
      decision: DecisionCategory.APPROVED_FOR_STAGING,
      reviewer: "qa_lead",
      notes: "Verified question and cleared original authorship.",
      updates: { difficulty: "Easy" },
      rightsStatus: RightsStatus.ORIGINAL,
      rightsEvidence: "Authored internally 2026-12-28",
    });

    assert.equal(updated.quality.category, DecisionCategory.APPROVED_FOR_STAGING);
    assert.equal(updated.target_question.verified, true);
    assert.equal(updated.raw.original_question, originalQ);
    assert.deepEqual(updated.review.edited_fields, ["difficulty", "rights"]);
    assert.ok(fs.existsSync(path.join(cfg.paths.audit_dir, "review_audit.jsonl")));
  });

  it("15. JSON & JSONL export + companion processing report", async () => {
    const cfg = makeTmpConfig();
    const row = sampleRow();
    const r1 = saveRawFileImmutable(
      Buffer.from(JSON.stringify({ questions: [row] }), "utf-8"),
      "exp_ok.json",
      cfg.paths.raw_dir
    );
    const ds = await readDatasetFile(r1.storedPath, {
      originalFilename: "exp_ok.json",
      fileSha256: r1.fileSha256,
      datasetId: r1.datasetId,
    });
    const summary = await runPipeline(ds, analyzeDataset(ds).detected_mapping, cfg);
    assert.equal(summary.approved_for_staging, 1);

    const bundleJson = buildFirebaseJsonExport(summary.records, { strictFailOnInvalid: true });
    assert.equal(bundleJson.schema_valid, true);
    assert.equal(bundleJson.exported_count, 1);
    const parsed = JSON.parse(bundleJson.content);
    assert.deepEqual(Object.keys(parsed.questions[0]).sort(), [
      "class",
      "correctAnswer",
      "difficulty",
      "exam",
      "explanation",
      "options",
      "question",
      "subject",
      "topic",
      "type",
      "verified",
    ]);

    const bundleJsonl = buildFirebaseJsonlExport(summary.records, { strictFailOnInvalid: true });
    assert.equal(bundleJsonl.schema_valid, true);
    assert.equal(bundleJsonl.content.trim().split("\n").length, 1);

    const outPath = writeExportFile(bundleJson, path.join(cfg.paths.reports_dir, "export.json"));
    assert.ok(fs.existsSync(outPath));

    const report = buildProcessingReport(summary.records);
    assert.equal(report.summary.approved_for_staging, 1);
    assert.equal(report.records[0].stats.attempts, 0);
    assert.equal(report.records[0].difficulty_calibrated, false);
  });

  it("16. Pipeline recovery after a failed question + syntactic JSON repair + QwenProvider", async () => {
    class FlakyProvider extends BaseAIProvider {
      constructor() {
        super(
          new ProviderConfig({
            name: "qwen",
            base_url: "https://example.invalid/v1",
            api_key: "test-key",
            model: "qwen-test",
            rate_limit_rps: 0,
          })
        );
        this.calls = 0;
      }

      async completeJson({ promptVersion }) {
        this.calls += 1;
        if (this.calls === 1) {
          throw new Error("Simulated single-question crash");
        }
        return {
          content: "{}",
          parsed_json: {
            exam: "jee",
            class: "12",
            subject: "Physics",
            chapter: "Mechanics",
            topic: "Kinematics",
            concepts: ["speed", "distance"],
            type: "MCQ_SINGLE",
            difficulty: "Easy",
            question: "A car moves at 10 m/s for 5 s. Distance?",
            options: ["25 m", "50 m", "15 m", "100 m"],
            correctAnswer: "B",
            explanation: "Distance = 10 * 5 = 50 m. Option B.",
            explanation_steps: ["Distance = speed * time", "10 * 5 = 50 m"],
            answer_is_ai_candidate: true,
            explanation_is_ai_candidate: true,
            unresolved_fields: [],
            ambiguity_flags: [],
            suspected_errors: [],
          },
          model: "qwen-test",
          prompt_version: promptVersion,
          token_usage: createTokenUsage({
            prompt_tokens: 100,
            completion_tokens: 80,
            total_tokens: 180,
          }),
          latency_ms: 42.0,
        };
      }
    }

    const cfg = makeTmpConfig();
    const rows = [
      sampleRow({ question: "Question 1 that triggers failure." }),
      sampleRow({ question: "Question 2 that succeeds after recovery." }),
    ];
    const r1 = saveRawFileImmutable(
      Buffer.from(JSON.stringify({ questions: rows }), "utf-8"),
      "recover.json",
      cfg.paths.raw_dir
    );
    const ds = await readDatasetFile(r1.storedPath, {
      originalFilename: "recover.json",
      fileSha256: r1.fileSha256,
      datasetId: r1.datasetId,
    });

    const summary = await runPipeline(ds, analyzeDataset(ds).detected_mapping, cfg, {
      qwenProvider: new FlakyProvider(),
      useQwen: true,
    });

    assert.equal(summary.total_extracted, 2);
    assert.equal(summary.failed_questions, 1);
    assert.equal(summary.total_qwen_purified, 1);
    const rec2 = summary.records[1];
    assert.equal(rec2.purified.answer_is_ai_candidate, true);
    assert.equal(rec2.quality.category, DecisionCategory.REVIEW_REQUIRED);
    assert.equal(rec2.target_question.verified, false);

    // Syntactic JSON repair
    const { parsed, repaired } = parseJsonSyntacticRepair(
      'Here is the output:\n```json\n{"answer": "A", "note": "ok",}\n```'
    );
    assert.equal(repaired, true);
    assert.deepEqual(parsed, { answer: "A", note: "ok" });
    assert.throws(() => parseJsonSyntacticRepair("not json at all"), ProviderResponseError);

    // Unconfigured provider throws
    const unconf = new QwenProvider(
      new ProviderConfig({ name: "qwen", base_url: "", api_key: "", model: "" })
    );
    await assert.rejects(
      () => unconf.completeJson({ systemPrompt: "s", userPrompt: "u", promptVersion: "v1" }),
      ProviderNotConfiguredError
    );

    // Mock fetch adapter
    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          model: "qwen-plus",
          choices: [{ message: { content: '{"exam": "jee"}' }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );

    const provider = new QwenProvider(
      new ProviderConfig({
        name: "qwen",
        base_url: "https://mock.local/v1",
        api_key: "secret-should-never-leak",
        model: "qwen-plus",
        rate_limit_rps: 0,
      }),
      mockFetch
    );
    const resp = await provider.completeJson({
      systemPrompt: "s",
      userPrompt: "u",
      promptVersion: "v1",
    });
    assert.deepEqual(resp.parsed_json, { exam: "jee" });
    assert.equal(resp.token_usage.total_tokens, 20);
  });

  it("17. Express REST API endpoints work end-to-end", async () => {
    const cfg = makeTmpConfig();
    const app = createApp(cfg);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });

    try {
      const { port } = server.address();
      const base = `http://127.0.0.1:${port}`;

      // Health
      const health = await (await fetch(`${base}/api/health`)).json();
      assert.equal(health.ok, true);
      assert.equal(health.mode, "Local · Export-only");

      // Settings
      const settings = await (await fetch(`${base}/api/settings`)).json();
      assert.ok(settings.targetJsonSchema?.properties?.questions);

      // Upload
      const form = new FormData();
      const payload = JSON.stringify({
        questions: [sampleRow({ rights_status: "UNKNOWN", rights_evidence: "" })],
      });
      form.append("files", new Blob([payload], { type: "application/json" }), "api_test.json");
      const upRes = await fetch(`${base}/api/upload`, { method: "POST", body: form });
      assert.equal(upRes.status, 200);
      const upData = await upRes.json();
      assert.equal(upData.datasets.length, 1);
      const dsId = upData.datasets[0].datasetId;

      // Pipeline run
      const runRes = await fetch(`${base}/api/pipeline/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ datasetId: dsId }),
      });
      assert.equal(runRes.status, 200);
      const runData = await runRes.json();
      assert.equal(runData.summary.review_required, 1);
      const recordId = runData.records[0].record_id;

      // Review list & action
      const revList = await (await fetch(`${base}/api/review?category=REVIEW_REQUIRED`)).json();
      assert.equal(revList.count, 1);

      const revAct = await fetch(`${base}/api/review/${recordId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision: DecisionCategory.APPROVED_FOR_STAGING,
          reviewer: "api_tester",
          notes: "Cleared via API",
          rightsStatus: RightsStatus.ORIGINAL,
          rightsEvidence: "Synthetic API fixture",
        }),
      });
      assert.equal(revAct.status, 200);
      const revUpdated = await revAct.json();
      assert.equal(revUpdated.record.quality.category, DecisionCategory.APPROVED_FOR_STAGING);

      // Export
      const expRes = await fetch(`${base}/api/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subset: "approved", format: "json", saveToReports: true }),
      });
      assert.equal(expRes.status, 200);
      const expData = await expRes.json();
      assert.equal(expData.schemaValid, true);
      assert.equal(expData.exportedCount, 1);
      assert.ok(fs.existsSync(expData.savedPath));

      // Dashboard
      const dash = await (await fetch(`${base}/api/dashboard`)).json();
      assert.equal(dash.metrics.approvedForStaging, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
