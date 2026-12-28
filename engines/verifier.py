"""Independent multi-layer verification engine for QBP."""

from __future__ import annotations

import json
import logging
import re
from typing import Any

from config import SchemaConfig, VERIFIER_PROMPT_VERSION
from engines.duplicate_detector import DuplicateMatchResult
from engines.math_checker import verify_math_claims
from providers.base_provider import BaseAIProvider, ProviderError
from schemas.question_schema import (
    CheckStatus,
    ProcessingRecord,
    RightsStatus,
    VerificationCheck,
    VerificationState,
    VerificationSummary,
    option_index_to_label,
    option_label_to_index,
    validate_single_question_dict,
)

logger = logging.getLogger("qbp.verifier")

_VERIFIER_SYSTEM_PROMPT = (
    "You are an independent academic verifier performing a BLIND solve.\n"
    "Solve the question strictly from first principles WITHOUT assuming any prior answer.\n"
    "Return ONLY JSON:\n"
    "{\n"
    '  "answer": string,\n'
    '  "confidence": "high" | "medium" | "low",\n'
    '  "reasoning": string,\n'
    '  "ambiguity_or_error": string\n'
    "}"
)


def build_candidate_firebase_dict(record: ProcessingRecord) -> dict[str, Any]:
    """Construct the exact 11-field target Firebase dictionary from Python metadata + draft."""
    d = record.purified
    if d is None:
        return {}
    return {
        "exam": d.exam,
        "class": d.class_level,
        "subject": d.subject,
        "topic": d.topic,
        "difficulty": d.difficulty,
        "type": d.type,
        "question": d.question,
        "options": list(d.options),
        "correctAnswer": d.correct_answer,
        "explanation": d.explanation,
        "verified": False,  # Always starts False until quality engine approves
    }


def _check_structural(
    candidate: dict[str, Any],
    schema: SchemaConfig,
) -> list[VerificationCheck]:
    checks: list[VerificationCheck] = []
    schema_errors = validate_single_question_dict(candidate)
    if schema_errors:
        checks.append(
            VerificationCheck(
                category="structural",
                name="firebase_schema",
                status=CheckStatus.FAIL,
                message=f"Schema validation failed: {'; '.join(schema_errors[:5])}",
                details={"errors": schema_errors},
            )
        )
    else:
        checks.append(
            VerificationCheck(
                category="structural",
                name="firebase_schema",
                status=CheckStatus.PASS,
                message="Passed JSON Schema and Pydantic validation with exact target fields.",
            )
        )

    qtype = str(candidate.get("type") or "")
    if qtype and qtype not in schema.confirmed_question_types:
        if qtype in schema.extended_question_types:
            checks.append(
                VerificationCheck(
                    category="structural",
                    name="question_type_confirmation",
                    status=CheckStatus.WARN,
                    message=(
                        f"Question type '{qtype}' is a configurable extended assumption, "
                        f"not yet confirmed in the production Firebase schema (confirmed: {schema.confirmed_question_types})."
                    ),
                )
            )
        else:
            checks.append(
                VerificationCheck(
                    category="structural",
                    name="question_type_confirmation",
                    status=CheckStatus.FAIL,
                    message=f"Unsupported question type '{qtype}'.",
                )
            )

    diff = str(candidate.get("difficulty") or "")
    if diff and diff not in schema.allowed_difficulties:
        checks.append(
            VerificationCheck(
                category="structural",
                name="difficulty_enum",
                status=CheckStatus.WARN,
                message=(
                    f"Difficulty '{diff}' is outside configured allowed list "
                    f"{schema.allowed_difficulties}."
                ),
            )
        )

    return checks


def _check_mcq(
    options: list[str],
    correct_answer: str,
    qtype: str,
    explanation: str,
    equivalent_pairs: list[tuple[int, int]],
) -> list[VerificationCheck]:
    if qtype != "MCQ_SINGLE":
        return [
            VerificationCheck(
                category="mcq",
                name="mcq_checks",
                status=CheckStatus.SKIPPED,
                message=f"Skipped MCQ_SINGLE checks for question type '{qtype or 'unknown'}'.",
            )
        ]

    checks: list[VerificationCheck] = []
    labels = [option_index_to_label(i) for i in range(len(options))] if len(options) <= 26 else []

    if len(options) < 2:
        checks.append(
            VerificationCheck(
                category="mcq",
                name="option_count",
                status=CheckStatus.FAIL,
                message=f"MCQ_SINGLE requires at least 2 options, found {len(options)}.",
            )
        )
        return checks

    # Check unique option IDs (always unique when index-derived) & duplicate option text
    norm_opts = [re.sub(r"\s+", " ", o.strip().lower()) for o in options]
    if len(set(norm_opts)) != len(norm_opts):
        checks.append(
            VerificationCheck(
                category="mcq",
                name="duplicate_options",
                status=CheckStatus.FAIL,
                message="Duplicate identical options detected.",
            )
        )
    elif equivalent_pairs:
        pair_labels = [
            f"{option_index_to_label(i)}={option_index_to_label(j)}"
            for i, j in equivalent_pairs
            if i < 26 and j < 26
        ]
        checks.append(
            VerificationCheck(
                category="mcq",
                name="equivalent_options",
                status=CheckStatus.WARN,
                message=f"SymPy found mathematically equivalent options: {', '.join(pair_labels)}.",
            )
        )
    else:
        checks.append(
            VerificationCheck(
                category="mcq",
                name="option_uniqueness",
                status=CheckStatus.PASS,
                message=f"All {len(options)} option IDs ({labels[0]}..{labels[-1]}) and texts are unique.",
            )
        )

    # Validate correctAnswer references a valid option ID
    if re.fullmatch(r"[A-Z]", correct_answer or "") and correct_answer in labels:
        ans_idx = option_label_to_index(correct_answer)
        checks.append(
            VerificationCheck(
                category="mcq",
                name="answer_option_id",
                status=CheckStatus.PASS,
                message=f"Answer '{correct_answer}' maps cleanly to option index {ans_idx}.",
            )
        )
        # Check whether explanation appears to reference the selected option or its value
        opt_val = re.sub(r"[^a-z0-9]", "", options[ans_idx].lower())
        exp_clean = re.sub(r"[^a-z0-9]", "", (explanation or "").lower())
        explicit_ref = re.search(
            rf"(?:option|answer|correct(?:\s+option)?|choice)\s*(?:is|:)?\s*\(?{correct_answer}\)?\b",
            explanation or "",
            re.IGNORECASE,
        )
        other_letters = [lbl for lbl in labels if lbl != correct_answer]
        contradicting_ref = any(
            re.search(
                rf"(?:correct\s+answer\s*(?:is|:)|answer\s*(?:is|:))\s*\(?{lbl}\)?\b",
                explanation or "",
                re.IGNORECASE,
            )
            for lbl in other_letters
        )
        if contradicting_ref:
            checks.append(
                VerificationCheck(
                    category="mcq",
                    name="explanation_option_alignment",
                    status=CheckStatus.FAIL,
                    message=f"Explanation appears to state a different option letter than '{correct_answer}'.",
                )
            )
        elif explicit_ref or (len(opt_val) >= 2 and opt_val in exp_clean):
            checks.append(
                VerificationCheck(
                    category="mcq",
                    name="explanation_option_alignment",
                    status=CheckStatus.PASS,
                    message="Explanation aligns with the selected answer option.",
                )
            )
        elif explanation:
            checks.append(
                VerificationCheck(
                    category="mcq",
                    name="explanation_option_alignment",
                    status=CheckStatus.WARN,
                    message="Could not confirm heuristically that explanation supports the selected option.",
                )
            )
    else:
        checks.append(
            VerificationCheck(
                category="mcq",
                name="answer_option_id",
                status=CheckStatus.FAIL,
                message=(
                    f"Answer '{correct_answer}' is not a valid single option ID "
                    f"({labels[0]}..{labels[-1]})."
                ),
            )
        )

    return checks


def _check_rights(record: ProcessingRecord) -> VerificationCheck:
    rights = record.rights
    if rights.status == RightsStatus.PROHIBITED:
        return VerificationCheck(
            category="rights",
            name="rights_and_provenance",
            status=CheckStatus.FAIL,
            message="Source content is marked PROHIBITED. Approval for staging is blocked.",
        )
    if not record.raw.source.source_filename or not record.raw.source.file_sha256:
        return VerificationCheck(
            category="rights",
            name="rights_and_provenance",
            status=CheckStatus.FAIL,
            message="Missing immutable source filename or file hash provenance.",
        )
    if rights.is_cleared and rights.evidence.strip():
        return VerificationCheck(
            category="rights",
            name="rights_and_provenance",
            status=CheckStatus.PASS,
            message=f"Rights status '{rights.status.value}' backed by documented evidence.",
            details={"evidence": rights.evidence, "cleared_by": rights.cleared_by},
        )
    return VerificationCheck(
        category="rights",
        name="rights_and_provenance",
        status=CheckStatus.WARN,
        message=(
            f"Rights status is '{rights.status.value}' "
            f"(evidence {'present' if rights.evidence.strip() else 'missing'}). "
            "Rights must be cleared with documented evidence before approval for staging."
        ),
    )


def verify_record(
    record: ProcessingRecord,
    schema: SchemaConfig,
    *,
    duplicate_result: DuplicateMatchResult | None = None,
    verifier_provider: BaseAIProvider | None = None,
) -> VerificationSummary:
    """Run all 6 verification layers on a `ProcessingRecord`."""
    draft = record.purified
    if draft is None:
        summary = VerificationSummary(
            overall_state=VerificationState.FAILED,
            checks=[
                VerificationCheck(
                    category="structural",
                    name="purified_draft_exists",
                    status=CheckStatus.FAIL,
                    message="No normalized or purified draft available to verify.",
                )
            ],
        )
        record.verification = summary
        record.stage = "verified"
        return summary

    candidate = build_candidate_firebase_dict(record)
    record.candidate_document = candidate
    checks: list[VerificationCheck] = []

    # 1. Structural
    checks.extend(_check_structural(candidate, schema))

    # 2. Mathematical (SymPy)
    math_res = verify_math_claims(draft.question, draft.options, draft.explanation)
    if math_res.performed:
        checks.append(
            VerificationCheck(
                category="math",
                name="sympy_check",
                status=CheckStatus.PASS if math_res.passed else CheckStatus.FAIL,
                message=math_res.message,
                details={"expressions": math_res.checked_expressions},
            )
        )
    else:
        checks.append(
            VerificationCheck(
                category="math",
                name="sympy_check",
                status=CheckStatus.SKIPPED,
                message=math_res.message,
            )
        )

    # 3. MCQ checks
    checks.extend(
        _check_mcq(
            draft.options,
            draft.correct_answer,
            draft.type,
            draft.explanation,
            math_res.equivalent_option_pairs,
        )
    )

    # 4. Academic checks (source vs candidate, suspected errors, optional blind solve)
    if draft.suspected_errors:
        checks.append(
            VerificationCheck(
                category="academic",
                name="suspected_errors",
                status=CheckStatus.WARN,
                message=f"Purifier flagged {len(draft.suspected_errors)} suspected error(s): {'; '.join(draft.suspected_errors[:3])}",
            )
        )
    if draft.answer_is_ai_candidate:
        checks.append(
            VerificationCheck(
                category="academic",
                name="ai_candidate_answer",
                status=CheckStatus.WARN,
                message="Answer is an AI-generated candidate and requires human verification before being marked verified.",
            )
        )
    if draft.explanation_is_ai_candidate:
        checks.append(
            VerificationCheck(
                category="academic",
                name="ai_candidate_explanation",
                status=CheckStatus.WARN,
                message="Explanation is an AI-generated candidate and requires inspection.",
            )
        )
    if draft.unresolved_fields:
        checks.append(
            VerificationCheck(
                category="academic",
                name="unresolved_fields",
                status=CheckStatus.WARN,
                message=f"Unresolved fields remain: {', '.join(draft.unresolved_fields)}.",
            )
        )
    if record.raw.extraction_warnings:
        checks.append(
            VerificationCheck(
                category="academic",
                name="extraction_warnings",
                status=CheckStatus.WARN,
                message=f"Source extraction warnings: {'; '.join(record.raw.extraction_warnings[:3])}",
            )
        )

    ind_used = False
    ind_model: str | None = None
    ind_answer: str | None = None
    ind_agree: bool | None = None
    ind_notes = ""

    if verifier_provider is not None and verifier_provider.is_configured:
        user_payload = {
            "question": draft.question,
            "options": [
                f"{option_index_to_label(i)}. {opt}" for i, opt in enumerate(draft.options)
            ] if draft.type == "MCQ_SINGLE" and len(draft.options) <= 26 else draft.options,
            "type": draft.type,
        }
        try:
            resp = verifier_provider.complete_json(
                system_prompt=_VERIFIER_SYSTEM_PROMPT,
                user_prompt=json.dumps(user_payload, ensure_ascii=False, indent=2),
                prompt_version=VERIFIER_PROMPT_VERSION,
            )
            ind_used = True
            ind_model = resp.model
            vdata = resp.parsed_json or {}
            ind_answer = str(vdata.get("answer") or "").strip()
            ind_notes = str(vdata.get("reasoning") or "").strip()[:500]
            v_amb = str(vdata.get("ambiguity_or_error") or "").strip()
            ind_agree = bool(
                ind_answer
                and draft.correct_answer
                and ind_answer.strip().upper() == draft.correct_answer.strip().upper()
            )
            if ind_agree:
                checks.append(
                    VerificationCheck(
                        category="academic",
                        name="independent_blind_solve",
                        status=CheckStatus.PASS,
                        message=(
                            f"Independent verifier ({ind_model}) agreed on '{ind_answer}'. "
                            "Note: model agreement is supporting evidence, not proof of correctness."
                        ),
                        details={"confidence": vdata.get("confidence", "")},
                    )
                )
            else:
                checks.append(
                    VerificationCheck(
                        category="academic",
                        name="independent_blind_solve",
                        status=CheckStatus.FAIL,
                        message=(
                            f"Disagreement: candidate '{draft.correct_answer}' vs "
                            f"independent verifier ({ind_model}) '{ind_answer}'."
                        ),
                        details={"verifier_reasoning": ind_notes},
                    )
                )
            if v_amb:
                checks.append(
                    VerificationCheck(
                        category="academic",
                        name="verifier_ambiguity",
                        status=CheckStatus.WARN,
                        message=f"Independent verifier noted ambiguity/issue: {v_amb}",
                    )
                )
        except ProviderError as exc:
            logger.warning("Independent verifier failed for %s: %s", record.record_id, exc)
            checks.append(
                VerificationCheck(
                    category="academic",
                    name="independent_blind_solve",
                    status=CheckStatus.WARN,
                    message=f"Independent verifier call failed: {exc}",
                )
            )
    else:
        checks.append(
            VerificationCheck(
                category="academic",
                name="independent_blind_solve",
                status=CheckStatus.SKIPPED,
                message="Independent verifier provider is not configured (skipped).",
            )
        )

    # 5. Duplicate check
    dup = duplicate_result or DuplicateMatchResult()
    if dup.status == "EXACT_DUPLICATE":
        checks.append(
            VerificationCheck(
                category="duplicate",
                name="duplicate_detection",
                status=CheckStatus.FAIL,
                message=dup.details,
                details={"matched_record_ids": dup.matched_record_ids},
            )
        )
    elif dup.status in ("NEAR_DUPLICATE", "VARIANT"):
        checks.append(
            VerificationCheck(
                category="duplicate",
                name="duplicate_detection",
                status=CheckStatus.WARN,
                message=dup.details,
                details={"matched_record_ids": dup.matched_record_ids, "similarity": dup.max_similarity},
            )
        )
    else:
        checks.append(
            VerificationCheck(
                category="duplicate",
                name="duplicate_detection",
                status=CheckStatus.PASS,
                message=dup.details,
            )
        )

    # 6. Rights & provenance
    rights_check = _check_rights(record)
    checks.append(rights_check)
    rights_passed = rights_check.status == CheckStatus.PASS

    # Overall state
    has_fail = any(c.status == CheckStatus.FAIL for c in checks)
    has_warn = any(c.status == CheckStatus.WARN for c in checks)
    if has_fail:
        overall = VerificationState.FAILED
    elif has_warn:
        overall = VerificationState.UNCERTAIN
    else:
        overall = VerificationState.VERIFIED

    summary = VerificationSummary(
        overall_state=overall,
        checks=checks,
        math_verified=bool(math_res.performed and math_res.passed),
        independent_verifier_used=ind_used,
        verifier_model=ind_model,
        verifier_prompt_version=VERIFIER_PROMPT_VERSION if ind_used else None,
        verifier_answer=ind_answer,
        verifier_agreement=ind_agree,
        verifier_notes=ind_notes,
        duplicate_status=dup.status,  # type: ignore[arg-type]
        matched_record_ids=dup.matched_record_ids,
        max_similarity=dup.max_similarity,
        rights_passed=rights_passed,
    )

    record.verification = summary
    record.stage = "verified"
    record.add_audit(
        actor="verifier",
        action="question_verified",
        details={
            "overall_state": overall.value,
            "math_verified": summary.math_verified,
            "rights_passed": rights_passed,
            "duplicate_status": dup.status,
            "independent_verifier_used": ind_used,
        },
    )
    return summary
