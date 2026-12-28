"""Question extractor preserving full source provenance."""

from __future__ import annotations

import ast
import hashlib
import json
import logging
import re
from pathlib import Path
from typing import Any

from engines.dataset_analyzer import ColumnMapping
from engines.file_reader import LoadedDataset
from schemas.question_schema import (
    ProcessingRecord,
    RawQuestionRecord,
    RightsInfo,
    RightsStatus,
    SourceReference,
    utc_now_iso,
)

logger = logging.getLogger("qbp.extractor")


def _clean_str(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, str):
        return val.strip()
    if isinstance(val, (dict, list)):
        return json.dumps(val, ensure_ascii=False)
    return str(val).strip()


def _parse_options_value(value: Any) -> tuple[list[str], list[str]]:
    """Parse an options field (list, JSON string, Python literal, or delimited text)."""
    warnings: list[str] = []
    if value is None:
        return [], warnings
    if isinstance(value, list):
        return [str(v).strip() for v in value if str(v).strip()], warnings
    if isinstance(value, dict):
        # Preserve A/B/C/D order if dict keys look like option labels
        items = sorted(value.items(), key=lambda kv: str(kv[0]).strip().upper())
        return [str(v).strip() for _, v in items if str(v).strip()], warnings

    raw = str(value).strip()
    if not raw:
        return [], warnings

    # Try JSON array/dict
    if raw.startswith("[") or raw.startswith("{"):
        try:
            parsed = json.loads(raw)
            return _parse_options_value(parsed)
        except json.JSONDecodeError:
            try:
                parsed = ast.literal_eval(raw)
                return _parse_options_value(parsed)
            except (ValueError, SyntaxError):
                warnings.append("Options field looked like JSON/list but failed to parse.")

    # Pipe or semicolon separated fallback
    if "||" in raw:
        return [p.strip() for p in raw.split("||") if p.strip()], warnings
    if "|" in raw:
        return [p.strip() for p in raw.split("|") if p.strip()], warnings
    if "\n" in raw:
        lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
        stripped = [re.sub(r"^(?:\([A-Za-z0-9]+\)|[A-Za-z0-9][.):])\s+", "", ln) for ln in lines]
        return [s.strip() for s in stripped if s.strip()], warnings

    warnings.append("Options value could not be split into multiple choices cleanly.")
    return [raw], warnings


def _compute_content_hash(question: str, options: list[str]) -> str:
    norm_q = re.sub(r"\s+", " ", question.strip().lower())
    norm_opts = [re.sub(r"\s+", " ", o.strip().lower()) for o in options]
    blob = json.dumps({"q": norm_q, "o": norm_opts}, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def _parse_rights_status(raw_status: str) -> RightsStatus:
    norm = raw_status.strip().upper().replace(" ", "_")
    mapping = {
        "LICENSED": RightsStatus.LICENSED,
        "ORIGINAL": RightsStatus.ORIGINAL,
        "PUBLIC_DOMAIN": RightsStatus.PUBLIC_DOMAIN,
        "PERMISSION_PENDING": RightsStatus.PERMISSION_PENDING,
        "PROHIBITED": RightsStatus.PROHIBITED,
        "COPYRIGHTED": RightsStatus.PROHIBITED,
        "UNKNOWN": RightsStatus.UNKNOWN,
    }
    return mapping.get(norm, RightsStatus.UNKNOWN)


def extract_questions(
    dataset: LoadedDataset,
    mapping: ColumnMapping,
    *,
    default_rights_status: RightsStatus = RightsStatus.UNKNOWN,
    default_rights_evidence: str = "",
    persist_dir: Path | None = None,
) -> list[ProcessingRecord]:
    """Extract traceable `ProcessingRecord` items from a `LoadedDataset`."""
    records: list[ProcessingRecord] = []

    for idx, row in enumerate(dataset.records):
        warnings: list[str] = []
        raw_fields = {k: v for k, v in row.items() if not k.startswith("__")}

        q_text = _clean_str(row.get(mapping.question)) if mapping.question else ""
        if not q_text:
            warnings.append("Missing question text in source record.")

        options: list[str] = []
        if mapping.option_columns:
            for col in mapping.option_columns:
                val = _clean_str(row.get(col))
                if val:
                    options.append(val)
        elif mapping.options:
            options, opt_warnings = _parse_options_value(row.get(mapping.options))
            warnings.extend(opt_warnings)

        answer = _clean_str(row.get(mapping.answer)) if mapping.answer else ""
        explanation = _clean_str(row.get(mapping.explanation)) if mapping.explanation else ""
        exam = _clean_str(row.get(mapping.exam)) if mapping.exam else ""
        class_level = _clean_str(row.get(mapping.class_level)) if mapping.class_level else ""
        subject = _clean_str(row.get(mapping.subject)) if mapping.subject else ""
        chapter = _clean_str(row.get(mapping.chapter)) if mapping.chapter else ""
        topic = _clean_str(row.get(mapping.topic)) if mapping.topic else ""
        difficulty = _clean_str(row.get(mapping.difficulty)) if mapping.difficulty else ""
        qtype = _clean_str(row.get(mapping.type)) if mapping.type else ""

        # Rights come ONLY from documented source fields or explicit user input
        rights_status = default_rights_status
        rights_evidence = default_rights_evidence
        if mapping.rights_status:
            row_r_status = _clean_str(row.get(mapping.rights_status))
            if row_r_status:
                rights_status = _parse_rights_status(row_r_status)
        if mapping.rights_evidence:
            row_r_ev = _clean_str(row.get(mapping.rights_evidence))
            if row_r_ev:
                rights_evidence = row_r_ev

        ocr_conf = row.get("__ocr_confidence__")
        if isinstance(ocr_conf, (int, float)) and ocr_conf < 0.75:
            warnings.append(f"Low OCR confidence ({ocr_conf:.2f}); manual text verification required.")

        source_ref = SourceReference(
            source_filename=dataset.filename,
            file_sha256=dataset.file_sha256,
            file_format=dataset.file_format,
            dataset_id=dataset.dataset_id,
            record_index=idx,
            row_number=row.get("__source_row__"),
            page_number=row.get("__page_number__"),
            sheet_name=row.get("__sheet_name__") or dataset.selected_sheet,
            item_ref=row.get("__item_ref__") or f"record:{idx}",
            extraction_method=str(row.get("__extraction_method__") or "structured"),
            ocr_confidence=float(ocr_conf) if isinstance(ocr_conf, (int, float)) else None,
        )

        # Deterministic record ID generated by Python (never hallucinated by AI)
        id_seed = f"{dataset.dataset_id}:{idx}:{dataset.file_sha256[:8]}"
        record_id = f"q_{hashlib.sha256(id_seed.encode('utf-8')).hexdigest()[:12]}"

        raw_record = RawQuestionRecord(
            record_id=record_id,
            source=source_ref,
            original_question=q_text,
            original_options=options,
            original_answer=answer,
            original_explanation=explanation,
            original_exam=exam,
            original_class=class_level,
            original_subject=subject,
            original_chapter=chapter,
            original_topic=topic,
            original_difficulty=difficulty,
            original_type=qtype,
            raw_fields=raw_fields,
            extraction_warnings=warnings,
            content_hash=_compute_content_hash(q_text, options),
        )

        rights = RightsInfo(
            status=rights_status,
            evidence=rights_evidence,
            source_note=(
                "Rights derived from source metadata / user declaration."
                if rights_evidence or rights_status != RightsStatus.UNKNOWN
                else "No rights documentation supplied."
            ),
            cleared_by="source_metadata" if (
                rights_status in (RightsStatus.LICENSED, RightsStatus.ORIGINAL, RightsStatus.PUBLIC_DOMAIN)
                and rights_evidence
            ) else None,
            cleared_at=utc_now_iso() if (
                rights_status in (RightsStatus.LICENSED, RightsStatus.ORIGINAL, RightsStatus.PUBLIC_DOMAIN)
                and rights_evidence
            ) else None,
        )

        proc = ProcessingRecord(
            record_id=record_id,
            dataset_id=dataset.dataset_id,
            stage="extracted",
            raw=raw_record,
            rights=rights,
        )
        proc.add_audit(
            actor="extractor",
            action="question_extracted",
            details={
                "source_filename": dataset.filename,
                "record_index": idx,
                "row_number": source_ref.row_number,
                "page_number": source_ref.page_number,
                "warnings": warnings,
            },
        )
        records.append(proc)

    if persist_dir is not None:
        persist_dir.mkdir(parents=True, exist_ok=True)
        out_path = persist_dir / f"{dataset.dataset_id}_extracted.json"
        payload = [r.model_dump(mode="json") for r in records]
        out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
        logger.info("Persisted %d extracted records to %s", len(records), out_path.name)

    return records
