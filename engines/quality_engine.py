"""Quality decision engine separating critical failures from numerical scores."""

from __future__ import annotations

from schemas.question_schema import (
    CheckStatus,
    DecisionCategory,
    FirebaseQuestion,
    ProcessingRecord,
    QualityDecision,
    RightsStatus,
    VerificationState,
)


def decide_quality(record: ProcessingRecord) -> QualityDecision:
    """Classify a verified record into APPROVED_FOR_STAGING, REVIEW_REQUIRED, or REJECTED.

    A numerical quality score can NEVER override a critical failure or rights block.
    """
    ver = record.verification
    draft = record.purified

    critical_failures: list[str] = []
    warnings: list[str] = []
    reasons: list[str] = []

    if draft is None or ver is None:
        critical_failures.append("Missing purified draft or verification summary.")
        decision = QualityDecision(
            category=DecisionCategory.REJECTED,
            score=0.0,
            score_breakdown={},
            critical_failures=critical_failures,
            reasons=["Unrecoverable pipeline state: draft or verification missing."],
            calibrated=False,
        )
        record.quality = decision
        record.target_question = None
        record.stage = "decided"
        return decision

    # Transparent scoring breakdown (max 100)
    breakdown: dict[str, float] = {
        "structural": 25.0,
        "mcq_or_format": 20.0,
        "academic_and_math": 25.0,
        "provenance_and_rights": 15.0,
        "uniqueness": 15.0,
    }

    reject_triggers: list[str] = []
    review_triggers: list[str] = []

    # Check raw unrecoverable extraction failure
    if not draft.question.strip():
        reject_triggers.append("Empty question text (unrecoverable extraction error).")
        breakdown["structural"] = 0.0

    # Check prohibited rights status
    if record.rights.status == RightsStatus.PROHIBITED:
        reject_triggers.append("Content rights status is PROHIBITED.")
        breakdown["provenance_and_rights"] = 0.0

    for chk in ver.checks:
        if chk.status == CheckStatus.FAIL:
            critical_failures.append(f"[{chk.category}/{chk.name}] {chk.message}")
            if chk.name == "firebase_schema":
                breakdown["structural"] = 0.0
                # Missing fields are reviewable if raw question exists; contradictory/broken -> review or reject
                if not draft.question.strip():
                    reject_triggers.append(chk.message)
                else:
                    review_triggers.append(chk.message)
            elif chk.name in ("sympy_check", "explanation_option_alignment"):
                breakdown["academic_and_math"] = max(0.0, breakdown["academic_and_math"] - 20.0)
                review_triggers.append(chk.message)
            elif chk.name == "independent_blind_solve":
                breakdown["academic_and_math"] = max(0.0, breakdown["academic_and_math"] - 15.0)
                review_triggers.append(chk.message)
            elif chk.name in ("duplicate_options", "answer_option_id", "option_count"):
                breakdown["mcq_or_format"] = 0.0
                review_triggers.append(chk.message)
            elif chk.name == "duplicate_detection":
                breakdown["uniqueness"] = 0.0
                review_triggers.append(chk.message)
            elif chk.name == "rights_and_provenance":
                breakdown["provenance_and_rights"] = 0.0
                if record.rights.status == RightsStatus.PROHIBITED:
                    reject_triggers.append(chk.message)
                else:
                    review_triggers.append(chk.message)
            else:
                review_triggers.append(chk.message)
        elif chk.status == CheckStatus.WARN:
            warnings.append(f"[{chk.category}/{chk.name}] {chk.message}")
            if chk.category == "rights":
                breakdown["provenance_and_rights"] = 5.0
                review_triggers.append(chk.message)
            elif chk.category == "duplicate":
                breakdown["uniqueness"] = 8.0
                review_triggers.append(chk.message)
            elif chk.category == "academic":
                breakdown["academic_and_math"] = max(0.0, breakdown["academic_and_math"] - 8.0)
                review_triggers.append(chk.message)
            elif chk.category == "mcq":
                breakdown["mcq_or_format"] = max(0.0, breakdown["mcq_or_format"] - 7.0)
                review_triggers.append(chk.message)
            elif chk.category == "structural":
                breakdown["structural"] = max(0.0, breakdown["structural"] - 5.0)
                review_triggers.append(chk.message)

    total_score = round(sum(breakdown.values()), 1)

    if reject_triggers:
        category = DecisionCategory.REJECTED
        reasons = reject_triggers
    elif critical_failures or review_triggers or not ver.rights_passed:
        category = DecisionCategory.REVIEW_REQUIRED
        reasons = critical_failures + review_triggers
        if not ver.rights_passed and not any("rights" in r.lower() for r in reasons):
            reasons.append("Rights status is not cleared with documented evidence.")
    else:
        category = DecisionCategory.APPROVED_FOR_STAGING
        reasons = [
            "Passed all required automated checks with cleared provenance and no unresolved issues."
        ]

    # Build strict FirebaseQuestion only if candidate_document validates cleanly
    target_q: FirebaseQuestion | None = None
    if record.candidate_document:
        candidate = dict(record.candidate_document)
        # Never mark verified=True if AI candidate answer, unapproved, or any warning/failure
        is_verified = (
            category == DecisionCategory.APPROVED_FOR_STAGING
            and ver.overall_state == VerificationState.VERIFIED
            and not draft.answer_is_ai_candidate
            and ver.rights_passed
        )
        candidate["verified"] = is_verified
        try:
            target_q = FirebaseQuestion.model_validate(candidate)
        except Exception:
            target_q = None
            if category == DecisionCategory.APPROVED_FOR_STAGING:
                category = DecisionCategory.REVIEW_REQUIRED
                reasons.append("Failed final Pydantic FirebaseQuestion construction.")

    decision = QualityDecision(
        category=category,
        score=total_score,
        score_breakdown=breakdown,
        critical_failures=critical_failures,
        warnings=warnings,
        reasons=reasons,
        calibrated=False,
    )

    record.quality = decision
    record.target_question = target_q
    record.stage = category.value.lower()
    record.add_audit(
        actor="quality_engine",
        action="quality_decided",
        details={
            "category": category.value,
            "score": total_score,
            "critical_failures_count": len(critical_failures),
            "warnings_count": len(warnings),
            "verified_flag": target_q.verified if target_q else False,
        },
    )
    return decision
