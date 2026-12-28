"""Dataset structure analysis and column role detection engine."""

from __future__ import annotations

import hashlib
import re
from collections import Counter
from dataclasses import asdict, dataclass, field
from typing import Any

from engines.file_reader import LoadedDataset

FIELD_SYNONYMS: dict[str, list[str]] = {
    "question": [
        "question",
        "question_text",
        "q_text",
        "stem",
        "prompt",
        "problem",
        "query",
        "q",
    ],
    "options": [
        "options",
        "choices",
        "alternatives",
        "mcq_options",
        "option_list",
    ],
    "answer": [
        "correctanswer",
        "correct_answer",
        "answer",
        "ans",
        "correct",
        "correct_option",
        "key",
        "answer_key",
        "solution_key",
    ],
    "explanation": [
        "explanation",
        "solution",
        "rationale",
        "hint",
        "exp",
        "sol",
        "steps",
        "detailed_solution",
    ],
    "exam": ["exam", "exam_name", "test", "category", "source_exam"],
    "class_level": ["class", "class_level", "grade", "standard", "level"],
    "subject": ["subject", "discipline", "course"],
    "chapter": ["chapter", "unit", "module", "lesson"],
    "topic": ["topic", "subtopic", "concept", "tag", "tags"],
    "difficulty": ["difficulty", "difficulty_level", "hardness", "diff"],
    "type": ["type", "question_type", "qtype", "format"],
    "rights_status": ["rights_status", "rights", "license", "licence", "copyright_status"],
    "rights_evidence": ["rights_evidence", "license_url", "source_license", "permission_ref"],
}

OPTION_COLUMN_PATTERNS = [
    re.compile(r"^(?:opt(?:ion)?[\s_\-]*([a-f1-6]))$", re.IGNORECASE),
    re.compile(r"^([a-f])$", re.IGNORECASE),
    re.compile(r"^choice[\s_\-]*([a-f1-6])$", re.IGNORECASE),
]


@dataclass
class ColumnMapping:
    """Maps canonical QBP roles to source dataset column names."""

    question: str | None = None
    options: str | None = None
    option_columns: list[str] = field(default_factory=list)
    answer: str | None = None
    explanation: str | None = None
    exam: str | None = None
    class_level: str | None = None
    subject: str | None = None
    chapter: str | None = None
    topic: str | None = None
    difficulty: str | None = None
    type: str | None = None
    rights_status: str | None = None
    rights_evidence: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class DatasetAnalysisReport:
    """Comprehensive pre-purification inspection report."""

    dataset_id: str
    filename: str
    file_format: str
    record_count: int
    columns: list[str]
    detected_mapping: ColumnMapping
    mapping_confidence: dict[str, float]
    missing_values: dict[str, int]
    missing_pct: dict[str, float]
    duplicate_exact_count: int
    inconsistent_formatting_flags: list[str]
    possible_subjects: list[str]
    possible_chapters: list[str]
    possible_exams: list[str]
    possible_difficulties: list[str]
    malformed_record_count: int
    malformed_records: list[dict[str, Any]]
    warnings: list[str]
    uncertain_mappings: list[str]

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["detected_mapping"] = self.detected_mapping.to_dict()
        return data


def _norm_col(name: str) -> str:
    return re.sub(r"[\s\-]+", "_", name.strip().lower()).strip("_")


def detect_column_mapping(columns: list[str]) -> tuple[ColumnMapping, dict[str, float], list[str]]:
    """Heuristically detect column roles and report confidence scores."""
    visible_cols = [c for c in columns if not c.startswith("__")]
    normalized_map = {c: _norm_col(c) for c in visible_cols}
    mapping = ColumnMapping()
    confidence: dict[str, float] = {}
    uncertain: list[str] = []

    # 1. Detect individual option columns (option_a, option_b, A, B, etc.)
    matched_opt_cols: list[tuple[str, str]] = []
    for col in visible_cols:
        norm = normalized_map[col]
        for pattern in OPTION_COLUMN_PATTERNS:
            m = pattern.match(norm)
            if m:
                matched_opt_cols.append((m.group(1).upper(), col))
                break

    if len(matched_opt_cols) >= 2:
        matched_opt_cols.sort(key=lambda pair: pair[0])
        mapping.option_columns = [pair[1] for pair in matched_opt_cols]
        confidence["option_columns"] = 0.95

    used_cols = set(mapping.option_columns)

    # 2. Match canonical roles
    for role, synonyms in FIELD_SYNONYMS.items():
        if role == "options" and mapping.option_columns:
            continue
        best_col: str | None = None
        best_score = 0.0
        for col in visible_cols:
            if col in used_cols:
                continue
            norm = normalized_map[col]
            if norm == role or norm in synonyms:
                score = 1.0 if norm == synonyms[0] else 0.92
            elif any(syn in norm for syn in synonyms if len(syn) >= 4):
                score = 0.65
            else:
                score = 0.0
            if score > best_score:
                best_score = score
                best_col = col
        if best_col and best_score >= 0.65:
            setattr(mapping, role, best_col)
            confidence[role] = best_score
            used_cols.add(best_col)
            if best_score < 0.85:
                uncertain.append(
                    f"Column '{best_col}' tentatively mapped to '{role}' (confidence {best_score:.0%})."
                )

    if not mapping.question:
        uncertain.append("No question column was automatically detected; manual mapping required.")
    if not mapping.answer:
        uncertain.append("No answer column was detected; answers will remain unresolved until supplied/verified.")

    return mapping, confidence, uncertain


def _is_missing(value: Any) -> bool:
    if value is None:
        return True
    if isinstance(value, str) and not value.strip():
        return True
    if isinstance(value, (list, dict)) and len(value) == 0:
        return True
    return False


def _distinct_sample(records: list[dict[str, Any]], col: str | None, limit: int = 12) -> list[str]:
    if not col:
        return []
    counter: Counter[str] = Counter()
    for rec in records:
        val = rec.get(col)
        if not _is_missing(val):
            counter[str(val).strip()] += 1
    return [item for item, _ in counter.most_common(limit)]


def analyze_dataset(dataset: LoadedDataset) -> DatasetAnalysisReport:
    """Analyze dataset schema, missing values, duplicates, and formatting consistency."""
    visible_cols = [c for c in dataset.columns if not c.startswith("__")]
    mapping, confidence, uncertain = detect_column_mapping(visible_cols)

    record_count = len(dataset.records)
    missing_values: dict[str, int] = {}
    missing_pct: dict[str, float] = {}

    for col in visible_cols:
        miss = sum(1 for rec in dataset.records if _is_missing(rec.get(col)))
        missing_values[col] = miss
        missing_pct[col] = round((miss / record_count * 100.0) if record_count else 0.0, 2)

    # Exact duplicates on question text (case- and whitespace-insensitive)
    seen_hashes: set[str] = set()
    dup_count = 0
    inconsistency_flags: list[str] = []
    answer_formats: Counter[str] = Counter()
    html_tag_count = 0
    unescaped_newlines = 0

    q_col = mapping.question
    a_col = mapping.answer
    for rec in dataset.records:
        if q_col:
            q_raw = rec.get(q_col)
            if not _is_missing(q_raw):
                q_str = str(q_raw)
                norm = re.sub(r"\s+", " ", q_str.strip().lower())
                digest = hashlib.sha256(norm.encode("utf-8")).hexdigest()
                if digest in seen_hashes:
                    dup_count += 1
                else:
                    seen_hashes.add(digest)
                if re.search(r"<[a-zA-Z][^>]*>", q_str):
                    html_tag_count += 1
                if "\r\n" in q_str or "\t" in q_str:
                    unescaped_newlines += 1
        if a_col:
            ans_raw = rec.get(a_col)
            if not _is_missing(ans_raw):
                ans_s = str(ans_raw).strip()
                if re.fullmatch(r"[A-Za-z]", ans_s):
                    answer_formats["single_letter"] += 1
                elif re.fullmatch(r"\(?[A-Za-z]\)?", ans_s):
                    answer_formats["bracketed_letter"] += 1
                elif re.fullmatch(r"[1-6]", ans_s):
                    answer_formats["numeric_index"] += 1
                elif re.fullmatch(r"-?\d+(?:\.\d+)?", ans_s):
                    answer_formats["numeric_value"] += 1
                else:
                    answer_formats["text_or_other"] += 1

    if len(answer_formats) > 1:
        fmt_summary = ", ".join(f"{k}: {v}" for k, v in answer_formats.most_common())
        inconsistency_flags.append(f"Mixed answer formats detected ({fmt_summary}).")
    if html_tag_count > 0:
        inconsistency_flags.append(
            f"HTML tags detected in {html_tag_count} question record(s)."
        )
    if unescaped_newlines > 0:
        inconsistency_flags.append(
            f"Windows CRLF or tab characters found in {unescaped_newlines} question record(s)."
        )

    warnings = list(dataset.warnings)
    if record_count == 0:
        warnings.append("Dataset contains zero extractable records.")
    if dup_count > 0:
        warnings.append(f"Detected {dup_count} exact duplicate question record(s).")

    return DatasetAnalysisReport(
        dataset_id=dataset.dataset_id,
        filename=dataset.filename,
        file_format=dataset.file_format,
        record_count=record_count,
        columns=visible_cols,
        detected_mapping=mapping,
        mapping_confidence=confidence,
        missing_values=missing_values,
        missing_pct=missing_pct,
        duplicate_exact_count=dup_count,
        inconsistent_formatting_flags=inconsistency_flags,
        possible_subjects=_distinct_sample(dataset.records, mapping.subject),
        possible_chapters=_distinct_sample(dataset.records, mapping.chapter),
        possible_exams=_distinct_sample(dataset.records, mapping.exam),
        possible_difficulties=_distinct_sample(dataset.records, mapping.difficulty),
        malformed_record_count=len(dataset.malformed_lines),
        malformed_records=dataset.malformed_lines[:50],
        warnings=warnings,
        uncertain_mappings=uncertain,
    )
