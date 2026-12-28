"""Deterministic, schema-strict JSON and JSONL exporters (export-only, no Firebase writes)."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from engines.verifier import build_candidate_firebase_dict
from schemas.question_schema import (
    DecisionCategory,
    FirebaseQuestion,
    FirebaseQuestionExport,
    ProcessingRecord,
    validate_export_against_json_schema,
)

logger = logging.getLogger("qbp.exporters.json")


class ExportValidationError(Exception):
    """Raised when an export fails strict target JSON Schema validation."""


@dataclass
class ExportBundle:
    """Serialized export payload plus skipped/validation diagnostics."""

    content: str
    exported_count: int
    skipped_count: int
    skipped_reasons: list[dict[str, str]] = field(default_factory=list)
    schema_valid: bool = True
    validation_errors: list[str] = field(default_factory=list)


def _record_to_validated_firebase_question(
    record: ProcessingRecord,
    *,
    force_verified_false_if_unapproved: bool = True,
) -> tuple[FirebaseQuestion | None, str | None]:
    if record.target_question is not None:
        q_dict = record.target_question.to_firebase_dict()
    else:
        q_dict = build_candidate_firebase_dict(record)

    if not q_dict:
        return None, "No candidate question data available."

    is_approved = (
        record.quality is not None
        and record.quality.category == DecisionCategory.APPROVED_FOR_STAGING
    )
    if force_verified_false_if_unapproved and not is_approved:
        q_dict["verified"] = False

    try:
        fq = FirebaseQuestion.model_validate(q_dict)
    except Exception as exc:
        return None, str(exc)

    return fq, None


def build_firebase_json_export(
    records: list[ProcessingRecord],
    *,
    strict_fail_on_invalid: bool = False,
) -> ExportBundle:
    """Build deterministic UTF-8 Firebase-compatible JSON `{"questions": [...]}`."""
    # Deterministic ordering by record_id
    ordered = sorted(records, key=lambda r: (r.dataset_id, r.raw.source.record_index, r.record_id))
    valid_questions: list[FirebaseQuestion] = []
    skipped: list[dict[str, str]] = []

    for rec in ordered:
        fq, err = _record_to_validated_firebase_question(rec)
        if fq is None:
            reason = err or "Unknown validation error."
            skipped.append({"record_id": rec.record_id, "reason": reason})
            if strict_fail_on_invalid:
                raise ExportValidationError(
                    f"Record {rec.record_id} failed target schema validation: {reason}"
                )
            continue
        valid_questions.append(fq)

    export_obj = FirebaseQuestionExport(questions=valid_questions)
    payload = export_obj.to_export_dict()
    schema_errors = validate_export_against_json_schema(payload)

    if schema_errors and strict_fail_on_invalid:
        raise ExportValidationError(
            "Export failed JSON Schema validation: " + "; ".join(schema_errors[:5])
        )

    content = json.dumps(payload, indent=2, ensure_ascii=False, sort_keys=False)
    return ExportBundle(
        content=content,
        exported_count=len(valid_questions),
        skipped_count=len(skipped),
        skipped_reasons=skipped,
        schema_valid=not schema_errors,
        validation_errors=schema_errors,
    )


def build_firebase_jsonl_export(
    records: list[ProcessingRecord],
    *,
    strict_fail_on_invalid: bool = False,
) -> ExportBundle:
    """Build deterministic UTF-8 JSONL where every line validates against the target schema."""
    ordered = sorted(records, key=lambda r: (r.dataset_id, r.raw.source.record_index, r.record_id))
    lines: list[str] = []
    skipped: list[dict[str, str]] = []
    errors: list[str] = []

    for rec in ordered:
        fq, err = _record_to_validated_firebase_question(rec)
        if fq is None:
            reason = err or "Unknown validation error."
            skipped.append({"record_id": rec.record_id, "reason": reason})
            if strict_fail_on_invalid:
                raise ExportValidationError(
                    f"Record {rec.record_id} failed target schema validation: {reason}"
                )
            continue
        q_dict = fq.to_firebase_dict()
        item_errs = validate_export_against_json_schema({"questions": [q_dict]})
        if item_errs:
            errors.extend(f"{rec.record_id}: {e}" for e in item_errs)
            if strict_fail_on_invalid:
                raise ExportValidationError(
                    f"Record {rec.record_id} failed JSON Schema validation: {'; '.join(item_errs)}"
                )
            skipped.append({"record_id": rec.record_id, "reason": "; ".join(item_errs)})
            continue
        lines.append(json.dumps(q_dict, ensure_ascii=False, sort_keys=True))

    return ExportBundle(
        content="\n".join(lines) + ("\n" if lines else ""),
        exported_count=len(lines),
        skipped_count=len(skipped),
        skipped_reasons=skipped,
        schema_valid=not errors,
        validation_errors=errors,
    )


def write_export_file(bundle: ExportBundle, output_path: Path) -> Path:
    """Write validated export content atomically using UTF-8 encoding."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(bundle.content, encoding="utf-8")
    logger.info(
        "Wrote export %s (exported=%d, skipped=%d, schema_valid=%s)",
        output_path.name,
        bundle.exported_count,
        bundle.skipped_count,
        bundle.schema_valid,
    )
    return output_path


def build_internal_records_export(
    records: list[ProcessingRecord],
    *,
    as_jsonl: bool = False,
) -> str:
    """Export full traceable QBP records (including raw source, verification, and audit log)."""
    ordered = sorted(records, key=lambda r: (r.dataset_id, r.raw.source.record_index, r.record_id))
    dicts = [r.model_dump(mode="json") for r in ordered]
    if as_jsonl:
        return "\n".join(json.dumps(d, ensure_ascii=False, sort_keys=True) for d in dicts) + (
            "\n" if dicts else ""
        )
    return json.dumps(dicts, indent=2, ensure_ascii=False)
