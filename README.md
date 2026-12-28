# QBP — Question Bank Purifier

QBP is a local-first, verification-first, export-only educational question-bank processing system built in Python and Streamlit. It ingests heterogeneous raw datasets (CSV, XLSX, JSON, JSONL, PDF, DOCX, TXT), analyzes their structure, extracts traceable records, optionally purifies/classifies them via Qwen, runs multi-layer verification (structural, SymPy math, MCQ, duplicate, optional independent blind-solve, and rights/provenance), routes uncertain items to human review, and exports strict Firebase-compatible JSON/JSONL files.

QBP does **not** connect or write to Firebase and requires **no Firebase credentials**.

## Privacy Notice

All uploaded files, intermediate datasets, logs, audit trails, and exports remain on your local machine inside the QBP directory. **Local file storage does not mean AI inference is local.** When you enable API-based AI processing (Qwen or the optional independent verifier), the relevant question text and options are sent to your configured API endpoint. When API credentials are not configured, QBP still runs fully in deterministic mode (ingestion, analysis, extraction, normalization, schema validation, SymPy checks, duplicate detection, review, and export).

## Target Schema & Documented Assumptions

This repository did not contain an existing Firebase schema or production validator code. The strict target schema (`schemas/question_schema.json` and `FirebaseQuestion` in `schemas/question_schema.py`) enforces the exact 11 fields from the provided target example (`additionalProperties: false`):

```json
{
  "questions": [
    {
      "exam": "jee",
      "class": "12",
      "subject": "Physics",
      "topic": "Electrostatics",
      "difficulty": "Moderate",
      "type": "MCQ_SINGLE",
      "question": "...",
      "options": ["...", "...", "...", "..."],
      "correctAnswer": "A",
      "explanation": "...",
      "verified": true
    }
  ]
}
```

### Undocumented Enum Values & Schema Notes

Because only one example question was provided:
- **Confirmed values:** `type="MCQ_SINGLE"`, `difficulty="Moderate"`, `exam="jee"`, `class="12"`, `subject="Physics"`.
- **Configurable assumptions (via `.env`):**
  - `QBP_EXTENDED_QUESTION_TYPES` (`MCQ_MULTI`, `NUMERICAL`, `TRUE_FALSE`, `SUBJECTIVE`, `ASSERTION_REASON`) — flagged with a verification warning (`WARN`) and sent to review until confirmed against production. QBP never invents fake options for non-MCQ questions.
  - `QBP_ALLOWED_DIFFICULTIES` (`Easy`, `Moderate`, `Hard`) — difficulty calibration is always kept `false` (uncalibrated) unless real student-performance data exists.
- **System/provenance fields** (record IDs, timestamps, SHA-256 hashes, source row/page references, rights status/evidence, AI candidate flags, model names, prompt versions, token usage, verification checks, audit logs, and zero-initialized stats) are stored in the internal `ProcessingRecord` envelope and companion processing report (`exporters/report_exporter.py`) — never injected into the strict 11-field Firebase question objects.

## Project Structure

```text
Pi-QBP/
├── app.py                   # Streamlit dashboard UI
├── config.py                # Env config, storage paths, secret-redacting logging
├── requirements.txt
├── .env.example
├── data/                    # Local immutable raw & stage-separated records
│   ├── raw/
│   ├── extracted/
│   ├── purified/
│   ├── verified/
│   ├── approved_for_staging/
│   ├── review_required/
│   ├── rejected/
│   └── audit/
├── engines/
│   ├── file_reader.py       # CSV, XLSX, JSON, JSONL, TXT, PDF, DOCX + optional OCR
│   ├── dataset_analyzer.py  # Structure, missingness, duplicates, column detection
│   ├── extractor.py         # Provenance-preserving question extraction
│   ├── normalizer.py        # Deterministic text/option/answer normalization
│   ├── qwen_purifier.py     # Qwen classification & candidate completion
│   ├── math_checker.py      # Safe SymPy numeric & option-equivalence checks
│   ├── duplicate_detector.py# SHA-256 exact & RapidFuzz near/variant detection
│   ├── verifier.py          # 6-layer verification engine
│   ├── quality_engine.py    # Critical-failure-first quality decision gate
│   └── pipeline.py          # Stage orchestration with per-question fault isolation
├── schemas/
│   ├── question_schema.json # Strict Draft 2020-12 JSON Schema
│   └── question_schema.py   # Pydantic models & validators
├── providers/
│   ├── base_provider.py     # Adapter interface, rate limiter, syntactic JSON repair
│   ├── qwen_provider.py     # OpenAI-compatible Qwen adapter
│   └── verifier_provider.py # Independent blind-solve verifier adapter
├── review/
│   └── review_manager.py    # Human review edits, rights gate & audit logging
├── exporters/
│   ├── json_exporter.py     # Deterministic UTF-8 Firebase JSON/JSONL exporter
│   └── report_exporter.py   # Companion provenance & audit report exporter
├── reports/
├── logs/
└── tests/
```

## Setup & Usage

1. Install dependencies:
   ```bash
   python3 -m pip install -r requirements.txt
   ```
2. (Optional) Configure AI providers:
   ```bash
   cp .env.example .env
   # Edit .env with QWEN_API_BASE_URL, QWEN_API_KEY, QWEN_MODEL
   # Optionally add VERIFIER_API_BASE_URL, VERIFIER_API_KEY, VERIFIER_MODEL
   ```
3. (Optional) For scanned PDFs, install `pytesseract`, `pillow`, and system `tesseract-ocr`, then set `QBP_OCR_ENABLED=true`.
4. Launch the dashboard:
   ```bash
   streamlit run app.py
   ```
5. Run the test suite:
   ```bash
   pytest -v
   ```

## Quality Decision Gates

- **APPROVED_FOR_STAGING:** Passed all structural, MCQ, math (if applicable), duplicate, academic, and documented rights checks with no critical failures or unresolved warnings. Does not auto-publish to Firebase.
- **REVIEW_REQUIRED:** Missing metadata, AI-generated candidate answer/explanation, uncertain classification, near-duplicate/variant, extended unconfirmed question type, low OCR confidence, suspected error, or unverified/missing rights evidence.
- **REJECTED:** Empty/unrecoverable question extraction, prohibited rights status, or unrecoverable pipeline state.

A numerical quality score **never** overrides a critical failure or rights block.

## Deploy to Vercel (Hobby Plan)

This repository includes [vercel.json](vercel.json), [api/index.js](api/index.js), and [.vercelignore](.vercelignore) for deploying the Node.js Express backend + `public/` static frontend on Vercel Hobby:

1. Push `main` to GitHub (`Algothix/Pi-QBP`).
2. Import the repository in **Vercel Dashboard → Add New → Project** (Framework Preset: **Other**; `vercel.json` sets `outputDirectory: "public"` and rewrites `/api/*` to `api/index.js`).
3. Optional: add environment variables in **Settings → Environment Variables**:
   - `QWEN_API_BASE_URL`, `QWEN_API_KEY`, `QWEN_MODEL`
   - `VERIFIER_API_BASE_URL`, `VERIFIER_API_KEY`, `VERIFIER_MODEL`
4. Deploy.

### Vercel Hobby Plan Caveats

- **Ephemeral `/tmp` storage:** On Vercel (`VERCEL=1`), writable runtime directories (`data/`, `reports/`, `logs/`) automatically redirect to `/tmp/pi-qbp`. Data may reset on cold starts or across serverless instances — always download your JSON/JSONL exports and processing reports after processing.
- **4.5 MB request payload cap:** Default upload limit automatically adjusts to `4 MB` on Vercel (`50 MB` locally).
- **Execution timeout:** `vercel.json` sets `maxDuration: 60` for `api/index.js`. For very large datasets with AI purification enabled, split files into smaller batches.

