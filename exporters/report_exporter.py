"""Processing, quality, and provenance/audit report exporter."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from schemas.question_schema import DecisionCategory, ProcessingRecord, utc_now_iso


def build_processing_report(records: list[ProcessingRecord]) -> dict[str, Any]:
    """Generate a transparent processing + provenance + audit report."""
    ordered = sorted(records, key=lambda r: (r.dataset_id, r.raw.source.record_index, r.record_id))

    approved = sum(
        1 for r in ordered if r.quality and r.quality.category == DecisionCategory.APPROVED_FOR_STAGING
    )
    review = sum(
        1 for r in ordered if r.quality and r.quality.category == DecisionCategory.REVIEW_REQUIRED
    )
    rejected = sum(
        1 for r in ordered if r.quality and r.quality.category == DecisionCategory.REJECTED
    )
    math_verified = sum(1 for r in ordered if r.verification and r.verification.math_verified)
    rights_cleared = sum(1 for r in ordered if r.rights.is_cleared and r.rights.evidence.strip())
    ai_candidate_answers = sum(
        1 for r in ordered if r.purified and r.purified.answer_is_ai_candidate
    )

    datasets = sorted({r.dataset_id for r in ordered})
    sources = sorted({r.raw.source.source_filename for r in ordered})
    models_used = sorted(
        {
            r.purified.model_used
            for r in ordered
            if r.purified and r.purified.model_used
        }
    )

    items: list[dict[str, Any]] = []
    for rec in ordered:
        items.append(
            {
                "record_id": rec.record_id,
                "dataset_id": rec.dataset_id,
                "source": rec.raw.source.model_dump(mode="json"),
                "rights": rec.rights.model_dump(mode="json"),
                "decision": rec.quality.category.value if rec.quality else None,
                "quality_score": rec.quality.score if rec.quality else 0.0,
                "critical_failures": rec.quality.critical_failures if rec.quality else [],
                "warnings": rec.quality.warnings if rec.quality else [],
                "verified_flag": rec.target_question.verified if rec.target_question else False,
                "verification_state": (
                    rec.verification.overall_state.value if rec.verification else None
                ),
                "math_verified": rec.verification.math_verified if rec.verification else False,
                "duplicate_status": rec.verification.duplicate_status if rec.verification else None,
                "model_used": rec.purified.model_used if rec.purified else None,
                "prompt_version": rec.purified.prompt_version if rec.purified else None,
                "answer_is_ai_candidate": (
                    rec.purified.answer_is_ai_candidate if rec.purified else False
                ),
                "explanation_is_ai_candidate": (
                    rec.purified.explanation_is_ai_candidate if rec.purified else False
                ),
                "difficulty_calibrated": (
                    rec.purified.difficulty_calibrated if rec.purified else False
                ),
                "stats": rec.stats.model_dump(mode="json"),
                "review": rec.review.model_dump(mode="json") if rec.review else None,
                "audit_events": len(rec.audit_log),
            }
        )

    return {
        "generated_at": utc_now_iso(),
        "schema_note": (
            "The strict Firebase question document schema does not store provenance, "
            "rights evidence, model names, or audit history. Keep this companion report "
            "with every staging export."
        ),
        "summary": {
            "total_records": len(ordered),
            "datasets": datasets,
            "source_files": sources,
            "approved_for_staging": approved,
            "review_required": review,
            "rejected": rejected,
            "math_verified": math_verified,
            "rights_cleared": rights_cleared,
            "ai_candidate_answers": ai_candidate_answers,
            "models_used": models_used,
        },
        "records": items,
    }


def write_processing_report(report: dict[str, Any], output_path: Path) -> Path:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    return output_path
