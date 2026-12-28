"""Comprehensive synthetic test suite for QBP — Question Bank Purifier.

Covers all 16 required test scenarios plus SymPy checks, provider adapter error handling,
syntactic JSON repair, human review workflow, and PDF/DOCX extraction.
All fixtures are synthetic (no copyrighted exam papers).
"""

from __future__ import annotations

import io
import json
from pathlib import Path
from typing import Any

import pymupdf
import httpx
import openpyxl
import pytest
from docx import Document
from pydantic import ValidationError

from config import ProviderConfig, load_config
from engines.dataset_analyzer import ColumnMapping, analyze_dataset, detect_column_mapping
from engines.duplicate_detector import detect_duplicates
from engines.extractor import extract_questions
from engines.file_reader import (
    FileReadError,
    read_dataset_file,
    save_raw_file_immutable,
)
from engines.math_checker import find_equivalent_options, verify_math_claims
from engines.normalizer import normalize_answer_for_mcq, normalize_record, normalize_text
from engines.pipeline import load_all_categorized_records, run_pipeline
from engines.quality_engine import decide_quality
from engines.qwen_purifier import purify_record_with_qwen
from engines.verifier import verify_record
from exporters.json_exporter import (
    build_firebase_json_export,
    build_firebase_jsonl_export,
    write_export_file,
)
from exporters.report_exporter import build_processing_report
from providers.base_provider import (
    BaseAIProvider,
    ProviderNotConfiguredError,
    ProviderRateLimitError,
    ProviderResponse,
    ProviderResponseError,
    parse_json_syntactic_repair,
)
from providers.qwen_provider import QwenProvider
from review.review_manager import ReviewActionError, apply_review_action
from schemas.question_schema import (
    CheckStatus,
    DecisionCategory,
    FirebaseQuestion,
    RightsStatus,
    TokenUsage,
    VerificationState,
    validate_export_against_json_schema,
)


def _sample_row(**overrides: Any) -> dict[str, Any]:
    row = {
        "exam": "jee",
        "class": "12",
        "subject": "Physics",
        "topic": "Kinematics",
        "difficulty": "Moderate",
        "type": "MCQ_SINGLE",
        "question": "A car moves with constant speed 10 m/s for 5 s. What distance does it travel?",
        "option_a": "25 m",
        "option_b": "50 m",
        "option_c": "15 m",
        "option_d": "100 m",
        "correctAnswer": "B",
        "explanation": "Distance = speed * time = 10 * 5 = 50 m. So option B is correct.",
        "rights_status": "ORIGINAL",
        "rights_evidence": "Synthetic QBP test fixture #1",
    }
    row.update(overrides)
    return row


@pytest.fixture()
def tmp_config(tmp_path: Path):
    return load_config(base_dir=tmp_path)


# ---------------------------------------------------------------------------
# 1-6. File Extraction Tests (CSV, XLSX, JSON, JSONL, PDF, DOCX)
# ---------------------------------------------------------------------------


def test_01_csv_extraction(tmp_config):
    csv_text = (
        "question,option_a,option_b,option_c,option_d,answer,explanation,subject,class,exam,topic,difficulty,type\n"
        '"What is 2 + 2?",3,4,5,6,B,"2 + 2 = 4 so option B.",Mathematics,6,other,Arithmetic,Easy,MCQ_SINGLE\n'
    )
    path, sha, ds_id = save_raw_file_immutable(
        csv_text.encode("utf-8"), "synthetic.csv", tmp_config.paths.raw_dir
    )
    ds = read_dataset_file(path, original_filename="synthetic.csv", file_sha256=sha, dataset_id=ds_id)
    analysis = analyze_dataset(ds)
    recs = extract_questions(ds, analysis.detected_mapping)

    assert len(recs) == 1
    assert recs[0].raw.original_question == "What is 2 + 2?"
    assert recs[0].raw.original_options == ["3", "4", "5", "6"]
    assert recs[0].raw.original_answer == "B"
    assert recs[0].raw.source.source_filename == "synthetic.csv"
    assert recs[0].raw.source.row_number == 2
    assert recs[0].raw.source.file_sha256 == sha


def test_02_xlsx_extraction(tmp_config):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Physics"
    ws.append(["question", "A", "B", "C", "D", "correct_answer", "explanation", "subject"])
    ws.append(["SI unit of force?", "Joule", "Newton", "Watt", "Pascal", "B", "Force is measured in Newton.", "Physics"])
    buf = io.BytesIO()
    wb.save(buf)

    path, sha, ds_id = save_raw_file_immutable(buf.getvalue(), "synth.xlsx", tmp_config.paths.raw_dir)
    ds = read_dataset_file(path, original_filename="synth.xlsx", file_sha256=sha, dataset_id=ds_id)
    assert ds.selected_sheet == "Physics"
    analysis = analyze_dataset(ds)
    recs = extract_questions(ds, analysis.detected_mapping)
    assert len(recs) == 1
    assert recs[0].raw.original_options == ["Joule", "Newton", "Watt", "Pascal"]
    assert recs[0].raw.source.sheet_name == "Physics"


def test_03_json_extraction(tmp_config):
    payload = {
        "questions": [
            {
                "exam": "jee",
                "class": "12",
                "subject": "Chemistry",
                "topic": "Stoichiometry",
                "difficulty": "Easy",
                "type": "MCQ_SINGLE",
                "question": "How many moles are in 18 g of water?",
                "options": ["0.5", "1", "2", "18"],
                "correctAnswer": "B",
                "explanation": "Molar mass of water is 18 g/mol, so 18 / 18 = 1 mol.",
            }
        ]
    }
    raw = json.dumps(payload).encode("utf-8")
    path, sha, ds_id = save_raw_file_immutable(raw, "synth.json", tmp_config.paths.raw_dir)
    ds = read_dataset_file(path, original_filename="synth.json", file_sha256=sha, dataset_id=ds_id)
    analysis = analyze_dataset(ds)
    recs = extract_questions(ds, analysis.detected_mapping)
    assert len(recs) == 1
    assert recs[0].raw.original_options == ["0.5", "1", "2", "18"]
    assert recs[0].raw.source.item_ref == "item[0]"


def test_04_jsonl_extraction_with_malformed_line(tmp_config):
    content = (
        json.dumps({"question": "Q1: 1+1=?", "options": ["1", "2"], "answer": "B"}) + "\n"
        "{bad json line\n"
        + json.dumps({"question": "Q2: 3+3=?", "options": ["6", "7"], "answer": "A"}) + "\n"
    )
    path, sha, ds_id = save_raw_file_immutable(
        content.encode("utf-8"), "synth.jsonl", tmp_config.paths.raw_dir
    )
    ds = read_dataset_file(path, original_filename="synth.jsonl", file_sha256=sha, dataset_id=ds_id)
    assert len(ds.records) == 2
    assert len(ds.malformed_lines) == 1
    assert ds.malformed_lines[0]["line"] == 2
    analysis = analyze_dataset(ds)
    assert analysis.malformed_record_count == 1


def test_05_pdf_text_extraction(tmp_config):
    doc = pymupdf.open()
    page = doc.new_page()
    text = (
        "Q1. What is the chemical symbol for Sodium?\n"
        "A) So\n"
        "B) Na\n"
        "C) S\n"
        "D) Sn\n"
        "Answer: B\n"
        "Explanation: Sodium is derived from Latin Natrium, symbol Na.\n"
    )
    page.insert_text((72, 72), text)
    pdf_bytes = doc.tobytes()
    doc.close()

    path, sha, ds_id = save_raw_file_immutable(pdf_bytes, "synth.pdf", tmp_config.paths.raw_dir)
    ds = read_dataset_file(path, original_filename="synth.pdf", file_sha256=sha, dataset_id=ds_id)
    assert len(ds.records) == 1
    assert ds.records[0]["__page_number__"] == 1
    analysis = analyze_dataset(ds)
    recs = extract_questions(ds, analysis.detected_mapping)
    assert "Sodium" in recs[0].raw.original_question
    assert recs[0].raw.original_options == ["So", "Na", "S", "Sn"]
    assert recs[0].raw.original_answer == "B"


def test_06_docx_extraction(tmp_config):
    d = Document()
    d.add_paragraph("1. Which planet is known as the Red Planet?")
    d.add_paragraph("A) Venus")
    d.add_paragraph("B) Mars")
    d.add_paragraph("C) Jupiter")
    d.add_paragraph("D) Saturn")
    d.add_paragraph("Answer: B")
    d.add_paragraph("Explanation: Iron oxide on Mars gives it a reddish appearance.")
    buf = io.BytesIO()
    d.save(buf)

    path, sha, ds_id = save_raw_file_immutable(buf.getvalue(), "synth.docx", tmp_config.paths.raw_dir)
    ds = read_dataset_file(path, original_filename="synth.docx", file_sha256=sha, dataset_id=ds_id)
    assert len(ds.records) == 1
    analysis = analyze_dataset(ds)
    recs = extract_questions(ds, analysis.detected_mapping)
    assert "Red Planet" in recs[0].raw.original_question
    assert len(recs[0].raw.original_options) == 4
    assert recs[0].raw.original_answer == "B"


def test_immutable_raw_and_unsupported_format(tmp_config):
    p1, s1, id1 = save_raw_file_immutable(b"question\nHello\n", "a.csv", tmp_config.paths.raw_dir)
    p2, s2, id2 = save_raw_file_immutable(b"question\nHello\n", "a.csv", tmp_config.paths.raw_dir)
    assert p1 == p2 and s1 == s2 and id1 == id2

    with pytest.raises(FileReadError):
        save_raw_file_immutable(b"data", "notes.exe", tmp_config.paths.raw_dir)


# ---------------------------------------------------------------------------
# 7. Column Mapping & 8. Question Normalization
# ---------------------------------------------------------------------------


def test_07_column_mapping_detection_and_override():
    cols = ["stem", "choice_a", "choice_b", "choice_c", "choice_d", "key", "rationale", "grade"]
    mapping, conf, uncertain = detect_column_mapping(cols)
    assert mapping.question == "stem"
    assert mapping.option_columns == ["choice_a", "choice_b", "choice_c", "choice_d"]
    assert mapping.answer == "key"
    assert mapping.explanation == "rationale"
    assert mapping.class_level == "grade"
    assert conf["option_columns"] >= 0.9


def test_08_question_normalization(tmp_config):
    assert normalize_text("  <b>Hello&nbsp;World</b>\r\n\r\n\r\nNext  ") == "Hello World\n\nNext"
    ans, ok = normalize_answer_for_mcq("(b)", ["First", "Second", "Third"])
    assert ans == "B" and ok is True
    ans_txt, ok_txt = normalize_answer_for_mcq("Second", ["First", "Second", "Third"])
    assert ans_txt == "B" and ok_txt is True
    ans_bad, ok_bad = normalize_answer_for_mcq("Z", ["First", "Second"])
    assert ans_bad == "Z" and ok_bad is False


# ---------------------------------------------------------------------------
# 9. Pydantic Validation & 10. Invalid Option IDs
# ---------------------------------------------------------------------------


def test_09_pydantic_validation_strict_fields():
    valid = {
        "exam": "jee",
        "class": "12",
        "subject": "Physics",
        "topic": "Electrostatics",
        "difficulty": "Moderate",
        "type": "MCQ_SINGLE",
        "question": "What is the potential at midpoint of +q and -q?",
        "options": ["Zero", "kq/d", "2kq/d", "-2kq/d"],
        "correctAnswer": "A",
        "explanation": "Equal and opposite potentials cancel to zero.",
        "verified": True,
    }
    fq = FirebaseQuestion.model_validate(valid)
    assert fq.to_firebase_dict() == valid
    assert validate_export_against_json_schema({"questions": [valid]}) == []

    # Unexpected extra field must fail
    extra = dict(valid, extra_field="forbidden")
    with pytest.raises(ValidationError):
        FirebaseQuestion.model_validate(extra)
    assert len(validate_export_against_json_schema({"questions": [extra]})) > 0


def test_10_invalid_option_ids():
    invalid = {
        "exam": "jee",
        "class": "12",
        "subject": "Physics",
        "topic": "Optics",
        "difficulty": "Easy",
        "type": "MCQ_SINGLE",
        "question": "Which lens converges parallel rays?",
        "options": ["Convex", "Concave"],
        "correctAnswer": "C",  # Out of range for 2 options
        "explanation": "Convex lens converges rays.",
        "verified": False,
    }
    with pytest.raises(ValidationError):
        FirebaseQuestion.model_validate(invalid)


# ---------------------------------------------------------------------------
# 11. Missing Answers
# ---------------------------------------------------------------------------


def test_11_missing_answer_routes_to_review(tmp_config):
    row = _sample_row(correctAnswer="")
    raw = json.dumps({"questions": [row]}).encode("utf-8")
    path, sha, ds_id = save_raw_file_immutable(raw, "missing_ans.json", tmp_config.paths.raw_dir)
    ds = read_dataset_file(path, original_filename="missing_ans.json", file_sha256=sha, dataset_id=ds_id)
    mapping = analyze_dataset(ds).detected_mapping
    summary = run_pipeline(ds, mapping, tmp_config)

    assert summary.approved_for_staging == 0
    assert summary.review_required == 1
    assert summary.records[0].target_question is None or summary.records[0].target_question.verified is False


# ---------------------------------------------------------------------------
# 12. Duplicate Detection & SymPy Math Checks
# ---------------------------------------------------------------------------


def test_12_duplicate_detection(tmp_config):
    rows = [
        _sample_row(question="Calculate velocity when distance is 20 m and time is 4 s."),
        _sample_row(question="Calculate velocity when distance is 20 m and time is 4 s."),
        _sample_row(question="Calculate velocity when distance is 20m and time is 4s!"),
    ]
    raw = json.dumps({"questions": rows}).encode("utf-8")
    path, sha, ds_id = save_raw_file_immutable(raw, "dups.json", tmp_config.paths.raw_dir)
    ds = read_dataset_file(path, original_filename="dups.json", file_sha256=sha, dataset_id=ds_id)
    recs = extract_questions(ds, analyze_dataset(ds).detected_mapping)
    for r in recs:
        normalize_record(r, tmp_config.schema)
    dup_map = detect_duplicates(recs, near_threshold=90.0, variant_threshold=78.0)

    statuses = [dup_map[r.record_id].status for r in recs]
    assert statuses[0] == "UNIQUE"
    assert statuses[1] == "EXACT_DUPLICATE"
    assert statuses[2] in ("EXACT_DUPLICATE", "NEAR_DUPLICATE")


def test_sympy_math_checker_and_equivalent_options():
    ok = verify_math_claims("Compute 2+3", ["4", "5"], "We get 2 + 3 = 5.")
    assert ok.performed is True and ok.passed is True

    bad = verify_math_claims("Compute 2+3", ["4", "5"], "We get 2 + 3 = 6.")
    assert bad.performed is True and bad.passed is False

    skipped = verify_math_claims(
        "Which gas is most abundant in Earth's atmosphere?",
        ["Oxygen", "Nitrogen"],
        "Nitrogen makes up about 78% of dry air.",
    )
    assert skipped.performed is False and skipped.passed is None

    pairs = find_equivalent_options([r"\frac{1}{2}", "0.5", "2"])
    assert pairs == [(0, 1)]


# ---------------------------------------------------------------------------
# 13. Rights Status Handling & 14. Verification State Handling
# ---------------------------------------------------------------------------


def test_13_rights_status_blocks_staging(tmp_config):
    # Unknown rights -> cannot approve for staging even if everything else passes
    row_unknown = _sample_row(rights_status="UNKNOWN", rights_evidence="")
    raw = json.dumps({"questions": [row_unknown]}).encode("utf-8")
    p, s, d = save_raw_file_immutable(raw, "r_unknown.json", tmp_config.paths.raw_dir)
    ds = read_dataset_file(p, original_filename="r_unknown.json", file_sha256=s, dataset_id=d)
    res_u = run_pipeline(ds, analyze_dataset(ds).detected_mapping, tmp_config)
    assert res_u.review_required == 1
    assert res_u.records[0].quality.category == DecisionCategory.REVIEW_REQUIRED
    assert res_u.records[0].target_question.verified is False

    # Prohibited rights -> REJECTED
    row_proh = _sample_row(rights_status="PROHIBITED", rights_evidence="Restricted source")
    raw2 = json.dumps({"questions": [row_proh]}).encode("utf-8")
    p2, s2, d2 = save_raw_file_immutable(raw2, "r_proh.json", tmp_config.paths.raw_dir)
    ds2 = read_dataset_file(p2, original_filename="r_proh.json", file_sha256=s2, dataset_id=d2)
    res_p = run_pipeline(ds2, analyze_dataset(ds2).detected_mapping, tmp_config)
    assert res_p.rejected == 1
    assert res_p.records[0].quality.category == DecisionCategory.REJECTED


def test_14_verification_state_and_review_audit(tmp_config):
    row = _sample_row(rights_status="UNKNOWN", rights_evidence="")
    raw = json.dumps({"questions": [row]}).encode("utf-8")
    p, s, d = save_raw_file_immutable(raw, "ver_state.json", tmp_config.paths.raw_dir)
    ds = read_dataset_file(p, original_filename="ver_state.json", file_sha256=s, dataset_id=d)
    summary = run_pipeline(ds, analyze_dataset(ds).detected_mapping, tmp_config)
    rec = summary.records[0]

    assert rec.verification.overall_state == VerificationState.UNCERTAIN

    # Attempt to approve without cleared rights -> must raise ReviewActionError
    with pytest.raises(ReviewActionError):
        apply_review_action(
            rec,
            tmp_config,
            decision=DecisionCategory.APPROVED_FOR_STAGING,
            reviewer="qa_lead",
            notes="Trying without rights.",
        )

    # Approve WITH documented rights clearance -> succeeds, preserves raw source, logs audit
    original_q = rec.raw.original_question
    updated = apply_review_action(
        rec,
        tmp_config,
        decision=DecisionCategory.APPROVED_FOR_STAGING,
        reviewer="qa_lead",
        notes="Verified question and cleared original authorship.",
        updates={"difficulty": "Easy"},
        rights_status=RightsStatus.ORIGINAL,
        rights_evidence="Authored internally 2026-12-28",
    )
    assert updated.quality.category == DecisionCategory.APPROVED_FOR_STAGING
    assert updated.target_question.verified is True
    assert updated.raw.original_question == original_q
    assert updated.review.edited_fields == ["difficulty", "rights"]
    assert (tmp_config.paths.audit_dir / "review_audit.jsonl").exists()


# ---------------------------------------------------------------------------
# 15. JSON & JSONL Export + Report
# ---------------------------------------------------------------------------


def test_15_json_and_jsonl_export(tmp_config):
    row = _sample_row()
    raw = json.dumps({"questions": [row]}).encode("utf-8")
    p, s, d = save_raw_file_immutable(raw, "exp_ok.json", tmp_config.paths.raw_dir)
    ds = read_dataset_file(p, original_filename="exp_ok.json", file_sha256=s, dataset_id=d)
    summary = run_pipeline(ds, analyze_dataset(ds).detected_mapping, tmp_config)
    assert summary.approved_for_staging == 1

    bundle_json = build_firebase_json_export(summary.records, strict_fail_on_invalid=True)
    assert bundle_json.schema_valid is True
    assert bundle_json.exported_count == 1
    parsed = json.loads(bundle_json.content)
    assert set(parsed["questions"][0].keys()) == {
        "exam",
        "class",
        "subject",
        "topic",
        "difficulty",
        "type",
        "question",
        "options",
        "correctAnswer",
        "explanation",
        "verified",
    }

    bundle_jsonl = build_firebase_jsonl_export(summary.records, strict_fail_on_invalid=True)
    assert bundle_jsonl.schema_valid is True
    assert len(bundle_jsonl.content.strip().splitlines()) == 1

    out_path = write_export_file(bundle_json, tmp_config.paths.reports_dir / "export.json")
    assert out_path.exists()

    report = build_processing_report(summary.records)
    assert report["summary"]["approved_for_staging"] == 1
    assert report["records"][0]["stats"]["attempts"] == 0
    assert report["records"][0]["difficulty_calibrated"] is False


# ---------------------------------------------------------------------------
# 16. Pipeline Recovery After a Failed Question + Provider Tests
# ---------------------------------------------------------------------------


class _FlakyProvider(BaseAIProvider):
    def __init__(self):
        super().__init__(
            ProviderConfig(
                name="qwen",
                base_url="https://example.invalid/v1",
                api_key="test-key",
                model="qwen-test",
                rate_limit_rps=0.0,
            )
        )
        self.calls = 0

    def complete_json(self, *, system_prompt: str, user_prompt: str, prompt_version: str) -> ProviderResponse:
        self.calls += 1
        if self.calls == 1:
            raise RuntimeError("Simulated single-question crash")
        return ProviderResponse(
            content="{}",
            parsed_json={
                "exam": "jee",
                "class": "12",
                "subject": "Physics",
                "chapter": "Mechanics",
                "topic": "Kinematics",
                "concepts": ["speed", "distance"],
                "type": "MCQ_SINGLE",
                "difficulty": "Easy",
                "question": "A car moves at 10 m/s for 5 s. Distance?",
                "options": ["25 m", "50 m", "15 m", "100 m"],
                "correctAnswer": "B",
                "explanation": "Distance = 10 * 5 = 50 m. Option B.",
                "explanation_steps": ["Distance = speed * time", "10 * 5 = 50 m"],
                "answer_is_ai_candidate": True,
                "explanation_is_ai_candidate": True,
                "unresolved_fields": [],
                "ambiguity_flags": [],
                "suspected_errors": [],
            },
            model="qwen-test",
            prompt_version=prompt_version,
            token_usage=TokenUsage(prompt_tokens=100, completion_tokens=80, total_tokens=180),
            latency_ms=42.0,
        )


def test_16_pipeline_recovery_after_failed_question(tmp_config):
    rows = [
        _sample_row(question="Question 1 that triggers failure."),
        _sample_row(question="Question 2 that succeeds after recovery."),
    ]
    raw = json.dumps({"questions": rows}).encode("utf-8")
    p, s, d = save_raw_file_immutable(raw, "recover.json", tmp_config.paths.raw_dir)
    ds = read_dataset_file(p, original_filename="recover.json", file_sha256=s, dataset_id=d)

    summary = run_pipeline(
        ds,
        analyze_dataset(ds).detected_mapping,
        tmp_config,
        qwen_provider=_FlakyProvider(),
        use_qwen=True,
    )
    assert summary.total_extracted == 2
    assert summary.failed_questions == 1
    assert summary.total_qwen_purified == 1
    # AI candidate answer from Qwen MUST route to review_required, NOT verified=True
    rec2 = summary.records[1]
    assert rec2.purified.answer_is_ai_candidate is True
    assert rec2.quality.category == DecisionCategory.REVIEW_REQUIRED
    assert rec2.target_question.verified is False


def test_syntactic_json_repair_and_qwen_http_adapter():
    parsed, repaired = parse_json_syntactic_repair(
        'Here is the output:\n```json\n{"answer": "A", "note": "ok",}\n```'
    )
    assert repaired is True
    assert parsed == {"answer": "A", "note": "ok"}

    with pytest.raises(ProviderResponseError):
        parse_json_syntactic_repair("not json at all")

    # Unconfigured provider raises clearly
    unconf = QwenProvider(ProviderConfig(name="qwen", base_url="", api_key="", model=""))
    with pytest.raises(ProviderNotConfiguredError):
        unconf.complete_json(system_prompt="s", user_prompt="u", prompt_version="v1")

    # Mock HTTP transport verifying 200 OK structured JSON + token logging
    def _handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "model": "qwen-plus",
                "choices": [{"message": {"content": '{"exam": "jee"}'}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20},
            },
        )

    client = httpx.Client(transport=httpx.MockTransport(_handler))
    provider = QwenProvider(
        ProviderConfig(
            name="qwen",
            base_url="https://mock.local/v1",
            api_key="secret-should-never-leak",
            model="qwen-plus",
            rate_limit_rps=0.0,
        ),
        client=client,
    )
    resp = provider.complete_json(system_prompt="s", user_prompt="u", prompt_version="v1")
    client.close()
    assert resp.parsed_json == {"exam": "jee"}
    assert resp.token_usage.total_tokens == 20
