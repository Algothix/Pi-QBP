"""Deterministic question normalization without altering academic meaning."""

from __future__ import annotations

import html
import re
import unicodedata

from config import SchemaConfig
from schemas.question_schema import (
    ProcessingRecord,
    PurifiedDraft,
    option_index_to_label,
)

_HTML_TAG_RE = re.compile(r"<[^>]+>")
_LEADING_OPT_PREFIX_RE = re.compile(r"^\s*(?:\([A-Za-z]\)|[A-Za-z][.):])\s+")
_MULTISPACE_RE = re.compile(r"[ \t\r\f\v]+")
_MULTINEWLINE_RE = re.compile(r"\n{3,}")


def normalize_text(text: str) -> str:
    """Clean whitespace, Unicode NFKC anomalies, and HTML entities without changing math meaning."""
    if not text:
        return ""
    cleaned = html.unescape(text)
    cleaned = cleaned.replace("\r\n", "\n").replace("\r", "\n")
    # Remove simple HTML tags while preserving inner text
    if "<" in cleaned and ">" in cleaned:
        cleaned = _HTML_TAG_RE.sub(" ", cleaned)
    # Replace non-breaking spaces / zero-width chars
    cleaned = cleaned.replace("\u00a0", " ").replace("\u200b", "").replace("\ufeff", "")
    # Normalize Unicode only for safe presentation forms
    cleaned = unicodedata.normalize("NFC", cleaned)
    # Collapse horizontal whitespace line-by-line
    lines = [_MULTISPACE_RE.sub(" ", ln).strip() for ln in cleaned.split("\n")]
    cleaned = "\n".join(lines).strip()
    cleaned = _MULTINEWLINE_RE.sub("\n\n", cleaned)
    return cleaned


def normalize_options(options: list[str]) -> list[str]:
    """Strip redundant A)/B. prefixes from options while keeping content intact."""
    result: list[str] = []
    for opt in options:
        text = normalize_text(opt)
        text = _LEADING_OPT_PREFIX_RE.sub("", text).strip()
        if text:
            result.append(text)
    return result


def normalize_answer_for_mcq(raw_answer: str, options: list[str]) -> tuple[str, bool]:
    """Map raw answer text to an option letter (`A`..`Z`) when unambiguous.

    Returns `(normalized_answer, resolved_cleanly)`.
    """
    ans = normalize_text(raw_answer)
    if not ans:
        return "", False

    # Direct single letter: A, (A), A., Option A, Answer: A
    m = re.fullmatch(r"(?:option\s*)?\(?([A-Za-z])\)?[.)]?", ans, flags=re.IGNORECASE)
    if m:
        letter = m.group(1).upper()
        if not options or (ord(letter) - ord("A")) < len(options):
            return letter, True
        return letter, False

    # 1-based numeric index like "1" -> "A" ONLY if unambiguously matches option count
    if re.fullmatch(r"[1-9]", ans) and len(options) >= int(ans):
        idx = int(ans) - 1
        # Caution: only convert if options are not themselves plain numbers matching ans
        if not any(opt.strip() == ans for opt in options):
            return option_index_to_label(idx), True

    # Exact option text match
    ans_low = re.sub(r"\s+", " ", ans.lower())
    matches = [
        idx
        for idx, opt in enumerate(options)
        if re.sub(r"\s+", " ", normalize_text(opt).lower()) == ans_low
    ]
    if len(matches) == 1:
        return option_index_to_label(matches[0]), True

    return ans, False


def normalize_difficulty(raw_diff: str, schema: SchemaConfig) -> str:
    if not raw_diff:
        return ""
    cleaned = raw_diff.strip().lower()
    synonyms = {
        "easy": "Easy",
        "basic": "Easy",
        "low": "Easy",
        "moderate": "Moderate",
        "medium": "Moderate",
        "intermediate": "Moderate",
        "hard": "Hard",
        "difficult": "Hard",
        "tough": "Hard",
        "high": "Hard",
    }
    if cleaned in synonyms:
        return synonyms[cleaned]
    for allowed in schema.allowed_difficulties:
        if allowed.lower() == cleaned:
            return allowed
    return raw_diff.strip()


def normalize_type(raw_type: str, options: list[str], schema: SchemaConfig) -> str:
    cleaned = raw_type.strip().upper().replace(" ", "_").replace("-", "_")
    aliases = {
        "MCQ": "MCQ_SINGLE",
        "SINGLE": "MCQ_SINGLE",
        "SINGLE_CHOICE": "MCQ_SINGLE",
        "MCQ_SINGLE": "MCQ_SINGLE",
        "SINGLE_CORRECT": "MCQ_SINGLE",
        "MULTI": "MCQ_MULTI",
        "MCQ_MULTI": "MCQ_MULTI",
        "MULTIPLE_CHOICE": "MCQ_MULTI",
        "MULTIPLE_CORRECT": "MCQ_MULTI",
        "NUMERICAL": "NUMERICAL",
        "NUMERIC": "NUMERICAL",
        "INTEGER": "NUMERICAL",
        "TRUE_FALSE": "TRUE_FALSE",
        "BOOLEAN": "TRUE_FALSE",
        "SUBJECTIVE": "SUBJECTIVE",
        "SHORT_ANSWER": "SUBJECTIVE",
        "ASSERTION_REASON": "ASSERTION_REASON",
    }
    if cleaned in aliases:
        return aliases[cleaned]
    for known in schema.all_known_question_types:
        if known.upper() == cleaned:
            return known
    if not cleaned and len(options) >= 2:
        return "MCQ_SINGLE"
    return cleaned


def normalize_exam(raw_exam: str) -> str:
    return normalize_text(raw_exam).lower() if raw_exam else ""


def normalize_class(raw_class: str) -> str:
    if not raw_class:
        return ""
    cleaned = normalize_text(raw_class)
    m = re.search(r"\b(\d{1,2})\b", cleaned)
    if m and len(cleaned) <= 12:
        return m.group(1)
    return cleaned


def normalize_record(
    record: ProcessingRecord,
    schema: SchemaConfig,
    *,
    defaults: dict[str, str] | None = None,
) -> PurifiedDraft:
    """Create a deterministic `PurifiedDraft` from `record.raw` without inventing facts."""
    raw = record.raw
    fallback = defaults or {}

    question = normalize_text(raw.original_question)
    options = normalize_options(raw.original_options)
    qtype = normalize_type(raw.original_type, options, schema)

    # Do NOT invent options for non-MCQ_SINGLE types
    if qtype == "MCQ_SINGLE":
        answer, ans_ok = normalize_answer_for_mcq(raw.original_answer, options)
    else:
        answer = normalize_text(raw.original_answer)
        ans_ok = bool(answer)

    explanation = normalize_text(raw.original_explanation)
    exam = normalize_exam(raw.original_exam or fallback.get("exam", ""))
    class_level = normalize_class(raw.original_class or fallback.get("class", ""))
    subject = normalize_text(raw.original_subject or fallback.get("subject", ""))
    chapter = normalize_text(raw.original_chapter)
    topic = normalize_text(raw.original_topic or fallback.get("topic", ""))
    difficulty = normalize_difficulty(
        raw.original_difficulty or fallback.get("difficulty", ""), schema
    )

    unresolved: list[str] = []
    if not question:
        unresolved.append("question")
    if not exam:
        unresolved.append("exam")
    if not class_level:
        unresolved.append("class")
    if not subject:
        unresolved.append("subject")
    if not topic:
        unresolved.append("topic")
    if not difficulty:
        unresolved.append("difficulty")
    if not qtype:
        unresolved.append("type")
    if qtype == "MCQ_SINGLE" and len(options) < 2:
        unresolved.append("options")
    if not answer or not ans_ok:
        unresolved.append("correctAnswer")
    if not explanation:
        unresolved.append("explanation")

    explanation_steps = [
        line.strip() for line in explanation.splitlines() if line.strip()
    ] if explanation else []

    draft = PurifiedDraft(
        exam=exam,
        class_level=class_level,
        subject=subject,
        chapter=chapter,
        topic=topic,
        difficulty=difficulty,
        difficulty_calibrated=False,
        type=qtype,
        question=question,
        options=options,
        correct_answer=answer,
        explanation=explanation,
        explanation_steps=explanation_steps,
        answer_is_ai_candidate=False,
        explanation_is_ai_candidate=False,
        unresolved_fields=unresolved,
        ambiguity_flags=list(raw.extraction_warnings),
        purification_method="deterministic",
    )

    record.purified = draft
    record.stage = "normalized"
    record.add_audit(
        actor="normalizer",
        action="question_normalized",
        details={"unresolved_fields": unresolved},
    )
    return draft
