/**
 * End-to-end modular processing pipeline with per-stage persistence and fault isolation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getLogger } from '../config.js';
import { ProviderNotConfiguredError } from '../providers/baseProvider.js';
import {
  DecisionCategory,
  RightsStatus,
  addAudit,
  utcNowIso,
} from '../schemas/questionSchema.js';
import { detectDuplicates } from './duplicateDetector.js';
import { extractQuestions } from './extractor.js';
import { normalizeRecord } from './normalizer.js';
import { decideQuality } from './qualityEngine.js';
import { purifyRecordWithQwen } from './qwenPurifier.js';
import { verifyRecord } from './verifier.js';

const logger = getLogger('qbp.pipeline');

function persistRecords(directory, filename, records) {
  fs.mkdirSync(directory, { recursive: true });
  const filePath = path.join(directory, filename);
  fs.writeFileSync(filePath, JSON.stringify(records, null, 2), 'utf-8');
  return filePath;
}

/**
 * Load all persisted ProcessingRecord items across dataset files in a stage directory.
 */
export function loadRecordsFromDir(directory) {
  if (!directory || !fs.existsSync(directory)) {
    return [];
  }
  const items = [];
  const files = fs
    .readdirSync(directory)
    .filter((f) => f.endsWith('.json'))
    .sort();

  for (const file of files) {
    const filePath = path.join(directory, file);
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (Array.isArray(raw)) {
        for (const entry of raw) {
          if (entry && typeof entry === 'object') {
            items.push(entry);
          }
        }
      }
    } catch (err) {
      logger.warn(`Failed to load records from ${file}: ${err.message}`);
    }
  }
  return items;
}

/**
 * Load the latest categorized records across approved, review, and rejected folders.
 */
export function loadAllCategorizedRecords(config) {
  const byId = new Map();
  const folders = [
    config.paths.approved_dir,
    config.paths.review_dir,
    config.paths.rejected_dir,
  ];
  for (const folder of folders) {
    for (const rec of loadRecordsFromDir(folder)) {
      const existing = byId.get(rec.record_id);
      if (!existing || String(rec.updated_at ?? '') >= String(existing.updated_at ?? '')) {
        byId.set(rec.record_id, rec);
      }
    }
  }
  return Array.from(byId.values());
}

/**
 * Persist an updated single record into its current category bucket file and remove stale copies.
 */
export function saveCategorizedRecord(record, config) {
  const category = record.quality?.category ?? DecisionCategory.REVIEW_REQUIRED;
  const folderMap = {
    [DecisionCategory.APPROVED_FOR_STAGING]: config.paths.approved_dir,
    [DecisionCategory.REVIEW_REQUIRED]: config.paths.review_dir,
    [DecisionCategory.REJECTED]: config.paths.rejected_dir,
  };
  const targetDir = folderMap[category] ?? config.paths.review_dir;
  fs.mkdirSync(targetDir, { recursive: true });

  // Remove from other category files for the same dataset_id
  for (const [cat, folder] of Object.entries(folderMap)) {
    if (!fs.existsSync(folder)) continue;
    const filePath = path.join(folder, `${record.dataset_id}_${cat.toLowerCase()}.json`);
    if (!fs.existsSync(filePath)) continue;
    try {
      const existing = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (Array.isArray(existing)) {
        const filtered = existing.filter((e) => e.record_id !== record.record_id);
        if (filtered.length !== existing.length) {
          fs.writeFileSync(filePath, JSON.stringify(filtered, null, 2), 'utf-8');
        }
      }
    } catch (err) {
      logger.warn(`Could not prune stale record from ${path.basename(filePath)}: ${err.message}`);
    }
  }

  const destFile = path.join(
    targetDir,
    `${record.dataset_id}_${category.toLowerCase()}.json`
  );
  let entries = [];
  if (fs.existsSync(destFile)) {
    try {
      const loaded = JSON.parse(fs.readFileSync(destFile, 'utf-8'));
      if (Array.isArray(loaded)) {
        entries = loaded.filter((e) => e.record_id !== record.record_id);
      }
    } catch {
      entries = [];
    }
  }
  entries.push(record);
  fs.writeFileSync(destFile, JSON.stringify(entries, null, 2), 'utf-8');
}

/**
 * Run the full QBP pipeline with fault isolation per question.
 */
export async function runPipeline(
  dataset,
  mapping,
  config,
  {
    qwenProvider = null,
    verifierProvider = null,
    useQwen = false,
    useVerifier = false,
    defaultRightsStatus = RightsStatus.UNKNOWN,
    defaultRightsEvidence = '',
    defaults = {},
    progressCallback = null,
  } = {}
) {
  const started = utcNowIso();
  const summary = {
    dataset_id: dataset.dataset_id,
    filename: dataset.filename,
    started_at: started,
    finished_at: started,
    total_extracted: 0,
    total_normalized: 0,
    total_qwen_purified: 0,
    total_verified: 0,
    approved_for_staging: 0,
    review_required: 0,
    rejected: 0,
    failed_questions: 0,
    qwen_used: false,
    verifier_used: false,
    errors: [],
    records: [],
  };

  function progress(msg, frac) {
    if (typeof progressCallback === 'function') {
      progressCallback(msg, Math.max(0.0, Math.min(1.0, frac)));
    }
  }

  // Stage 1: Extraction
  progress('Extracting questions from source dataset...', 0.1);
  const records = extractQuestions(dataset, mapping, {
    defaultRightsStatus,
    defaultRightsEvidence,
    persistDir: config.paths.extracted_dir,
  });
  summary.total_extracted = records.length;

  if (records.length === 0) {
    summary.finished_at = utcNowIso();
    summary.errors.push('No records extracted from dataset.');
    progress('No extractable records found.', 1.0);
    return summary;
  }

  // Stage 2: Normalization (per-question fault isolation)
  progress('Normalizing extracted questions...', 0.25);
  for (const rec of records) {
    try {
      normalizeRecord(rec, config.schema, { defaults });
      summary.total_normalized += 1;
    } catch (err) {
      summary.failed_questions += 1;
      summary.errors.push(`Normalization failed for ${rec.record_id}: ${err.message}`);
      addAudit(rec, 'normalizer', 'normalization_error', { error: err.message });
      logger.error(`Normalization failed for ${rec.record_id}: ${err.message}`);
    }
  }

  // Stage 3: Qwen AI Purification (only if requested AND configured)
  if (useQwen) {
    if (!qwenProvider || !qwenProvider.isConfigured) {
      const msg =
        'Qwen API is not configured; skipped AI purification and used deterministic normalization.';
      summary.errors.push(msg);
      logger.warn(msg);
    } else {
      summary.qwen_used = true;
      for (let i = 0; i < records.length; i++) {
        const rec = records[i];
        progress(
          `Purifying with Qwen (${i + 1}/${records.length})...`,
          0.3 + 0.3 * (i / Math.max(records.length, 1))
        );
        try {
          await purifyRecordWithQwen(rec, qwenProvider, config.schema);
          summary.total_qwen_purified += 1;
        } catch (err) {
          if (err instanceof ProviderNotConfiguredError) {
            summary.errors.push(err.message);
            break;
          }
          summary.failed_questions += 1;
          summary.errors.push(`Qwen purification failed for ${rec.record_id}: ${err.message}`);
          addAudit(rec, 'qwen_purifier', 'qwen_exception', { error: err.message });
          logger.error(`Qwen purification failed for ${rec.record_id}: ${err.message}`);
        }
      }
    }
  }

  persistRecords(config.paths.purified_dir, `${dataset.dataset_id}_purified.json`, records);

  // Stage 4: Duplicate Detection (against prior stored records + current batch)
  progress('Detecting exact and near-duplicate questions...', 0.65);
  const existing = loadAllCategorizedRecords(config).filter(
    (r) => r.dataset_id !== dataset.dataset_id
  );
  const dupMap = detectDuplicates(records, {
    existingRecords: existing,
    nearThreshold: config.duplicate_near_threshold,
    variantThreshold: config.duplicate_variant_threshold,
  });

  // Stage 5: Independent Verification
  const activeVerifier =
    useVerifier && verifierProvider && verifierProvider.isConfigured
      ? verifierProvider
      : null;
  if (useVerifier && !activeVerifier) {
    summary.errors.push(
      'Independent verifier requested but not configured; skipped blind-solve verification.'
    );
  }
  summary.verifier_used = activeVerifier !== null;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    progress(
      `Verifying question (${i + 1}/${records.length})...`,
      0.7 + 0.2 * (i / Math.max(records.length, 1))
    );
    try {
      await verifyRecord(rec, config.schema, {
        duplicateResult: dupMap[rec.record_id] ?? null,
        verifierProvider: activeVerifier,
      });
      summary.total_verified += 1;
    } catch (err) {
      summary.failed_questions += 1;
      summary.errors.push(`Verification failed for ${rec.record_id}: ${err.message}`);
      addAudit(rec, 'verifier', 'verification_exception', { error: err.message });
      logger.error(`Verification failed for ${rec.record_id}: ${err.message}`);
    }
  }

  persistRecords(config.paths.verified_dir, `${dataset.dataset_id}_verified.json`, records);

  // Stage 6: Quality Decision Engine
  progress('Applying quality decision gates...', 0.92);
  const approved = [];
  const review = [];
  const rejected = [];

  for (const rec of records) {
    const decision = decideQuality(rec);
    if (decision.category === DecisionCategory.APPROVED_FOR_STAGING) {
      approved.push(rec);
    } else if (decision.category === DecisionCategory.REJECTED) {
      rejected.push(rec);
    } else {
      review.push(rec);
    }
  }

  persistRecords(
    config.paths.approved_dir,
    `${dataset.dataset_id}_approved_for_staging.json`,
    approved
  );
  persistRecords(
    config.paths.review_dir,
    `${dataset.dataset_id}_review_required.json`,
    review
  );
  persistRecords(
    config.paths.rejected_dir,
    `${dataset.dataset_id}_rejected.json`,
    rejected
  );

  summary.approved_for_staging = approved.length;
  summary.review_required = review.length;
  summary.rejected = rejected.length;
  summary.records = records;
  summary.finished_at = utcNowIso();

  // Save run activity log entry
  fs.mkdirSync(config.paths.reports_dir, { recursive: true });
  const runLogPath = path.join(config.paths.reports_dir, 'activity_log.jsonl');
  const activity = {
    timestamp: summary.finished_at,
    dataset_id: summary.dataset_id,
    filename: summary.filename,
    extracted: summary.total_extracted,
    normalized: summary.total_normalized,
    qwen_purified: summary.total_qwen_purified,
    verified: summary.total_verified,
    approved_for_staging: summary.approved_for_staging,
    review_required: summary.review_required,
    rejected: summary.rejected,
    failed_questions: summary.failed_questions,
    qwen_used: summary.qwen_used,
    verifier_used: summary.verifier_used,
  };
  fs.appendFileSync(runLogPath, `${JSON.stringify(activity)}\n`, 'utf-8');

  progress('Pipeline complete.', 1.0);
  return summary;
}
