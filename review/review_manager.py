"""Human review workflow, manual editing, rights clearance, and immutable audit logging."""

from __future__ import annotations

import json
import logging
from typing import Any

from config import AppConfig
from engines.pipeline import save_categorized_record
from engines.verifier import build_candidate_firebase_dict, verify_record
from schemas.question_schema import (
    CLEARED_RIGHTS_STATUSES,
    DecisionCategory,
    FirebaseQuestion,
    ProcessingRecord,
    PurifiedDraft,
    QualityDecision,
    ReviewRecord,
    RightsStatus,
    utc_now_iso,
    validate_single_question_dict,
)

logger = logging.getLogger("qbp.review")


class ReviewActionError(Exception):
    """Raised when a review action violates schema or rights invariants."""


def _append_central_audit(config: AppConfig, payload: dict[str, Any]) -> None:
    config.paths.audit_dir.mkdir(parents=True, exist_ok=True)
    log_path = config.paths.audit_dir / "review_audit.jsonl"
    with log_path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(payload, ensure_ascii=False) + "\n")


def apply_review_action(
    record: ProcessingRecord,
    config: AppConfig,
    *,
    decision: DecisionCategory,
    reviewer: str = "local_reviewer",
    notes: str = "",
    updates: dict[str, Any] | None = None,
    rights_status: RightsStatus | None = None,
    rights_evidence: str | None = None,
    persist: bool = True,
) -> ProcessingRecord:
    """Apply a human reviewer decision and optional edits without mutating `record.raw`."""
    previous_category = record.quality.category if record.quality else None
    draft = record.purified or PurifiedDraft(
        question=record.raw.original_question,
        options=list(record.raw.original_options),
        correct_answer=record.raw.original_answer,
        explanation=record.raw.original_explanation,
        purification_method="human",
    )

    edited_fields: list[str] = []
    if updates:
        field_map = {
            "exam": "exam",
            "class": "class_level",
            "class_level": "class_level",
            "subject": "subject",
            "chapter": "chapter",
            "topic": "topic",
            "difficulty": "difficulty",
            "type": "type",
            "question": "question",
            "options": "options",
            "correctAnswer": "correct_answer",
            "correct_answer": "correct_answer",
            "explanation": "explanation",
        }
        for key, new_val in updates.items():
            attr = field_map.get(key)
            if not attr:
                continue
            old_val = getattr(draft, attr)
            if attr == "options" and isinstance(new_val, list):
                cleaned_val = [str(o).strip() for o in new_val if str(o).strip()]
            else:
                cleaned_val = str(new_val).strip() if new_val is not None else ""
            if cleaned_val != old_val:
                setattr(draft, attr, cleaned_val)
                edited_fields.append(key)
                if attr == "correct_answer":
                    draft.answer_is_ai_candidate = False
                if attr == "explanation":
                    draft.explanation_is_ai_candidate = False
        if edited_fields:
            draft.purification_method = "human"
            draft.unresolved_fields = [
                f for f in draft.unresolved_fields if f not in edited_fields
            ]

    record.purified = draft

    # Update rights ONLY via explicit human action
    if rights_status is not None or rights_evidence is not None:
        new_status = rights_status if rights_status is not None else record.rights.status
        new_evidence = rights_evidence.strip() if rights_evidence is not None else record.rights.evidence
        if new_status != record.rights.status or new_evidence != record.rights.evidence:
            record.rights.status = new_status
            record.rights.evidence = new_evidence
            edited_fields.append("rights")
            if new_status in CLEARED_RIGHTS_STATUSES and new_evidence:
                record.rights.cleared_by = reviewer
                record.rights.cleared_at = utc_now_iso()
                record.rights.source_note = "Authorized human rights clearance."
            else:
                record.rights.cleared_by = None
                record.rights.cleared_at = None

    # Enforce rights & strict schema invariants before APPROVED_FOR_STAGING
    if decision == DecisionCategory.APPROVED_FOR_STAGING:
        if record.rights.status == RightsStatus.PROHIBITED:
            raise ReviewActionError("Cannot approve a record with PROHIBITED rights status.")
        if record.rights.status not in CLEARED_RIGHTS_STATUSES or not record.rights.evidence.strip():
            raise ReviewActionError(
                "Rights must be set to LICENSED, ORIGINAL, or PUBLIC_DOMAIN with documented evidence "
                "before approving for staging."
            )

        candidate = build_candidate_firebase_dict(record)
        candidate["verified"] = True
        schema_errors = validate_single_question_dict(candidate)
        if schema_errors:
            raise ReviewActionError(
                f"Cannot approve for staging; schema validation failed: {'; '.join(schema_errors)}"
            )
        target_q = FirebaseQuestion.model_validate(candidate)
        record.candidate_document = candidate
        record.target_question = target_q
        # Re-run verification Checks reflecting human-updated content
        verify_record(record, config.schema)
    else:
        candidate = build_candidate_firebase_dict(record)
        candidate["verified"] = False
        record.candidate_document = candidate
        try:
            record.target_question = FirebaseQuestion.model_validate(candidate)
        except Exception:
            record.target_question = None
        verify_record(record, config.schema)

    # Update quality decision to reflect authorized human decision
    prior_score = record.quality.score if record.quality else 0.0
    prior_breakdown = record.quality.score_breakdown if record.quality else {}
    record.quality = QualityDecision(
        category=decision,
        score=prior_score,
        score_breakdown=prior_breakdown,
        critical_failures=[] if decision == DecisionCategory.APPROVED_FOR_STAGING else (
            record.quality.critical_failures if record.quality else []
        ),
        warnings=record.quality.warnings if record.quality else [],
        reasons=[
            f"Human review decision by '{reviewer}': {decision.value}."
            + (f" Notes: {notes.strip()}" if notes.strip() else "")
        ],
        calibrated=False,
    )

    record.review = ReviewRecord(
        decision=decision,
        notes=notes.strip(),
        reviewer=reviewer,
        edited_fields=edited_fields,
        previous_category=previous_category,
    )
    record.stage = decision.value.lower()

    audit_details = {
        "decision": decision.value,
        "previous_category": previous_category.value if previous_category else None,
        "edited_fields": edited_fields,
        "notes": notes.strip(),
        "rights_status": record.rights.status.value,
    }
    record.add_audit(actor=f"reviewer:{reviewer}", action="human_review", details=audit_details)

    _append_central_audit(
        config,
        {
            "timestamp": utc_now_iso(),
            "record_id": record.record_id,
            "dataset_id": record.dataset_id,
            "source_filename": record.raw.source.source_filename,
            "reviewer": reviewer,
            **audit_details,
        },
    )

    if persist:
        save_categorized_record(record, config)
    logger.info(
        "Review recorded for %s: %s -> %s (edited=%s)",
        record.record_id,
        previous_category.value if previous_category else "none",
        decision.value,
        edited_fields,
    )
    return record
