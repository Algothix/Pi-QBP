"""Qwen-assisted question purification, classification, and candidate completion engine."""

from __future__ import annotations

import json
import logging
from typing import Any

from config import PROMPT_VERSION, SchemaConfig
from providers.base_provider import (
    BaseAIProvider,
    ProviderError,
    ProviderNotConfiguredError,
)
from schemas.question_schema import ProcessingRecord, PurifiedDraft

logger = logging.getLogger("qbp.qwen_purifier")


def build_system_prompt(schema: SchemaConfig) -> str:
    return (
        "You are QBP's academic question-bank purification engine.\n"
        "Your job is to normalize formatting and classify the question into strict JSON.\n"
        "CRITICAL RULES:\n"
        "1. Do NOT change the academic meaning of the question or options.\n"
        "2. Do NOT invent missing source facts, citations, IDs, timestamps, or student stats.\n"
        "3. Do NOT declare copyright/rights cleared.\n"
        "4. Do NOT mark the question as verified.\n"
        "5. For non-MCQ_SINGLE questions, do NOT invent fake options.\n"
        "6. If the correct answer cannot be established confidently, set correctAnswer to \"\" "
        "and include \"correctAnswer\" in unresolved_fields.\n"
        "7. If you supply a candidate answer or explanation not present verbatim in the source, "
        "set answer_is_ai_candidate / explanation_is_ai_candidate to true.\n"
        "8. Allowed schema hints (configurable):\n"
        f"   - Confirmed question types: {schema.confirmed_question_types}\n"
        f"   - Extended question types: {schema.extended_question_types}\n"
        f"   - Difficulties: {schema.allowed_difficulties}\n"
        f"   - Exams: {schema.allowed_exams}\n"
        f"   - Classes: {schema.allowed_classes}\n"
        f"   - Subjects: {schema.allowed_subjects}\n"
        "Return ONLY a JSON object with these keys:\n"
        "{\n"
        '  "exam": string,\n'
        '  "class": string,\n'
        '  "subject": string,\n'
        '  "chapter": string,\n'
        '  "topic": string,\n'
        '  "concepts": [string],\n'
        '  "type": string,\n'
        '  "difficulty": string,\n'
        '  "question": string,\n'
        '  "options": [string],\n'
        '  "correctAnswer": string,\n'
        '  "explanation": string,\n'
        '  "explanation_steps": [string],\n'
        '  "answer_is_ai_candidate": boolean,\n'
        '  "explanation_is_ai_candidate": boolean,\n'
        '  "unresolved_fields": [string],\n'
        '  "ambiguity_flags": [string],\n'
        '  "suspected_errors": [string]\n'
        "}"
    )


def build_user_prompt(record: ProcessingRecord) -> str:
    raw = record.raw
    payload = {
        "source_filename": raw.source.source_filename,
        "original_question": raw.original_question,
        "original_options": raw.original_options,
        "original_answer": raw.original_answer,
        "original_explanation": raw.original_explanation,
        "original_exam": raw.original_exam,
        "original_class": raw.original_class,
        "original_subject": raw.original_subject,
        "original_chapter": raw.original_chapter,
        "original_topic": raw.original_topic,
        "original_difficulty": raw.original_difficulty,
        "original_type": raw.original_type,
        "extraction_warnings": raw.extraction_warnings,
    }
    return (
        "Purify and classify the following raw educational question record. "
        "Preserve meaning strictly and report every uncertainty or suspected error.\n\n"
        + json.dumps(payload, indent=2, ensure_ascii=False)
    )


def _as_str_list(val: Any) -> list[str]:
    if not isinstance(val, list):
        return []
    return [str(item).strip() for item in val if str(item).strip()]


def _as_str(val: Any) -> str:
    if val is None:
        return ""
    return str(val).strip()


def purify_record_with_qwen(
    record: ProcessingRecord,
    provider: BaseAIProvider,
    schema: SchemaConfig,
) -> PurifiedDraft:
    """Call Qwen to purify a single record.

    Never fabricates a Qwen response if provider is unconfigured; raises
    `ProviderNotConfiguredError` or captures runtime provider failure cleanly.
    """
    if not provider.is_configured:
        raise ProviderNotConfiguredError(
            "Qwen API is not configured. Add QWEN_API_BASE_URL, QWEN_API_KEY, "
            "and QWEN_MODEL to .env to enable AI purification."
        )

    baseline = record.purified
    system_prompt = build_system_prompt(schema)
    user_prompt = build_user_prompt(record)

    try:
        response = provider.complete_json(
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            prompt_version=PROMPT_VERSION,
        )
    except ProviderError as exc:
        logger.error("Qwen purification failed for %s: %s", record.record_id, exc)
        if baseline is not None:
            baseline.errors.append(f"Qwen error: {exc}")
            record.add_audit(
                actor="qwen_purifier",
                action="qwen_failed",
                details={"error": str(exc)},
            )
            return baseline
        raise

    data = response.parsed_json or {}
    q_text = _as_str(data.get("question")) or (baseline.question if baseline else record.raw.original_question)
    options = _as_str_list(data.get("options"))
    if not options and record.raw.original_options:
        options = list(baseline.options if baseline else record.raw.original_options)

    qtype = _as_str(data.get("type")) or (baseline.type if baseline else "")
    raw_answer_present = bool(record.raw.original_answer.strip())
    raw_explanation_present = bool(record.raw.original_explanation.strip())

    ans = _as_str(data.get("correctAnswer"))
    exp = _as_str(data.get("explanation"))
    exp_steps = _as_str_list(data.get("explanation_steps"))
    if not exp and exp_steps:
        exp = "\n".join(exp_steps)

    # Explicitly mark AI-generated candidates whenever source lacked them OR model flagged it
    ans_is_candidate = bool(data.get("answer_is_ai_candidate")) or (
        bool(ans) and not raw_answer_present
    )
    exp_is_candidate = bool(data.get("explanation_is_ai_candidate")) or (
        bool(exp) and not raw_explanation_present
    )

    unresolved = _as_str_list(data.get("unresolved_fields"))
    for field_name, val in (
        ("exam", _as_str(data.get("exam"))),
        ("class", _as_str(data.get("class"))),
        ("subject", _as_str(data.get("subject"))),
        ("topic", _as_str(data.get("topic"))),
        ("difficulty", _as_str(data.get("difficulty"))),
        ("type", qtype),
        ("question", q_text),
        ("correctAnswer", ans),
        ("explanation", exp),
    ):
        if not val and field_name not in unresolved:
            unresolved.append(field_name)

    if qtype == "MCQ_SINGLE" and len(options) < 2 and "options" not in unresolved:
        unresolved.append("options")

    ambiguity_flags = _as_str_list(data.get("ambiguity_flags"))
    for warn in record.raw.extraction_warnings:
        if warn not in ambiguity_flags:
            ambiguity_flags.append(warn)
    if response.repaired_json:
        ambiguity_flags.append("Qwen JSON output required syntactic cleanup.")

    draft = PurifiedDraft(
        exam=_as_str(data.get("exam")).lower(),
        class_level=_as_str(data.get("class")),
        subject=_as_str(data.get("subject")),
        chapter=_as_str(data.get("chapter")),
        topic=_as_str(data.get("topic")),
        concepts=_as_str_list(data.get("concepts")),
        difficulty=_as_str(data.get("difficulty")),
        difficulty_calibrated=False,  # Never calibrated without student performance data
        type=qtype,
        question=q_text,
        options=options,
        correct_answer=ans,
        explanation=exp,
        explanation_steps=exp_steps,
        answer_is_ai_candidate=ans_is_candidate,
        explanation_is_ai_candidate=exp_is_candidate,
        unresolved_fields=unresolved,
        ambiguity_flags=ambiguity_flags,
        suspected_errors=_as_str_list(data.get("suspected_errors")),
        purification_method="qwen",
        model_used=response.model,
        prompt_version=response.prompt_version,
        token_usage=response.token_usage,
        latency_ms=response.latency_ms,
        raw_ai_response_excerpt=response.content[:1500],
    )

    record.purified = draft
    record.stage = "purified"
    record.add_audit(
        actor=f"qwen:{response.model}",
        action="question_purified",
        details={
            "prompt_version": response.prompt_version,
            "tokens": response.token_usage.total_tokens,
            "latency_ms": response.latency_ms,
            "answer_is_ai_candidate": ans_is_candidate,
            "explanation_is_ai_candidate": exp_is_candidate,
            "unresolved_fields": unresolved,
            "suspected_errors": draft.suspected_errors,
            "repaired_json": response.repaired_json,
        },
    )
    return draft
