"""QBP — Question Bank Purifier Streamlit Dashboard.

All data-processing, AI, verification, review, and export logic lives in dedicated modules.
This application operates locally and never connects or writes directly to Firebase.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pandas as pd
import streamlit as st

from config import (
    APP_NAME,
    APP_VERSION,
    PROMPT_VERSION,
    SUPPORTED_EXTENSIONS,
    AppConfig,
    load_config,
    setup_logging,
)
from engines.dataset_analyzer import (
    ColumnMapping,
    DatasetAnalysisReport,
    analyze_dataset,
)
from engines.file_reader import (
    FileReadError,
    LoadedDataset,
    read_dataset_file,
    save_raw_file_immutable,
)
from engines.pipeline import (
    load_all_categorized_records,
    run_pipeline,
)
from exporters.json_exporter import (
    build_firebase_json_export,
    build_firebase_jsonl_export,
    build_internal_records_export,
    write_export_file,
)
from exporters.report_exporter import (
    build_processing_report,
    write_processing_report,
)
from providers.qwen_provider import QwenProvider
from providers.verifier_provider import VerifierProvider
from review.review_manager import ReviewActionError, apply_review_action
from schemas.question_schema import (
    CheckStatus,
    DecisionCategory,
    ProcessingRecord,
    RightsStatus,
    load_question_json_schema,
)


st.set_page_config(
    page_title=APP_NAME,
    layout="wide",
    initial_sidebar_state="expanded",
)

# Subtle professional styling compatible with both light and dark Streamlit themes
st.markdown(
    """
    <style>
      .block-container { padding-top: 1.5rem; padding-bottom: 2.5rem; }
      div[data-testid="stMetric"] {
          border: 1px solid rgba(128, 128, 128, 0.22);
          border-radius: 10px;
          padding: 0.85rem 1rem;
      }
      .qbp-badge {
          display: inline-block;
          padding: 2px 10px;
          border-radius: 999px;
          font-size: 0.78rem;
          font-weight: 600;
          letter-spacing: 0.02em;
      }
      .qbp-ok { background: rgba(22, 163, 74, 0.16); color: #16a34a; }
      .qbp-warn { background: rgba(217, 119, 6, 0.16); color: #d97706; }
      .qbp-err { background: rgba(220, 38, 38, 0.16); color: #dc2626; }
      .qbp-muted { background: rgba(100, 116, 139, 0.16); color: #64748b; }
    </style>
    """,
    unsafe_allow_html=True,
)


@st.cache_resource
def _get_config_and_logger() -> AppConfig:
    cfg = load_config()
    setup_logging(cfg)
    return cfg


def _init_state() -> None:
    st.session_state.setdefault("loaded_datasets", {})
    st.session_state.setdefault("analyses", {})
    st.session_state.setdefault("mappings", {})
    st.session_state.setdefault("last_run_summaries", [])
    st.session_state.setdefault("active_dataset_id", None)


def _load_activity_log(config: AppConfig) -> list[dict[str, Any]]:
    log_path = config.paths.reports_dir / "activity_log.jsonl"
    if not log_path.exists():
        return []
    items: list[dict[str, Any]] = []
    for line in log_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            items.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return list(reversed(items))


def _status_badge(label: str, kind: str = "muted") -> str:
    return f'<span class="qbp-badge qbp-{kind}">{label}</span>'


def _decision_kind(cat: DecisionCategory | None) -> str:
    if cat == DecisionCategory.APPROVED_FOR_STAGING:
        return "ok"
    if cat == DecisionCategory.REJECTED:
        return "err"
    return "warn"


def _render_sidebar(config: AppConfig) -> str:
    with st.sidebar:
        st.title("QBP")
        st.caption(f"Question Bank Purifier · v{APP_VERSION}")
        st.divider()

        page = st.radio(
            "Navigation",
            options=[
                "Dashboard",
                "Dataset Upload",
                "Dataset Analysis",
                "Extraction & Purification",
                "Review Queue",
                "Export Center",
                "Settings & Schema",
            ],
            label_visibility="collapsed",
        )

        st.divider()
        st.markdown("**System Status**")
        qwen_ok = config.qwen.is_configured
        ver_ok = config.verifier.is_configured
        st.markdown(
            f"Qwen API: {_status_badge('Configured' if qwen_ok else 'Not configured', 'ok' if qwen_ok else 'warn')}",
            unsafe_allow_html=True,
        )
        st.markdown(
            f"Verifier API: {_status_badge('Configured' if ver_ok else 'Not configured', 'ok' if ver_ok else 'muted')}",
            unsafe_allow_html=True,
        )
        st.markdown(
            f"Mode: {_status_badge('Local · Export-only', 'ok')}",
            unsafe_allow_html=True,
        )
        st.caption(
            "Firebase writes are disabled by design. "
            "No Firebase credentials required."
        )
        if qwen_ok or ver_ok:
            st.caption(
                "Privacy note: API-based AI calls transmit question content "
                "to the configured provider endpoint."
            )
    return page


def _render_dashboard(config: AppConfig) -> None:
    st.header("Dashboard")
    st.caption(
        "Local-first question bank purification, verification, and staging overview."
    )

    records = load_all_categorized_records(config)
    activity = _load_activity_log(config)

    dataset_ids = {r.dataset_id for r in records} | {
        a.get("dataset_id") for a in activity if a.get("dataset_id")
    }
    total_extracted = len(records)
    total_normalized = sum(1 for r in records if r.purified is not None)
    passed_verification = sum(
        1
        for r in records
        if r.verification and r.verification.overall_state.value == "VERIFIED"
    )
    approved = sum(
        1
        for r in records
        if r.quality and r.quality.category == DecisionCategory.APPROVED_FOR_STAGING
    )
    review_req = sum(
        1
        for r in records
        if r.quality and r.quality.category == DecisionCategory.REVIEW_REQUIRED
    )
    rejected = sum(
        1
        for r in records
        if r.quality and r.quality.category == DecisionCategory.REJECTED
    )

    c1, c2, c3 = st.columns(3)
    c1.metric("Datasets Processed", len(dataset_ids))
    c2.metric("Questions Extracted", total_extracted)
    c3.metric("Normalised / Purified", total_normalized)

    c4, c5, c6 = st.columns(3)
    c4.metric("Passed Verification", passed_verification)
    c5.metric("Requiring Review", review_req)
    c6.metric("Rejected", rejected)

    st.divider()
    col_l, col_r = st.columns([1.2, 1])

    with col_l:
        st.subheader("Decision Breakdown")
        if records:
            chart_df = pd.DataFrame(
                {
                    "Category": [
                        "Approved for Staging",
                        "Review Required",
                        "Rejected",
                    ],
                    "Count": [approved, review_req, rejected],
                }
            ).set_index("Category")
            st.bar_chart(chart_df)
        else:
            st.info(
                "No processed questions yet. Upload a dataset in **Dataset Upload** to begin."
            )

    with col_r:
        st.subheader("Subject Distribution")
        if records:
            subjects: dict[str, int] = {}
            for rec in records:
                subj = (
                    (rec.purified.subject if rec.purified else "")
                    or rec.raw.original_subject
                    or "Unclassified"
                )
                subjects[subj] = subjects.get(subj, 0) + 1
            subj_df = pd.DataFrame(
                {"Subject": list(subjects.keys()), "Count": list(subjects.values())}
            ).set_index("Subject")
            st.bar_chart(subj_df)
        else:
            st.caption("Subject distribution appears after running the pipeline.")

    st.subheader("Latest Processing Activity")
    if activity:
        st.dataframe(pd.DataFrame(activity[:20]), use_container_width=True, hide_index=True)
    else:
        st.caption("No processing runs recorded yet.")


def _render_mapping_editor(
    dataset: LoadedDataset,
    analysis: DatasetAnalysisReport,
) -> ColumnMapping:
    cols = [c for c in dataset.columns if not c.startswith("__")]
    none_option = "(none)"
    choices = [none_option] + cols

    existing: ColumnMapping = st.session_state["mappings"].get(
        dataset.dataset_id, analysis.detected_mapping
    )

    def _select_role(label: str, current: str | None, key_suffix: str) -> str | None:
        idx = choices.index(current) if current in choices else 0
        sel = st.selectbox(
            label,
            options=choices,
            index=idx,
            key=f"map_{dataset.dataset_id}_{key_suffix}",
        )
        return None if sel == none_option else sel

    st.subheader("Column Mapping")
    st.caption(
        "Review automatically detected fields and adjust manually if detection is uncertain."
    )

    if analysis.uncertain_mappings:
        for note in analysis.uncertain_mappings:
            st.warning(note)

    c1, c2, c3 = st.columns(3)
    with c1:
        q_col = _select_role("Question text", existing.question, "question")
        ans_col = _select_role("Answer", existing.answer, "answer")
        exp_col = _select_role("Explanation", existing.explanation, "explanation")
        opt_col = _select_role("Combined options column", existing.options, "options")
    with c2:
        exam_col = _select_role("Exam", existing.exam, "exam")
        cls_col = _select_role("Class / Grade", existing.class_level, "class")
        subj_col = _select_role("Subject", existing.subject, "subject")
        chap_col = _select_role("Chapter", existing.chapter, "chapter")
    with c3:
        topic_col = _select_role("Topic", existing.topic, "topic")
        diff_col = _select_role("Difficulty", existing.difficulty, "difficulty")
        type_col = _select_role("Question type", existing.type, "type")
        rights_col = _select_role("Rights status", existing.rights_status, "rights_status")

    default_opt_cols = [c for c in existing.option_columns if c in cols]
    opt_cols = st.multiselect(
        "Separate option columns (e.g., option_a, option_b, option_c, option_d)",
        options=cols,
        default=default_opt_cols,
        key=f"map_{dataset.dataset_id}_opt_cols",
    )
    rights_ev_col = _select_role(
        "Rights evidence / license reference", existing.rights_evidence, "rights_ev"
    )

    updated = ColumnMapping(
        question=q_col,
        options=None if opt_cols else opt_col,
        option_columns=opt_cols,
        answer=ans_col,
        explanation=exp_col,
        exam=exam_col,
        class_level=cls_col,
        subject=subj_col,
        chapter=chap_col,
        topic=topic_col,
        difficulty=diff_col,
        type=type_col,
        rights_status=rights_col,
        rights_evidence=rights_ev_col,
    )
    st.session_state["mappings"][dataset.dataset_id] = updated
    return updated


def _render_upload(config: AppConfig) -> None:
    st.header("Dataset Upload")
    st.caption(
        f"Supported formats: {', '.join(SUPPORTED_EXTENSIONS)}. "
        "Raw files are stored immutably inside `data/raw/` and never overwritten."
    )

    uploaded_files = st.file_uploader(
        "Upload one or more raw question datasets",
        type=[ext.lstrip(".") for ext in SUPPORTED_EXTENSIONS],
        accept_multiple_files=True,
    )

    if uploaded_files:
        for uf in uploaded_files:
            try:
                raw_bytes = uf.getvalue()
                stored_path, sha, ds_id = save_raw_file_immutable(
                    raw_bytes,
                    uf.name,
                    config.paths.raw_dir,
                    max_upload_mb=config.max_upload_mb,
                )
                if ds_id not in st.session_state["loaded_datasets"]:
                    ds = read_dataset_file(
                        stored_path,
                        original_filename=uf.name,
                        file_sha256=sha,
                        dataset_id=ds_id,
                        ocr_enabled=config.ocr_enabled,
                        ocr_min_chars_per_page=config.ocr_min_chars_per_page,
                    )
                    analysis = analyze_dataset(ds)
                    st.session_state["loaded_datasets"][ds_id] = ds
                    st.session_state["analyses"][ds_id] = analysis
                    st.session_state["mappings"][ds_id] = analysis.detected_mapping
                    st.session_state["active_dataset_id"] = ds_id
                    st.success(f"Uploaded and archived `{uf.name}` ({ds_id}).")
            except FileReadError as exc:
                st.error(f"Failed to load `{uf.name}`: {exc}")
            except Exception as exc:
                st.error(f"Unexpected error reading `{uf.name}`: {exc}")

    datasets: dict[str, LoadedDataset] = st.session_state["loaded_datasets"]
    if not datasets:
        st.info("Upload files above to preview records and configure column mappings.")
        return

    st.divider()
    ds_ids = list(datasets.keys())
    labels = {k: f"{datasets[k].filename} ({datasets[k].file_format.upper()}, {len(datasets[k].records)} records)" for k in ds_ids}
    selected_id = st.selectbox(
        "Active dataset",
        options=ds_ids,
        format_func=lambda k: labels[k],
        index=ds_ids.index(st.session_state["active_dataset_id"])
        if st.session_state["active_dataset_id"] in ds_ids
        else 0,
    )
    st.session_state["active_dataset_id"] = selected_id
    ds = datasets[selected_id]

    # Sheet selector for multi-sheet Excel workbooks
    if ds.sheet_names and len(ds.sheet_names) > 1:
        chosen_sheet = st.selectbox(
            "Excel sheet",
            options=ds.sheet_names,
            index=ds.sheet_names.index(ds.selected_sheet)
            if ds.selected_sheet in ds.sheet_names
            else 0,
        )
        if chosen_sheet != ds.selected_sheet:
            ds = read_dataset_file(
                ds.stored_path,
                original_filename=ds.filename,
                file_sha256=ds.file_sha256,
                dataset_id=ds.dataset_id,
                sheet_name=chosen_sheet,
            )
            analysis = analyze_dataset(ds)
            st.session_state["loaded_datasets"][selected_id] = ds
            st.session_state["analyses"][selected_id] = analysis
            st.session_state["mappings"][selected_id] = analysis.detected_mapping

    m1, m2, m3, m4 = st.columns(4)
    m1.metric("Format", ds.file_format.upper())
    m2.metric("Records", len(ds.records))
    m3.metric("File Size", f"{ds.file_size_bytes / 1024:.1f} KB")
    m4.metric("SHA-256 (prefix)", ds.file_sha256[:12])

    for warn in ds.warnings:
        st.warning(warn)

    st.subheader("Data Preview")
    preview_df = ds.to_dataframe(max_rows=25)
    visible_cols = [c for c in preview_df.columns if not str(c).startswith("__")]
    st.dataframe(preview_df[visible_cols], use_container_width=True, hide_index=True)

    analysis = st.session_state["analyses"][selected_id]
    _render_mapping_editor(ds, analysis)


def _render_analysis(config: AppConfig) -> None:
    st.header("Dataset Analysis")
    datasets: dict[str, LoadedDataset] = st.session_state["loaded_datasets"]
    if not datasets:
        st.info("No dataset loaded yet. Go to **Dataset Upload** first.")
        return

    ds_ids = list(datasets.keys())
    selected_id = st.selectbox(
        "Dataset to inspect",
        options=ds_ids,
        format_func=lambda k: f"{datasets[k].filename} ({k})",
        index=ds_ids.index(st.session_state["active_dataset_id"])
        if st.session_state["active_dataset_id"] in ds_ids
        else 0,
    )
    report: DatasetAnalysisReport = st.session_state["analyses"][selected_id]

    c1, c2, c3, c4 = st.columns(4)
    c1.metric("Records", report.record_count)
    c2.metric("Columns", len(report.columns))
    c3.metric("Exact Duplicates", report.duplicate_exact_count)
    c4.metric("Malformed Records", report.malformed_record_count)

    if report.warnings:
        for w in report.warnings:
            st.warning(w)
    if report.inconsistent_formatting_flags:
        for flag in report.inconsistent_formatting_flags:
            st.info(flag)

    st.subheader("Missing Values by Column")
    if report.columns:
        miss_rows = [
            {
                "Column": col,
                "Missing Count": report.missing_values.get(col, 0),
                "Missing %": report.missing_pct.get(col, 0.0),
                "Mapping Confidence": (
                    f"{report.mapping_confidence.get(col, 0):.0%}"
                    if col in report.mapping_confidence
                    else "—"
                ),
            }
            for col in report.columns
        ]
        st.dataframe(pd.DataFrame(miss_rows), use_container_width=True, hide_index=True)

    st.subheader("Detected Metadata Samples")
    mc1, mc2, mc3, mc4 = st.columns(4)
    mc1.write("**Subjects:** " + (", ".join(report.possible_subjects) or "None detected"))
    mc2.write("**Chapters:** " + (", ".join(report.possible_chapters) or "None detected"))
    mc3.write("**Exams:** " + (", ".join(report.possible_exams) or "None detected"))
    mc4.write("**Difficulties:** " + (", ".join(report.possible_difficulties) or "None detected"))

    if report.malformed_records:
        with st.expander(f"Malformed / Unsupported Records ({report.malformed_record_count})"):
            st.json(report.malformed_records)

    with st.expander("Detected Column Mapping (JSON)"):
        st.json(report.detected_mapping.to_dict())


def _render_pipeline_page(config: AppConfig) -> None:
    st.header("Extraction, Purification & Verification")
    datasets: dict[str, LoadedDataset] = st.session_state["loaded_datasets"]
    if not datasets:
        st.info("Upload and analyze a dataset before running the pipeline.")
        return

    ds_ids = list(datasets.keys())
    selected_id = st.selectbox(
        "Dataset to process",
        options=ds_ids,
        format_func=lambda k: f"{datasets[k].filename} ({len(datasets[k].records)} records)",
        index=ds_ids.index(st.session_state["active_dataset_id"])
        if st.session_state["active_dataset_id"] in ds_ids
        else 0,
    )
    ds = datasets[selected_id]
    mapping: ColumnMapping = st.session_state["mappings"][selected_id]

    if not mapping.question:
        st.error(
            "No question column mapped! Open **Dataset Upload** and map the question text column."
        )
        return

    st.subheader("Pipeline Options")
    col1, col2 = st.columns(2)

    with col1:
        qwen_ready = config.qwen.is_configured
        use_qwen = st.checkbox(
            f"Run Qwen AI Purification ({config.qwen.model})",
            value=False,
            disabled=not qwen_ready,
        )
        if not qwen_ready:
            st.caption(
                "Qwen API is not configured (`QWEN_API_KEY` missing in `.env`). "
                "Deterministic extraction, normalization, schema validation, SymPy math checks, "
                "and duplicate detection remain fully available."
            )
        else:
            st.caption(
                "Privacy notice: Enabling Qwen sends question content to "
                f"`{config.qwen.base_url}`."
            )

        ver_ready = config.verifier.is_configured
        use_verifier = st.checkbox(
            f"Run Independent Blind-Solve Verifier ({config.verifier.model or 'unconfigured'})",
            value=False,
            disabled=not ver_ready,
        )
        if not ver_ready:
            st.caption("Optional: set `VERIFIER_API_BASE_URL`, `VERIFIER_API_KEY`, `VERIFIER_MODEL` in `.env`.")

    with col2:
        rights_choice = st.selectbox(
            "Default Rights Status (for rows without explicit rights metadata)",
            options=[r.value for r in RightsStatus],
            index=0,
            help=(
                "AI cannot clear rights. Leaving this UNKNOWN routes questions to Review Required "
                "until an authorized reviewer documents provenance."
            ),
        )
        rights_evidence = st.text_input(
            "Documented Rights Evidence / License Reference",
            value="",
            placeholder="e.g., Internal authored set #2026-04 / CC-BY-4.0 link",
        )

    with st.expander("Optional Fallback Metadata Defaults (only used when source field is blank)"):
        fc1, fc2, fc3 = st.columns(3)
        def_exam = fc1.text_input("Default exam (e.g., jee)", value="")
        def_class = fc2.text_input("Default class (e.g., 12)", value="")
        def_subject = fc3.text_input("Default subject (e.g., Physics)", value="")

    defaults = {
        k: v.strip()
        for k, v in {"exam": def_exam, "class": def_class, "subject": def_subject}.items()
        if v.strip()
    }

    if st.button("Run QBP Pipeline", type="primary"):
        prog = st.progress(0.0, text="Starting pipeline...")

        def _cb(msg: str, frac: float) -> None:
            prog.progress(frac, text=msg)

        qwen_provider = QwenProvider(config.qwen) if qwen_ready else None
        verifier_provider = VerifierProvider(config.verifier) if ver_ready else None

        run_summary = run_pipeline(
            ds,
            mapping,
            config,
            qwen_provider=qwen_provider,
            verifier_provider=verifier_provider,
            use_qwen=use_qwen,
            use_verifier=use_verifier,
            default_rights_status=RightsStatus(rights_choice),
            default_rights_evidence=rights_evidence.strip(),
            defaults=defaults,
            progress_callback=_cb,
        )
        st.session_state["last_run_summaries"].insert(0, run_summary)
        st.success(
            f"Completed `{run_summary.filename}`: "
            f"{run_summary.approved_for_staging} approved for staging, "
            f"{run_summary.review_required} review required, "
            f"{run_summary.rejected} rejected."
        )
        for err in run_summary.errors:
            st.warning(err)

    if st.session_state["last_run_summaries"]:
        latest = st.session_state["last_run_summaries"][0]
        st.divider()
        st.subheader(f"Latest Run: {latest.filename}")
        m1, m2, m3, m4 = st.columns(4)
        m1.metric("Extracted", latest.total_extracted)
        m2.metric("Approved", latest.approved_for_staging)
        m3.metric("Review Required", latest.review_required)
        m4.metric("Rejected", latest.rejected)

        rows = []
        for rec in latest.records:
            rows.append(
                {
                    "ID": rec.record_id,
                    "Source Row/Ref": rec.raw.source.row_number or rec.raw.source.page_number or rec.raw.source.item_ref,
                    "Question": (rec.purified.question if rec.purified else rec.raw.original_question)[:90],
                    "Type": rec.purified.type if rec.purified else "",
                    "Ans": rec.purified.correct_answer if rec.purified else "",
                    "Decision": rec.quality.category.value if rec.quality else "",
                    "Score": rec.quality.score if rec.quality else 0.0,
                    "Verified": rec.target_question.verified if rec.target_question else False,
                    "Dup": rec.verification.duplicate_status if rec.verification else "",
                    "Rights": rec.rights.status.value,
                }
            )
        st.dataframe(pd.DataFrame(rows), use_container_width=True, hide_index=True)


def _render_review_queue(config: AppConfig) -> None:
    st.header("Review Queue")
    st.caption(
        "Inspect original source records alongside purified candidates, verification checks, "
        "and rights documentation. Original source text is never overwritten."
    )

    records = load_all_categorized_records(config)
    if not records:
        st.info("No processed records available yet.")
        return

    filter_cat = st.selectbox(
        "Filter by category",
        options=[
            DecisionCategory.REVIEW_REQUIRED.value,
            DecisionCategory.REJECTED.value,
            DecisionCategory.APPROVED_FOR_STAGING.value,
            "ALL",
        ],
        index=0,
    )

    if filter_cat == "ALL":
        filtered = records
    else:
        filtered = [
            r for r in records if r.quality and r.quality.category.value == filter_cat
        ]

    st.caption(f"Showing {len(filtered)} of {len(records)} total record(s).")
    if not filtered:
        st.info(f"No records currently in `{filter_cat}`.")
        return

    rec_map = {r.record_id: r for r in filtered}
    selected_rid = st.selectbox(
        "Select question to inspect / review",
        options=list(rec_map.keys()),
        format_func=lambda rid: (
            f"{rid} · [{rec_map[rid].quality.category.value if rec_map[rid].quality else 'N/A'}] "
            f"{(rec_map[rid].purified.question if rec_map[rid].purified else rec_map[rid].raw.original_question)[:70]}"
        ),
    )
    rec: ProcessingRecord = rec_map[selected_rid]

    cat = rec.quality.category if rec.quality else None
    st.markdown(
        f"**Category:** {_status_badge(cat.value if cat else 'NONE', _decision_kind(cat))} &nbsp; "
        f"**Score:** `{rec.quality.score if rec.quality else 0:.1f}/100` (uncalibrated) &nbsp; "
        f"**Rights:** `{rec.rights.status.value}`",
        unsafe_allow_html=True,
    )

    src = rec.raw.source
    st.caption(
        f"Source: `{src.source_filename}` · Dataset: `{src.dataset_id}` · "
        f"Row: `{src.row_number}` · Page: `{src.page_number}` · Ref: `{src.item_ref}` · "
        f"Method: `{src.extraction_method}`"
        + (f" · OCR conf: `{src.ocr_confidence:.2f}`" if src.ocr_confidence is not None else "")
    )

    col_orig, col_curr = st.columns(2)
    with col_orig:
        st.subheader("Original Source (Immutable)")
        st.write(rec.raw.original_question or "_(empty)_")
        if rec.raw.original_options:
            st.markdown("**Original options:**")
            for idx, opt in enumerate(rec.raw.original_options):
                st.write(f"- {chr(65 + idx)}. {opt}")
        st.write(f"**Original answer:** `{rec.raw.original_answer or '(missing)'}`")
        st.write(f"**Original explanation:** {rec.raw.original_explanation or '_(missing)_'}")

    with col_curr:
        st.subheader("Purified / Current Candidate")
        d = rec.purified
        if d:
            if d.answer_is_ai_candidate:
                st.warning("Answer is an **AI-generated candidate** (not yet human-verified).")
            if d.explanation_is_ai_candidate:
                st.info("Explanation is an **AI-generated candidate**.")
            st.write(d.question or "_(empty)_")
            if d.options:
                st.markdown("**Options:**")
                for idx, opt in enumerate(d.options):
                    st.write(f"- {chr(65 + idx)}. {opt}")
            st.write(f"**Candidate answer:** `{d.correct_answer or '(unresolved)'}`")
            st.write(f"**Explanation:** {d.explanation or '_(missing)_'}")
            st.caption(
                f"Purification: `{d.purification_method}` · Model: `{d.model_used or 'none'}` · "
                f"Prompt: `{d.prompt_version or 'n/a'}`"
            )

    if rec.verification:
        with st.expander("Verification Checks & Flags", expanded=True):
            for chk in rec.verification.checks:
                kind = {
                    CheckStatus.PASS: "ok",
                    CheckStatus.WARN: "warn",
                    CheckStatus.FAIL: "err",
                    CheckStatus.SKIPPED: "muted",
                }[chk.status]
                st.markdown(
                    f"{_status_badge(chk.status.value, kind)} **`{chk.category}/{chk.name}`** — {chk.message}",
                    unsafe_allow_html=True,
                )

    st.divider()
    st.subheader("Reviewer Action & Edits")
    with st.form(f"review_form_{rec.record_id}"):
        d = rec.purified
        ed_question = st.text_area(
            "Question text",
            value=d.question if d else rec.raw.original_question,
            height=90,
        )
        ed_options_text = st.text_area(
            "Options (one per line; leave empty for non-MCQ types)",
            value="\n".join(d.options if d else rec.raw.original_options),
            height=100,
        )
        r1, r2, r3 = st.columns(3)
        ed_answer = r1.text_input("Correct Answer", value=d.correct_answer if d else "")
        ed_type = r2.text_input("Question Type", value=d.type if d else "MCQ_SINGLE")
        ed_diff = r3.text_input("Difficulty", value=d.difficulty if d else "")

        r4, r5, r6, r7 = st.columns(4)
        ed_exam = r4.text_input("Exam", value=d.exam if d else "")
        ed_class = r5.text_input("Class", value=d.class_level if d else "")
        ed_subject = r6.text_input("Subject", value=d.subject if d else "")
        ed_topic = r7.text_input("Topic", value=d.topic if d else "")

        ed_explanation = st.text_area(
            "Explanation",
            value=d.explanation if d else rec.raw.original_explanation,
            height=90,
        )

        rr1, rr2 = st.columns(2)
        ed_rights_status = rr1.selectbox(
            "Rights Status",
            options=[r.value for r in RightsStatus],
            index=[r.value for r in RightsStatus].index(rec.rights.status.value),
        )
        ed_rights_evidence = rr2.text_input(
            "Rights Evidence / License Ref",
            value=rec.rights.evidence,
        )

        ra1, ra2 = st.columns(2)
        reviewer_name = ra1.text_input("Reviewer ID", value="local_reviewer")
        review_notes = ra2.text_input("Review Notes", value="")

        btn_col1, btn_col2, btn_col3 = st.columns(3)
        approve_btn = btn_col1.form_submit_button("Approve for Staging", type="primary")
        keep_review_btn = btn_col2.form_submit_button("Save Edits (Keep in Review)")
        reject_btn = btn_col3.form_submit_button("Reject")

        if approve_btn or keep_review_btn or reject_btn:
            chosen = (
                DecisionCategory.APPROVED_FOR_STAGING
                if approve_btn
                else DecisionCategory.REJECTED
                if reject_btn
                else DecisionCategory.REVIEW_REQUIRED
            )
            updates = {
                "question": ed_question,
                "options": [ln.strip() for ln in ed_options_text.splitlines() if ln.strip()],
                "correctAnswer": ed_answer,
                "type": ed_type,
                "difficulty": ed_diff,
                "exam": ed_exam,
                "class": ed_class,
                "subject": ed_subject,
                "topic": ed_topic,
                "explanation": ed_explanation,
            }
            try:
                apply_review_action(
                    rec,
                    config,
                    decision=chosen,
                    reviewer=reviewer_name.strip() or "local_reviewer",
                    notes=review_notes,
                    updates=updates,
                    rights_status=RightsStatus(ed_rights_status),
                    rights_evidence=ed_rights_evidence,
                )
                st.success(f"Saved decision `{chosen.value}` for `{rec.record_id}`.")
                st.rerun()
            except ReviewActionError as exc:
                st.error(str(exc))

    with st.expander("Audit Log & Traceability"):
        st.json([evt.model_dump(mode="json") for evt in rec.audit_log])


def _render_export_center(config: AppConfig) -> None:
    st.header("Export Center")
    st.caption(
        "Export-only: validates every question against the strict target Firebase schema "
        "before download/write. No data is uploaded to Firebase."
    )

    records = load_all_categorized_records(config)
    if not records:
        st.info("No processed records available to export yet.")
        return

    approved = [
        r for r in records if r.quality and r.quality.category == DecisionCategory.APPROVED_FOR_STAGING
    ]
    review = [
        r for r in records if r.quality and r.quality.category == DecisionCategory.REVIEW_REQUIRED
    ]
    rejected = [
        r for r in records if r.quality and r.quality.category == DecisionCategory.REJECTED
    ]

    c1, c2, c3 = st.columns(3)
    c1.metric("Approved for Staging", len(approved))
    c2.metric("Review Required", len(review))
    c3.metric("Rejected", len(rejected))

    subset_label = st.selectbox(
        "Subset to export",
        options=[
            "Approved for staging (Firebase-compatible JSON/JSONL)",
            "Review required (internal full records)",
            "Rejected (internal full records)",
            "Complete processing & provenance report",
        ],
    )
    fmt = st.radio("Format", options=["JSON", "JSONL"], horizontal=True)
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")

    if subset_label.startswith("Approved"):
        bundle = (
            build_firebase_json_export(approved)
            if fmt == "JSON"
            else build_firebase_jsonl_export(approved)
        )
        st.markdown(
            f"Schema valid: {_status_badge('VALID' if bundle.schema_valid else 'INVALID', 'ok' if bundle.schema_valid else 'err')} "
            f"· Exported: **{bundle.exported_count}** · Skipped: **{bundle.skipped_count}**",
            unsafe_allow_html=True,
        )
        if bundle.skipped_reasons:
            with st.expander("Skipped records"):
                st.json(bundle.skipped_reasons)
        ext = fmt.lower()
        fname = f"qbp_approved_staging_{ts}.{ext}"
        st.download_button(
            f"Download {fname}",
            data=bundle.content.encode("utf-8"),
            file_name=fname,
            mime="application/json" if fmt == "JSON" else "application/x-ndjson",
        )
        if st.button("Also save copy to local reports/ folder"):
            out = write_export_file(bundle, config.paths.reports_dir / fname)
            st.success(f"Saved to `{out}`.")
        with st.expander("Preview export payload", expanded=True):
            st.code(bundle.content[:8000] or "(empty)", language="json")

    elif subset_label.startswith("Review") or subset_label.startswith("Rejected"):
        target_list = review if subset_label.startswith("Review") else rejected
        slug = "review_required" if subset_label.startswith("Review") else "rejected"
        payload = build_internal_records_export(target_list, as_jsonl=(fmt == "JSONL"))
        fname = f"qbp_{slug}_{ts}.{fmt.lower()}"
        st.download_button(
            f"Download {fname}",
            data=payload.encode("utf-8"),
            file_name=fname,
            mime="application/json" if fmt == "JSON" else "application/x-ndjson",
        )
        with st.expander("Preview payload"):
            st.code(payload[:8000] or "(empty)", language="json")

    else:
        report = build_processing_report(records)
        content = json.dumps(report, indent=2, ensure_ascii=False)
        fname = f"qbp_processing_report_{ts}.json"
        st.download_button(
            f"Download {fname}",
            data=content.encode("utf-8"),
            file_name=fname,
            mime="application/json",
        )
        if st.button("Save report to local reports/ folder"):
            out = write_processing_report(report, config.paths.reports_dir / fname)
            st.success(f"Saved report to `{out}`.")
        with st.expander("Preview report", expanded=True):
            st.json(report)


def _render_settings(config: AppConfig) -> None:
    st.header("Settings, Providers & Target Schema")
    st.warning(
        "Important privacy note: Local file storage keeps raw and processed datasets on your computer. "
        "However, enabling API-based AI providers (Qwen or Verifier) transmits the relevant question "
        "content to the configured remote endpoint."
    )

    c1, c2 = st.columns(2)
    with c1:
        st.subheader("Primary Provider (Qwen)")
        st.json(config.qwen.masked_summary())
        st.caption(f"Purifier prompt version: `{PROMPT_VERSION}`")
    with c2:
        st.subheader("Independent Verifier")
        st.json(config.verifier.masked_summary())

    st.subheader("Configurable Schema Enum Assumptions")
    st.caption(
        "Only `MCQ_SINGLE` (`type`), `Moderate` (`difficulty`), `12` (`class`), `jee` (`exam`), "
        "and `Physics` (`subject`) appeared in the provided target example document. "
        "All other enum values are configurable via `.env`."
    )
    st.json(
        {
            "confirmed_question_types": config.schema.confirmed_question_types,
            "extended_question_types": config.schema.extended_question_types,
            "allowed_difficulties": config.schema.allowed_difficulties,
            "allowed_exams": config.schema.allowed_exams,
            "allowed_classes": config.schema.allowed_classes,
            "allowed_subjects": config.schema.allowed_subjects,
        }
    )

    st.subheader("Strict Target JSON Schema (`schemas/question_schema.json`)")
    st.json(load_question_json_schema())


def main() -> None:
    config = _get_config_and_logger()
    _init_state()
    page = _render_sidebar(config)

    if page == "Dashboard":
        _render_dashboard(config)
    elif page == "Dataset Upload":
        _render_upload(config)
    elif page == "Dataset Analysis":
        _render_analysis(config)
    elif page == "Extraction & Purification":
        _render_pipeline_page(config)
    elif page == "Review Queue":
        _render_review_queue(config)
    elif page == "Export Center":
        _render_export_center(config)
    elif page == "Settings & Schema":
        _render_settings(config)


if __name__ == "__main__":
    main()
