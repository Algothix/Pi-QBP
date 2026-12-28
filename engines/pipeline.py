"""End-to-end modular processing pipeline with per-stage persistence and fault isolation."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from config import AppConfig
from engines.dataset_analyzer import ColumnMapping
from engines.duplicate_detector import detect_duplicates
from engines.extractor import extract_questions
from engines.file_reader import LoadedDataset
from engines.normalizer import normalize_record
from engines.quality_engine import decide_quality
from engines.qwen_purifier import purify_record_with_qwen
from engines.verifier import verify_record
from providers.base_provider import BaseAIProvider, ProviderNotConfiguredError
from schemas.question_schema import (
    DecisionCategory,
    ProcessingRecord,
    RightsStatus,
    utc_now_iso,
)

logger = logging.getLogger("qbp.pipeline")


@dataclass
class PipelineRunSummary:
    dataset_id: str
    filename: str
    started_at: str
    finished_at: str
    total_extracted: int = 0
    total_normalized: int = 0
    total_qwen_purified: int = 0
    total_verified: int = 0
    approved_for_staging: int = 0
    review_required: int = 0
    rejected: int = 0
    failed_questions: int = 0
    qwen_used: bool = False
    verifier_used: bool = False
    errors: list[str] = field(default_factory=list)
    records: list[ProcessingRecord] = field(default_factory=list)


def _persist_records(directory: Path, filename: str, records: list[ProcessingRecord]) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / filename
    payload = [r.model_dump(mode="json") for r in records]
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    return path


def load_records_from_dir(directory: Path) -> list[ProcessingRecord]:
    """Load all persisted ProcessingRecord items across dataset files in a stage directory."""
    if not directory.exists():
        return []
    items: list[ProcessingRecord] = []
    for path in sorted(directory.glob("*.json")):
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                for entry in raw:
                    items.append(ProcessingRecord.model_validate(entry))
        except Exception as exc:
            logger.warning("Failed to load records from %s: %s", path.name, exc)
    return items


def load_all_categorized_records(config: AppConfig) -> list[ProcessingRecord]:
    """Load the latest categorized records across approved, review, and rejected folders."""
    by_id: dict[str, ProcessingRecord] = {}
    for folder in (
        config.paths.approved_dir,
        config.paths.review_dir,
        config.paths.rejected_dir,
    ):
        for rec in load_records_from_dir(folder):
            existing = by_id.get(rec.record_id)
            if existing is None or rec.updated_at >= existing.updated_at:
                by_id[rec.record_id] = rec
    return list(by_id.values())


def save_categorized_record(record: ProcessingRecord, config: AppConfig) -> None:
    """Persist an updated single record into its current category bucket file and remove stale copies."""
    category = record.quality.category if record.quality else DecisionCategory.REVIEW_REQUIRED
    folder_map = {
        DecisionCategory.APPROVED_FOR_STAGING: config.paths.approved_dir,
        DecisionCategory.REVIEW_REQUIRED: config.paths.review_dir,
        DecisionCategory.REJECTED: config.paths.rejected_dir,
    }
    target_dir = folder_map[category]
    target_dir.mkdir(parents=True, exist_ok=True)

    # Remove from other category files for the same dataset_id
    for cat, folder in folder_map.items():
        if not folder.exists():
            continue
        file_path = folder / f"{record.dataset_id}_{cat.value.lower()}.json"
        if not file_path.exists():
            continue
        try:
            existing = json.loads(file_path.read_text(encoding="utf-8"))
            if isinstance(existing, list):
                filtered = [e for e in existing if e.get("record_id") != record.record_id]
                if len(filtered) != len(existing):
                    file_path.write_text(
                        json.dumps(filtered, indent=2, ensure_ascii=False), encoding="utf-8"
                    )
        except Exception as exc:
            logger.warning("Could not prune stale record from %s: %s", file_path.name, exc)

    dest_file = target_dir / f"{record.dataset_id}_{category.value.lower()}.json"
    entries: list[dict] = []
    if dest_file.exists():
        try:
            loaded = json.loads(dest_file.read_text(encoding="utf-8"))
            if isinstance(loaded, list):
                entries = [e for e in loaded if e.get("record_id") != record.record_id]
        except Exception:
            entries = []
    entries.append(record.model_dump(mode="json"))
    dest_file.write_text(json.dumps(entries, indent=2, ensure_ascii=False), encoding="utf-8")


def run_pipeline(
    dataset: LoadedDataset,
    mapping: ColumnMapping,
    config: AppConfig,
    *,
    qwen_provider: BaseAIProvider | None = None,
    verifier_provider: BaseAIProvider | None = None,
    use_qwen: bool = False,
    use_verifier: bool = False,
    default_rights_status: RightsStatus = RightsStatus.UNKNOWN,
    default_rights_evidence: str = "",
    defaults: dict[str, str] | None = None,
    progress_callback: Callable[[str, float], None] | None = None,
) -> PipelineRunSummary:
    """Run the full QBP pipeline with fault isolation per question."""
    started = utc_now_iso()
    summary = PipelineRunSummary(
        dataset_id=dataset.dataset_id,
        filename=dataset.filename,
        started_at=started,
        finished_at=started,
    )

    def _progress(msg: str, frac: float) -> None:
        if progress_callback:
            progress_callback(msg, max(0.0, min(1.0, frac)))

    # Stage 1: Extraction
    _progress("Extracting questions from source dataset...", 0.1)
    records = extract_questions(
        dataset,
        mapping,
        default_rights_status=default_rights_status,
        default_rights_evidence=default_rights_evidence,
        persist_dir=config.paths.extracted_dir,
    )
    summary.total_extracted = len(records)

    if not records:
        summary.finished_at = utc_now_iso()
        summary.errors.append("No records extracted from dataset.")
        _progress("No extractable records found.", 1.0)
        return summary

    # Stage 2: Normalization
    _progress("Normalizing extracted questions...", 0.25)
    for rec in records:
        try:
            normalize_record(rec, config.schema, defaults=defaults)
            summary.total_normalized += 1
        except Exception as exc:
            summary.failed_questions += 1
            summary.errors.append(f"Normalization failed for {rec.record_id}: {exc}")
            rec.add_audit("normalizer", "normalization_error", {"error": str(exc)})
            logger.exception("Normalization failed for %s", rec.record_id)

    # Stage 3: Qwen AI Purification (only if requested AND configured)
    if use_qwen:
        if qwen_provider is None or not qwen_provider.is_configured:
            msg = "Qwen API is not configured; skipped AI purification and used deterministic normalization."
            summary.errors.append(msg)
            logger.warning(msg)
        else:
            summary.qwen_used = True
            for i, rec in enumerate(records):
                _progress(
                    f"Purifying with Qwen ({i + 1}/{len(records)})...",
                    0.30 + 0.30 * (i / max(len(records), 1)),
                )
                try:
                    purify_record_with_qwen(rec, qwen_provider, config.schema)
                    summary.total_qwen_purified += 1
                except ProviderNotConfiguredError as exc:
                    summary.errors.append(str(exc))
                    break
                except Exception as exc:
                    summary.failed_questions += 1
                    summary.errors.append(f"Qwen purification failed for {rec.record_id}: {exc}")
                    rec.add_audit("qwen_purifier", "qwen_exception", {"error": str(exc)})
                    logger.exception("Qwen purification failed for %s", rec.record_id)

    _persist_records(config.paths.purified_dir, f"{dataset.dataset_id}_purified.json", records)

    # Stage 4: Duplicate Detection (against prior stored records + current batch)
    _progress("Detecting exact and near-duplicate questions...", 0.65)
    existing = [
        r for r in load_all_categorized_records(config) if r.dataset_id != dataset.dataset_id
    ]
    dup_map = detect_duplicates(
        records,
        existing_records=existing,
        near_threshold=config.duplicate_near_threshold,
        variant_threshold=config.duplicate_variant_threshold,
    )

    # Stage 5: Independent Verification
    active_verifier = verifier_provider if (use_verifier and verifier_provider and verifier_provider.is_configured) else None
    if use_verifier and active_verifier is None:
        summary.errors.append("Independent verifier requested but not configured; skipped blind-solve verification.")
    summary.verifier_used = active_verifier is not None

    for i, rec in enumerate(records):
        _progress(
            f"Verifying question ({i + 1}/{len(records)})...",
            0.70 + 0.20 * (i / max(len(records), 1)),
        )
        try:
            verify_record(
                rec,
                config.schema,
                duplicate_result=dup_map.get(rec.record_id),
                verifier_provider=active_verifier,
            )
            summary.total_verified += 1
        except Exception as exc:
            summary.failed_questions += 1
            summary.errors.append(f"Verification failed for {rec.record_id}: {exc}")
            rec.add_audit("verifier", "verification_exception", {"error": str(exc)})
            logger.exception("Verification failed for %s", rec.record_id)

    _persist_records(config.paths.verified_dir, f"{dataset.dataset_id}_verified.json", records)

    # Stage 6: Quality Decision Engine
    _progress("Applying quality decision gates...", 0.92)
    approved: list[ProcessingRecord] = []
    review: list[ProcessingRecord] = []
    rejected: list[ProcessingRecord] = []

    for rec in records:
        decision = decide_quality(rec)
        if decision.category == DecisionCategory.APPROVED_FOR_STAGING:
            approved.append(rec)
        elif decision.category == DecisionCategory.REJECTED:
            rejected.append(rec)
        else:
            review.append(rec)

    _persist_records(
        config.paths.approved_dir,
        f"{dataset.dataset_id}_approved_for_staging.json",
        approved,
    )
    _persist_records(
        config.paths.review_dir,
        f"{dataset.dataset_id}_review_required.json",
        review,
    )
    _persist_records(
        config.paths.rejected_dir,
        f"{dataset.dataset_id}_rejected.json",
        rejected,
    )

    summary.approved_for_staging = len(approved)
    summary.review_required = len(review)
    summary.rejected = len(rejected)
    summary.records = records
    summary.finished_at = utc_now_iso()

    # Save run activity log entry
    run_log_path = config.paths.reports_dir / "activity_log.jsonl"
    activity = {
        "timestamp": summary.finished_at,
        "dataset_id": summary.dataset_id,
        "filename": summary.filename,
        "extracted": summary.total_extracted,
        "normalized": summary.total_normalized,
        "qwen_purified": summary.total_qwen_purified,
        "verified": summary.total_verified,
        "approved_for_staging": summary.approved_for_staging,
        "review_required": summary.review_required,
        "rejected": summary.rejected,
        "failed_questions": summary.failed_questions,
        "qwen_used": summary.qwen_used,
        "verifier_used": summary.verifier_used,
    }
    with run_log_path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(activity, ensure_ascii=False) + "\n")

    _progress("Pipeline complete.", 1.0)
    return summary
