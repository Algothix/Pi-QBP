"""Pydantic schemas and JSON Schema validators for QBP."""

from __future__ import annotations

import json
import string
from datetime import datetime, timezone
from enum import Enum
from pathlib import Path
from typing import Any, Literal

from jsonschema import Draft202012Validator
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

SCHEMA_JSON_PATH = Path(__file__).resolve().parent / "question_schema.json"
OPTION_LABELS = string.ascii_uppercase  # A..Z


def utc_now_iso() -> str:
    """Return current UTC timestamp in ISO-8601 format."""
    return datetime.now(timezone.utc).isoformat()


def option_index_to_label(index: int) -> str:
    if not (0 <= index < len(OPTION_LABELS)):
        raise ValueError(f"Option index out of range (0..25): {index}")
    return OPTION_LABELS[index]


def option_label_to_index(label: str) -> int:
    cleaned = label.strip().upper()
    if len(cleaned) != 1 or cleaned not in OPTION_LABELS:
        raise ValueError(f"Invalid option label: {label!r}")
    return OPTION_LABELS.index(cleaned)


class RightsStatus(str, Enum):
    """Rights & provenance status. Must never be cleared by an AI model."""

    UNKNOWN = "UNKNOWN"
    LICENSED = "LICENSED"
    ORIGINAL = "ORIGINAL"
    PUBLIC_DOMAIN = "PUBLIC_DOMAIN"
    PERMISSION_PENDING = "PERMISSION_PENDING"
    PROHIBITED = "PROHIBITED"


CLEARED_RIGHTS_STATUSES = frozenset(
    {RightsStatus.LICENSED, RightsStatus.ORIGINAL, RightsStatus.PUBLIC_DOMAIN}
)


class DecisionCategory(str, Enum):
    APPROVED_FOR_STAGING = "APPROVED_FOR_STAGING"
    REVIEW_REQUIRED = "REVIEW_REQUIRED"
    REJECTED = "REJECTED"


class CheckStatus(str, Enum):
    PASS = "PASS"
    WARN = "WARN"
    FAIL = "FAIL"
    SKIPPED = "SKIPPED"


class VerificationState(str, Enum):
    VERIFIED = "VERIFIED"
    UNCERTAIN = "UNCERTAIN"
    FAILED = "FAILED"


class FirebaseQuestion(BaseModel):
    """Exact target Firebase question-document schema. No extra fields permitted."""

    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
        str_strip_whitespace=True,
    )

    exam: str = Field(min_length=1)
    class_level: str = Field(alias="class", min_length=1)
    subject: str = Field(min_length=1)
    topic: str = Field(min_length=1)
    difficulty: str = Field(min_length=1)
    type: str = Field(min_length=1)
    question: str = Field(min_length=1)
    options: list[str]
    correctAnswer: str = Field(min_length=1)
    explanation: str = Field(min_length=1)
    verified: bool = False

    @field_validator("options")
    @classmethod
    def _strip_options(cls, value: list[str]) -> list[str]:
        cleaned = [opt.strip() for opt in value]
        if any(not opt for opt in cleaned):
            raise ValueError("Options must not contain empty strings.")
        return cleaned

    @model_validator(mode="after")
    def _validate_mcq_structure(self) -> "FirebaseQuestion":
        if self.type == "MCQ_SINGLE":
            if len(self.options) < 2:
                raise ValueError("MCQ_SINGLE questions must have at least 2 options.")
            if len(self.options) > len(OPTION_LABELS):
                raise ValueError("MCQ_SINGLE questions cannot exceed 26 options.")
            valid_labels = list(OPTION_LABELS[: len(self.options)])
            if self.correctAnswer not in valid_labels:
                raise ValueError(
                    f"correctAnswer {self.correctAnswer!r} is not a valid option label "
                    f"for {len(self.options)} options ({valid_labels[0]}..{valid_labels[-1]})."
                )
        return self

    def to_firebase_dict(self) -> dict[str, Any]:
        """Serialize with the exact target field names (e.g. `class`)."""
        return self.model_dump(by_alias=True, mode="json")


class FirebaseQuestionExport(BaseModel):
    """Top-level export wrapper matching `{"questions": [...]}`."""

    model_config = ConfigDict(extra="forbid")

    questions: list[FirebaseQuestion]

    def to_export_dict(self) -> dict[str, Any]:
        return {"questions": [q.to_firebase_dict() for q in self.questions]}


class SourceReference(BaseModel):
    """Immutable provenance link back to the uploaded source record."""

    model_config = ConfigDict(extra="forbid")

    source_filename: str
    file_sha256: str
    file_format: str
    dataset_id: str
    record_index: int
    row_number: int | None = None
    page_number: int | None = None
    sheet_name: str | None = None
    item_ref: str | None = None
    extraction_method: str = "structured"
    ocr_confidence: float | None = None
    ingested_at: str = Field(default_factory=utc_now_iso)


class RightsInfo(BaseModel):
    """Explicit rights/provenance metadata. AI may never mark rights cleared."""

    model_config = ConfigDict(extra="forbid")

    status: RightsStatus = RightsStatus.UNKNOWN
    evidence: str = ""
    source_note: str = ""
    cleared_by: str | None = None
    cleared_at: str | None = None

    @property
    def is_cleared(self) -> bool:
        return self.status in CLEARED_RIGHTS_STATUSES


class RawQuestionRecord(BaseModel):
    """Extracted question preserving all original source text untouched."""

    model_config = ConfigDict(extra="forbid")

    record_id: str
    source: SourceReference
    original_question: str = ""
    original_options: list[str] = Field(default_factory=list)
    original_answer: str = ""
    original_explanation: str = ""
    original_exam: str = ""
    original_class: str = ""
    original_subject: str = ""
    original_chapter: str = ""
    original_topic: str = ""
    original_difficulty: str = ""
    original_type: str = ""
    raw_fields: dict[str, Any] = Field(default_factory=dict)
    extraction_warnings: list[str] = Field(default_factory=list)
    content_hash: str = ""


class TokenUsage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0


class PurifiedDraft(BaseModel):
    """Structured content returned by the normalizer / Qwen purifier."""

    model_config = ConfigDict(extra="forbid")

    exam: str = ""
    class_level: str = ""
    subject: str = ""
    chapter: str = ""
    topic: str = ""
    concepts: list[str] = Field(default_factory=list)
    difficulty: str = ""
    difficulty_calibrated: bool = False  # Never fabricated without student data
    type: str = ""
    question: str = ""
    options: list[str] = Field(default_factory=list)
    correct_answer: str = ""
    explanation: str = ""
    explanation_steps: list[str] = Field(default_factory=list)
    answer_is_ai_candidate: bool = False
    explanation_is_ai_candidate: bool = False
    unresolved_fields: list[str] = Field(default_factory=list)
    ambiguity_flags: list[str] = Field(default_factory=list)
    suspected_errors: list[str] = Field(default_factory=list)
    purification_method: Literal["deterministic", "qwen", "human"] = "deterministic"
    model_used: str | None = None
    prompt_version: str | None = None
    token_usage: TokenUsage = Field(default_factory=TokenUsage)
    latency_ms: float | None = None
    raw_ai_response_excerpt: str | None = None
    errors: list[str] = Field(default_factory=list)


class VerificationCheck(BaseModel):
    model_config = ConfigDict(extra="forbid")

    category: str  # structural | academic | math | mcq | duplicate | rights
    name: str
    status: CheckStatus
    message: str
    details: dict[str, Any] = Field(default_factory=dict)


class VerificationSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")

    overall_state: VerificationState = VerificationState.UNCERTAIN
    checks: list[VerificationCheck] = Field(default_factory=list)
    math_verified: bool = False
    independent_verifier_used: bool = False
    verifier_model: str | None = None
    verifier_prompt_version: str | None = None
    verifier_answer: str | None = None
    verifier_agreement: bool | None = None
    verifier_notes: str = ""
    duplicate_status: Literal["UNIQUE", "EXACT_DUPLICATE", "NEAR_DUPLICATE", "VARIANT"] = (
        "UNIQUE"
    )
    matched_record_ids: list[str] = Field(default_factory=list)
    max_similarity: float = 0.0
    rights_passed: bool = False
    verified_at: str = Field(default_factory=utc_now_iso)


class QualityDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")

    category: DecisionCategory = DecisionCategory.REVIEW_REQUIRED
    score: float = 0.0
    score_breakdown: dict[str, float] = Field(default_factory=dict)
    critical_failures: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    reasons: list[str] = Field(default_factory=list)
    calibrated: bool = False
    decided_at: str = Field(default_factory=utc_now_iso)


class AuditEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    timestamp: str = Field(default_factory=utc_now_iso)
    actor: str
    action: str
    details: dict[str, Any] = Field(default_factory=dict)


class ReviewRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    decision: DecisionCategory
    notes: str = ""
    reviewer: str = "local_reviewer"
    edited_fields: list[str] = Field(default_factory=list)
    previous_category: DecisionCategory | None = None
    reviewed_at: str = Field(default_factory=utc_now_iso)


class InitialStats(BaseModel):
    """Database-activity statistics always initialized at zero."""

    model_config = ConfigDict(extra="forbid")

    attempts: int = 0
    correct_attempts: int = 0
    skips: int = 0
    reports: int = 0
    avg_time_seconds: float = 0.0


class ProcessingRecord(BaseModel):
    """Full traceable internal QBP record across every pipeline stage."""

    model_config = ConfigDict(extra="forbid")

    record_id: str
    dataset_id: str
    stage: str = "extracted"
    created_at: str = Field(default_factory=utc_now_iso)
    updated_at: str = Field(default_factory=utc_now_iso)
    raw: RawQuestionRecord
    purified: PurifiedDraft | None = None
    target_question: FirebaseQuestion | None = None
    candidate_document: dict[str, Any] | None = None
    rights: RightsInfo = Field(default_factory=RightsInfo)
    verification: VerificationSummary | None = None
    quality: QualityDecision | None = None
    stats: InitialStats = Field(default_factory=InitialStats)
    review: ReviewRecord | None = None
    audit_log: list[AuditEvent] = Field(default_factory=list)

    def add_audit(self, actor: str, action: str, details: dict[str, Any] | None = None) -> None:
        self.updated_at = utc_now_iso()
        self.audit_log.append(
            AuditEvent(actor=actor, action=action, details=details or {})
        )


def load_question_json_schema() -> dict[str, Any]:
    """Load the strict JSON Schema document from disk."""
    with SCHEMA_JSON_PATH.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def validate_export_against_json_schema(payload: dict[str, Any]) -> list[str]:
    """Validate an export dict against `question_schema.json`. Returns error messages."""
    schema = load_question_json_schema()
    validator = Draft202012Validator(schema)
    errors = sorted(validator.iter_errors(payload), key=lambda e: list(e.path))
    formatted: list[str] = []
    for err in errors:
        path = ".".join(str(p) for p in err.path) or "$"
        formatted.append(f"{path}: {err.message}")
    return formatted


def validate_single_question_dict(question_dict: dict[str, Any]) -> list[str]:
    """Validate a single Firebase question dictionary against schema + Pydantic."""
    errors = validate_export_against_json_schema({"questions": [question_dict]})
    if errors:
        return errors
    try:
        FirebaseQuestion.model_validate(question_dict)
    except Exception as exc:
        errors.append(str(exc))
    return errors
