/**
 * Pi-QBP Express REST API & Static File Server (local, export-only).
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import cors from "cors";
import express from "express";
import multer from "multer";
import {
  APP_NAME,
  APP_VERSION,
  BASE_DIR,
  PROMPT_VERSION,
  SUPPORTED_EXTENSIONS,
  VERIFIER_PROMPT_VERSION,
  getLogger,
  loadConfig,
  setupLogging,
} from "./config.js";
import { analyzeDataset, createColumnMapping } from "./engines/datasetAnalyzer.js";
import { FileReadError, readDatasetFile, saveRawFileImmutable } from "./engines/fileReader.js";
import { loadAllCategorizedRecords, runPipeline } from "./engines/pipeline.js";
import {
  buildFirebaseJsonExport,
  buildFirebaseJsonlExport,
  buildInternalRecordsExport,
  writeExportFile,
} from "./exporters/jsonExporter.js";
import { buildProcessingReport, writeProcessingReport } from "./exporters/reportExporter.js";
import { QwenProvider } from "./providers/qwenProvider.js";
import { VerifierProvider } from "./providers/verifierProvider.js";
import { ReviewActionError, applyReviewAction } from "./review/reviewManager.js";
import {
  DecisionCategory,
  RightsStatus,
  VerificationState,
  loadQuestionJsonSchema,
} from "./schemas/questionSchema.js";

const logger = getLogger("qbp.server");

function loadActivityLog(config) {
  const logPath = path.join(config.paths.reports_dir, "activity_log.jsonl");
  if (!fs.existsSync(logPath)) return [];
  const lines = fs.readFileSync(logPath, "utf-8").split(/\r?\n/);
  const items = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      items.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed line
    }
  }
  return items.reverse();
}

function stripInternalKeys(rows, maxRows = 25) {
  return (rows ?? []).slice(0, maxRows).map((row) => {
    const clean = {};
    for (const [k, v] of Object.entries(row ?? {})) {
      if (!String(k).startsWith("__")) {
        clean[k] = v;
      }
    }
    return clean;
  });
}

function formatDatasetResponse(ds, analysis, mapping) {
  return {
    datasetId: ds.dataset_id,
    filename: ds.filename,
    fileFormat: ds.file_format,
    fileSizeBytes: ds.file_size_bytes,
    fileSha256: ds.file_sha256,
    recordCount: ds.records?.length ?? 0,
    columns: analysis.columns ?? [],
    sheetNames: ds.sheet_names ?? [],
    selectedSheet: ds.selected_sheet ?? null,
    warnings: ds.warnings ?? [],
    previewRows: stripInternalKeys(ds.records, 25),
    analysis,
    mapping,
  };
}

/**
 * Create and configure the Express app instance.
 *
 * @param {object} [customConfig]
 * @returns {import("express").Express}
 */
export function createApp(customConfig = null) {
  const config = customConfig ?? loadConfig();
  setupLogging(config);

  const app = express();
  app.use(cors());
  const isVercel = Boolean(config.is_vercel);
  app.use(express.json({ limit: isVercel ? "4mb" : "15mb" }));

  const publicDir = path.join(BASE_DIR, "public");
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
  }

  // Session-scoped in-memory dataset store with lightweight disk index for cold-start/restart recovery
  const datasetsMap = new Map();
  const analysesMap = new Map();
  const mappingsMap = new Map();
  let activeDatasetId = null;

  const datasetIndexPath = path.join(config.paths.raw_dir, "_dataset_index.json");

  function readDatasetIndex() {
    try {
      if (!fs.existsSync(datasetIndexPath)) return {};
      const parsed = JSON.parse(fs.readFileSync(datasetIndexPath, "utf-8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveDatasetIndexEntry(ds, mapping = null) {
    try {
      fs.mkdirSync(config.paths.raw_dir, { recursive: true });
      const idx = readDatasetIndex();
      idx[ds.dataset_id] = {
        datasetId: ds.dataset_id,
        filename: ds.filename,
        storedPath: ds.stored_path,
        fileSha256: ds.file_sha256,
        selectedSheet: ds.selected_sheet ?? null,
        mapping: mapping ?? null,
      };
      fs.writeFileSync(datasetIndexPath, JSON.stringify(idx, null, 2), "utf-8");
    } catch {
      // Non-fatal if storage is unavailable
    }
  }

  async function rehydrateDataset(id) {
    if (datasetsMap.has(id)) return datasetsMap.get(id);
    const idx = readDatasetIndex();
    const meta = idx[id];
    if (!meta || !meta.storedPath || !fs.existsSync(meta.storedPath)) return null;
    try {
      const ds = await readDatasetFile(meta.storedPath, {
        originalFilename: meta.filename,
        fileSha256: meta.fileSha256,
        datasetId: meta.datasetId,
        sheetName: meta.selectedSheet ?? undefined,
        ocrEnabled: config.ocr_enabled,
        ocrMinCharsPerPage: config.ocr_min_chars_per_page,
      });
      const analysis = analyzeDataset(ds);
      const effectiveMap = meta.mapping ? createColumnMapping(meta.mapping) : analysis.detected_mapping;
      datasetsMap.set(ds.dataset_id, ds);
      analysesMap.set(ds.dataset_id, analysis);
      mappingsMap.set(ds.dataset_id, effectiveMap);
      if (!activeDatasetId) activeDatasetId = ds.dataset_id;
      return ds;
    } catch {
      return null;
    }
  }

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: (config.max_upload_mb ?? 50) * 1024 * 1024,
    },
  });

  // 0. Root API endpoint
  app.get("/api", (_req, res) => {
    res.json({
      ok: true,
      appName: APP_NAME,
      appVersion: APP_VERSION,
      environment: isVercel ? "vercel" : "local",
    });
  });

  // 1. Health & configuration status
  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      appName: APP_NAME,
      appVersion: APP_VERSION,
      promptVersion: PROMPT_VERSION,
      verifierPromptVersion: VERIFIER_PROMPT_VERSION,
      environment: isVercel ? "vercel" : "local",
      ephemeralStorage: isVercel,
      maxUploadMb: config.max_upload_mb,
      mode: isVercel ? "Vercel · Ephemeral · Export-only" : "Local · Export-only",
      qwen: {
        configured: config.qwen.is_configured,
        model: config.qwen.model,
        baseUrl: config.qwen.base_url,
      },
      verifier: {
        configured: config.verifier.is_configured,
        model: config.verifier.model,
        baseUrl: config.verifier.base_url,
      },
      supportedExtensions: SUPPORTED_EXTENSIONS,
    });
  });

  // 2. Dashboard metrics & activity
  app.get("/api/dashboard", (_req, res) => {
    const records = loadAllCategorizedRecords(config);
    const activity = loadActivityLog(config);

    const datasetIds = new Set([
      ...records.map((r) => r.dataset_id).filter(Boolean),
      ...activity.map((a) => a.dataset_id).filter(Boolean),
    ]);

    const approved = records.filter(
      (r) => r.quality?.category === DecisionCategory.APPROVED_FOR_STAGING
    ).length;
    const reviewRequired = records.filter(
      (r) => r.quality?.category === DecisionCategory.REVIEW_REQUIRED
    ).length;
    const rejected = records.filter(
      (r) => r.quality?.category === DecisionCategory.REJECTED
    ).length;
    const normalizedPurified = records.filter((r) => r.purified != null).length;
    const passedVerification = records.filter(
      (r) => r.verification?.overall_state === VerificationState.VERIFIED
    ).length;

    const subjectCounts = new Map();
    for (const rec of records) {
      const subj =
        (rec.purified?.subject || rec.raw?.original_subject || "Unclassified").trim() ||
        "Unclassified";
      subjectCounts.set(subj, (subjectCounts.get(subj) ?? 0) + 1);
    }

    const subjectDistribution = [...subjectCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([subject, count]) => ({ subject, count }));

    res.json({
      metrics: {
        datasetsProcessed: datasetIds.size,
        questionsExtracted: records.length,
        normalizedPurified,
        passedVerification,
        approvedForStaging: approved,
        reviewRequired,
        rejected,
      },
      decisionBreakdown: [
        {
          category: "Approved for Staging",
          key: DecisionCategory.APPROVED_FOR_STAGING,
          count: approved,
        },
        {
          category: "Review Required",
          key: DecisionCategory.REVIEW_REQUIRED,
          count: reviewRequired,
        },
        {
          category: "Rejected",
          key: DecisionCategory.REJECTED,
          count: rejected,
        },
      ],
      subjectDistribution,
      activity: activity.slice(0, 50),
    });
  });

  // 3. Multi-file upload -> immutable raw storage -> read -> analyze
  app.post("/api/upload", upload.any(), async (req, res, next) => {
    try {
      const files = req.files ?? [];
      if (files.length === 0) {
        return res.status(400).json({ error: "No files uploaded." });
      }

      const uploadedResults = [];
      for (const file of files) {
        const { storedPath, fileSha256, datasetId } = saveRawFileImmutable(
          file.buffer,
          file.originalname,
          config.paths.raw_dir,
          config.max_upload_mb
        );

        const ds = await readDatasetFile(storedPath, {
          originalFilename: file.originalname,
          fileSha256,
          datasetId,
          ocrEnabled: config.ocr_enabled,
          ocrMinCharsPerPage: config.ocr_min_chars_per_page,
        });

        const analysis = analyzeDataset(ds);
        datasetsMap.set(ds.dataset_id, ds);
        analysesMap.set(ds.dataset_id, analysis);
        mappingsMap.set(ds.dataset_id, analysis.detected_mapping);
        activeDatasetId = ds.dataset_id;
        saveDatasetIndexEntry(ds, analysis.detected_mapping);

        uploadedResults.push(formatDatasetResponse(ds, analysis, analysis.detected_mapping));
      }

      return res.json({
        datasets: uploadedResults,
        activeDatasetId,
      });
    } catch (err) {
      if (err instanceof FileReadError) {
        return res.status(400).json({ error: err.message });
      }
      return next(err);
    }
  });

  // 4. List loaded datasets (rehydrating any indexed files from disk)
  app.get("/api/datasets", async (_req, res) => {
    const idx = readDatasetIndex();
    for (const id of Object.keys(idx)) {
      if (!datasetsMap.has(id)) {
        await rehydrateDataset(id);
      }
    }
    const list = [];
    for (const [id, ds] of datasetsMap.entries()) {
      list.push(formatDatasetResponse(ds, analysesMap.get(id), mappingsMap.get(id)));
    }
    res.json({
      datasets: list,
      activeDatasetId,
    });
  });

  // 5. Switch Excel sheet & re-analyze
  app.post("/api/datasets/:id/sheet", async (req, res, next) => {
    try {
      const ds = await rehydrateDataset(req.params.id);
      if (!ds) {
        return res.status(404).json({ error: `Dataset '${req.params.id}' not found.` });
      }
      const sheetName = req.body?.sheetName;
      if (!sheetName) {
        return res.status(400).json({ error: "sheetName is required." });
      }

      const newDs = await readDatasetFile(ds.stored_path, {
        originalFilename: ds.filename,
        fileSha256: ds.file_sha256,
        datasetId: ds.dataset_id,
        sheetName,
        ocrEnabled: config.ocr_enabled,
        ocrMinCharsPerPage: config.ocr_min_chars_per_page,
      });

      const analysis = analyzeDataset(newDs);
      datasetsMap.set(newDs.dataset_id, newDs);
      analysesMap.set(newDs.dataset_id, analysis);
      mappingsMap.set(newDs.dataset_id, analysis.detected_mapping);
      saveDatasetIndexEntry(newDs, analysis.detected_mapping);

      return res.json(formatDatasetResponse(newDs, analysis, analysis.detected_mapping));
    } catch (err) {
      if (err instanceof FileReadError) {
        return res.status(400).json({ error: err.message });
      }
      return next(err);
    }
  });

  // 6. Run QBP pipeline
  app.post("/api/pipeline/run", async (req, res, next) => {
    try {
      const {
        datasetId,
        mapping,
        useQwen = false,
        useVerifier = false,
        defaultRightsStatus = RightsStatus.UNKNOWN,
        defaultRightsEvidence = "",
        defaults = {},
      } = req.body ?? {};

      const targetId = datasetId || activeDatasetId;
      const ds = targetId ? await rehydrateDataset(targetId) : null;
      if (!ds) {
        return res
          .status(404)
          .json({ error: "Dataset not found. Upload a dataset before running the pipeline." });
      }

      const effectiveMapping = mapping
        ? createColumnMapping(mapping)
        : mappingsMap.get(ds.dataset_id);
      if (!effectiveMapping?.question) {
        return res
          .status(400)
          .json({ error: "No question column mapped. Map the question text column first." });
      }
      mappingsMap.set(ds.dataset_id, effectiveMapping);
      saveDatasetIndexEntry(ds, effectiveMapping);

      const qwenProvider = config.qwen.is_configured ? new QwenProvider(config.qwen) : null;
      const verifierProvider = config.verifier.is_configured
        ? new VerifierProvider(config.verifier)
        : null;

      const summary = await runPipeline(ds, effectiveMapping, config, {
        qwenProvider,
        verifierProvider,
        useQwen: Boolean(useQwen),
        useVerifier: Boolean(useVerifier),
        defaultRightsStatus: defaultRightsStatus || RightsStatus.UNKNOWN,
        defaultRightsEvidence: String(defaultRightsEvidence ?? "").trim(),
        defaults: defaults && typeof defaults === "object" ? defaults : {},
      });

      return res.json({
        summary: {
          dataset_id: summary.dataset_id,
          filename: summary.filename,
          total_extracted: summary.total_extracted,
          total_qwen_purified: summary.total_qwen_purified,
          total_verified_pass: summary.total_verified_pass,
          approved_for_staging: summary.approved_for_staging,
          review_required: summary.review_required,
          rejected: summary.rejected,
          failed_questions: summary.failed_questions,
          errors: summary.errors,
          started_at: summary.started_at,
          completed_at: summary.completed_at,
        },
        records: summary.records,
      });
    } catch (err) {
      return next(err);
    }
  });

  // 7. List categorized records for Review Queue
  app.get("/api/review", (req, res) => {
    const category = String(req.query.category ?? "").trim();
    const records = loadAllCategorizedRecords(config);
    const filtered =
      !category || category === "ALL"
        ? records
        : records.filter((r) => r.quality?.category === category);

    res.json({
      total: records.length,
      count: filtered.length,
      records: filtered,
    });
  });

  // 8. Apply human review action / edits / rights clearance
  app.post("/api/review/:recordId", async (req, res, next) => {
    try {
      const records = loadAllCategorizedRecords(config);
      const rec = records.find((r) => r.record_id === req.params.recordId);
      if (!rec) {
        return res.status(404).json({ error: `Record '${req.params.recordId}' not found.` });
      }

      const {
        decision,
        reviewer = "local_reviewer",
        notes = "",
        updates = null,
        rightsStatus = null,
        rightsEvidence = null,
      } = req.body ?? {};

      const updated = await applyReviewAction(rec, config, {
        decision,
        reviewer,
        notes,
        updates,
        rightsStatus,
        rightsEvidence,
        persist: true,
      });

      return res.json({ record: updated });
    } catch (err) {
      if (err instanceof ReviewActionError) {
        return res.status(400).json({ error: err.message });
      }
      return next(err);
    }
  });

  // 9. Export validated JSON / JSONL / internal records / processing report
  app.post("/api/export", (req, res) => {
    const {
      subset = "approved",
      format = "json",
      saveToReports = false,
    } = req.body ?? {};

    const records = loadAllCategorizedRecords(config);
    const fmtLower = String(format).toLowerCase() === "jsonl" ? "jsonl" : "json";
    const mimeType = fmtLower === "jsonl" ? "application/x-ndjson" : "application/json";
    const ts = new Date()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d+Z$/, "Z");

    if (subset === "approved") {
      const approved = records.filter(
        (r) => r.quality?.category === DecisionCategory.APPROVED_FOR_STAGING
      );
      const bundle =
        fmtLower === "jsonl"
          ? buildFirebaseJsonlExport(approved)
          : buildFirebaseJsonExport(approved);
      const filename = `qbp_approved_staging_${ts}.${fmtLower}`;
      let savedPath = null;
      if (saveToReports) {
        savedPath = writeExportFile(bundle, path.join(config.paths.reports_dir, filename));
      }
      return res.json({
        filename,
        mimeType,
        content: bundle.content,
        schemaValid: bundle.schema_valid,
        exportedCount: bundle.exported_count,
        skippedCount: bundle.skipped_count,
        skippedReasons: bundle.skipped_reasons,
        validationErrors: bundle.validation_errors,
        savedPath,
      });
    }

    if (subset === "review" || subset === "rejected") {
      const targetCategory =
        subset === "review" ? DecisionCategory.REVIEW_REQUIRED : DecisionCategory.REJECTED;
      const targetList = records.filter((r) => r.quality?.category === targetCategory);
      const slug = subset === "review" ? "review_required" : "rejected";
      const content = buildInternalRecordsExport(targetList, { asJsonl: fmtLower === "jsonl" });
      const filename = `qbp_${slug}_${ts}.${fmtLower}`;
      let savedPath = null;
      if (saveToReports) {
        const dest = path.join(config.paths.reports_dir, filename);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content, "utf-8");
        savedPath = dest;
      }
      return res.json({
        filename,
        mimeType,
        content,
        schemaValid: true,
        exportedCount: targetList.length,
        skippedCount: 0,
        skippedReasons: [],
        validationErrors: [],
        savedPath,
      });
    }

    if (subset === "report") {
      const report = buildProcessingReport(records);
      const content = JSON.stringify(report, null, 2);
      const filename = `qbp_processing_report_${ts}.json`;
      let savedPath = null;
      if (saveToReports) {
        savedPath = writeProcessingReport(report, path.join(config.paths.reports_dir, filename));
      }
      return res.json({
        filename,
        mimeType: "application/json",
        content,
        schemaValid: true,
        exportedCount: records.length,
        skippedCount: 0,
        skippedReasons: [],
        validationErrors: [],
        savedPath,
      });
    }

    return res.status(400).json({ error: `Unsupported export subset: ${subset}` });
  });

  // 10. Settings, masked provider summaries, configurable schema enums & target schema
  app.get("/api/settings", (_req, res) => {
    res.json({
      qwen: config.qwen.maskedSummary(),
      verifier: config.verifier.maskedSummary(),
      promptVersion: PROMPT_VERSION,
      verifierPromptVersion: VERIFIER_PROMPT_VERSION,
      schemaConfig: config.schema,
      targetJsonSchema: loadQuestionJsonSchema(),
    });
  });

  // Global error handler
  app.use((err, _req, res, _next) => {
    logger.error(`Unhandled server error: ${err?.message ?? err}`);
    const status = err?.status || (err?.code === "LIMIT_FILE_SIZE" ? 413 : 500);
    res.status(status).json({ error: err?.message || "Internal server error" });
  });

  return app;
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const port = Number.parseInt(process.env.PORT ?? "3000", 10) || 3000;
  const app = createApp();
  app.listen(port, () => {
    logger.info(`${APP_NAME} v${APP_VERSION} listening on http://localhost:${port}`);
  });
}
