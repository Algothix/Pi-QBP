"""Immutable raw file reading for CSV, XLSX, JSON, JSONL, TXT, PDF, and DOCX."""

from __future__ import annotations

import hashlib
import io
import json
import logging
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pandas as pd

from config import SUPPORTED_EXTENSIONS

logger = logging.getLogger("qbp.file_reader")


class FileReadError(Exception):
    """Raised when an input file cannot be safely validated or parsed."""


@dataclass
class LoadedDataset:
    """In-memory representation of a validated source file."""

    dataset_id: str
    filename: str
    stored_path: Path
    file_sha256: str
    file_size_bytes: int
    file_format: str
    records: list[dict[str, Any]] = field(default_factory=list)
    columns: list[str] = field(default_factory=list)
    sheet_names: list[str] = field(default_factory=list)
    selected_sheet: str | None = None
    is_unstructured: bool = False
    warnings: list[str] = field(default_factory=list)
    malformed_lines: list[dict[str, Any]] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dataframe(self, max_rows: int | None = None) -> pd.DataFrame:
        rows = self.records[:max_rows] if max_rows is not None else self.records
        if not rows:
            return pd.DataFrame(columns=self.columns)
        return pd.DataFrame(rows)


def compute_sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def compute_file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def sanitize_filename(filename: str) -> str:
    name = Path(filename).name
    name = re.sub(r"[^A-Za-z0-9._\- ]+", "_", name).strip()
    return name or "uploaded_dataset"


def save_raw_file_immutable(
    data: bytes,
    filename: str,
    raw_dir: Path,
    max_upload_mb: int = 50,
) -> tuple[Path, str, str]:
    """Save uploaded bytes without ever overwriting an existing raw file.

    Returns `(stored_path, file_sha256, dataset_id)`.
    """
    if not data:
        raise FileReadError("Uploaded file is empty.")

    max_bytes = max_upload_mb * 1024 * 1024
    if len(data) > max_bytes:
        raise FileReadError(
            f"File size ({len(data) / (1024 * 1024):.1f} MB) exceeds maximum limit ({max_upload_mb} MB)."
        )

    safe_name = sanitize_filename(filename)
    ext = Path(safe_name).suffix.lower()
    if ext not in SUPPORTED_EXTENSIONS:
        raise FileReadError(
            f"Unsupported file format '{ext or 'none'}'. Supported: {', '.join(SUPPORTED_EXTENSIONS)}"
        )

    raw_dir.mkdir(parents=True, exist_ok=True)
    sha256 = compute_sha256(data)
    dataset_id = f"ds_{sha256[:12]}"
    stem = Path(safe_name).stem
    stored_path = raw_dir / f"{dataset_id}_{stem}{ext}"

    if stored_path.exists():
        logger.info("Raw file already archived immutably at %s", stored_path.name)
    else:
        with stored_path.open("xb") as fh:
            fh.write(data)
        logger.info("Archived immutable raw file %s (%d bytes)", stored_path.name, len(data))

    return stored_path, sha256, dataset_id


def _decode_text_bytes(data: bytes) -> tuple[str, list[str]]:
    warnings: list[str] = []
    for encoding in ("utf-8-sig", "utf-8", "cp1252", "latin-1"):
        try:
            text = data.decode(encoding)
            if encoding not in ("utf-8-sig", "utf-8"):
                warnings.append(f"Decoded using fallback encoding '{encoding}'.")
            return text, warnings
        except UnicodeDecodeError:
            continue
    warnings.append("Decoded using utf-8 with replacement characters.")
    return data.decode("utf-8", errors="replace"), warnings


def _normalize_cell_value(val: Any) -> Any:
    if val is None:
        return None
    try:
        if pd.isna(val):
            return None
    except (TypeError, ValueError):
        pass
    if isinstance(val, (int, float, bool, list, dict)):
        return val
    return str(val)


def _read_csv(path: Path) -> tuple[list[dict[str, Any]], list[str], list[str], list[dict[str, Any]]]:
    data = path.read_bytes()
    text, warnings = _decode_text_bytes(data)
    if not text.strip():
        raise FileReadError("CSV file contains no data.")
    try:
        df = pd.read_csv(io.StringIO(text), dtype=object, keep_default_na=True)
    except Exception as exc:
        raise FileReadError(f"Failed to parse CSV file: {exc}") from exc

    columns = [str(c).strip() for c in df.columns]
    df.columns = columns
    records: list[dict[str, Any]] = []
    for idx, row in df.iterrows():
        rec = {col: _normalize_cell_value(row[col]) for col in columns}
        rec["__source_row__"] = int(idx) + 2  # 1-indexed header + row
        records.append(rec)
    return records, columns, warnings, []


def _read_excel(
    path: Path, sheet_name: str | None = None
) -> tuple[list[dict[str, Any]], list[str], list[str], list[str], str | None]:
    warnings: list[str] = []
    try:
        excel = pd.ExcelFile(path, engine="openpyxl" if path.suffix.lower() == ".xlsx" else None)
    except Exception as exc:
        raise FileReadError(f"Failed to open Excel workbook: {exc}") from exc

    sheet_names = list(excel.sheet_names)
    if not sheet_names:
        raise FileReadError("Excel workbook contains no sheets.")

    chosen = sheet_name if sheet_name in sheet_names else sheet_names[0]
    if sheet_name and sheet_name not in sheet_names:
        warnings.append(f"Requested sheet '{sheet_name}' not found; loaded '{chosen}'.")

    try:
        df = pd.read_excel(excel, sheet_name=chosen, dtype=object, keep_default_na=True)
    except Exception as exc:
        raise FileReadError(f"Failed to read Excel sheet '{chosen}': {exc}") from exc

    columns = [str(c).strip() for c in df.columns]
    df.columns = columns
    records: list[dict[str, Any]] = []
    for idx, row in df.iterrows():
        rec = {col: _normalize_cell_value(row[col]) for col in columns}
        rec["__source_row__"] = int(idx) + 2
        rec["__sheet_name__"] = chosen
        records.append(rec)
    return records, columns, warnings, sheet_names, chosen


def _extract_json_records(payload: Any) -> tuple[list[Any], list[str]]:
    warnings: list[str] = []
    if isinstance(payload, list):
        return payload, warnings
    if isinstance(payload, dict):
        for key in ("questions", "data", "items", "records", "results"):
            if key in payload and isinstance(payload[key], list):
                if key != "questions":
                    warnings.append(f"Detected record array under top-level key '{key}'.")
                return payload[key], warnings
        # Single question object
        return [payload], ["JSON root is a single object; treated as a 1-record dataset."]
    raise FileReadError("JSON root must be an object or array of question objects.")


def _read_json(path: Path) -> tuple[list[dict[str, Any]], list[str], list[str], list[dict[str, Any]]]:
    data = path.read_bytes()
    text, warnings = _decode_text_bytes(data)
    if not text.strip():
        raise FileReadError("JSON file is empty.")
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as exc:
        raise FileReadError(f"Malformed JSON at line {exc.lineno}, column {exc.colno}: {exc.msg}") from exc

    items, extra_warnings = _extract_json_records(payload)
    warnings.extend(extra_warnings)
    records: list[dict[str, Any]] = []
    malformed: list[dict[str, Any]] = []
    col_order: list[str] = []

    for idx, item in enumerate(items):
        if isinstance(item, dict):
            rec = dict(item)
            rec["__item_ref__"] = f"item[{idx}]"
            for k in item.keys():
                ks = str(k)
                if ks not in col_order:
                    col_order.append(ks)
            records.append(rec)
        else:
            malformed.append({"index": idx, "reason": f"Expected object, got {type(item).__name__}", "raw": str(item)[:200]})
            warnings.append(f"Skipped non-object JSON item at index {idx}.")

    return records, col_order, warnings, malformed


def _read_jsonl(path: Path) -> tuple[list[dict[str, Any]], list[str], list[str], list[dict[str, Any]]]:
    data = path.read_bytes()
    text, warnings = _decode_text_bytes(data)
    if not text.strip():
        raise FileReadError("JSONL file is empty.")

    records: list[dict[str, Any]] = []
    malformed: list[dict[str, Any]] = []
    col_order: list[str] = []

    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        stripped = raw_line.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError as exc:
            malformed.append(
                {
                    "line": line_no,
                    "reason": f"JSONDecodeError: {exc.msg}",
                    "raw": stripped[:200],
                }
            )
            continue
        if not isinstance(obj, dict):
            malformed.append(
                {
                    "line": line_no,
                    "reason": f"Expected JSON object, got {type(obj).__name__}",
                    "raw": stripped[:200],
                }
            )
            continue
        rec = dict(obj)
        rec["__source_row__"] = line_no
        rec["__item_ref__"] = f"line:{line_no}"
        for k in obj.keys():
            ks = str(k)
            if ks not in col_order:
                col_order.append(ks)
        records.append(rec)

    if malformed:
        warnings.append(f"Found {len(malformed)} malformed line(s) in JSONL file.")
    return records, col_order, warnings, malformed


_QUESTION_START_RE = re.compile(
    r"^\s*(?:Q(?:uestion)?\s*\.?\s*(\d+)|(\d{1,4})\s*[.):])\s+(.*\S)\s*$",
    re.IGNORECASE,
)
_OPTION_LINE_RE = re.compile(
    r"^\s*(?:\(([A-Fa-f])\)|([A-Fa-f])[.):])\s+(.*\S)\s*$"
)
_ANSWER_LINE_RE = re.compile(
    r"^\s*(?:Ans(?:wer)?|Correct\s*Answer|Key)\s*[:=\-]\s*(.*\S)\s*$",
    re.IGNORECASE,
)
_EXPLANATION_LINE_RE = re.compile(
    r"^\s*(?:Exp(?:lanation)?|Sol(?:ution)?|Rationale)\s*[:=\-]\s*(.*\S)\s*$",
    re.IGNORECASE,
)


def parse_unstructured_blocks(
    blocks: list[dict[str, Any]],
    extraction_method: str,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Parse question blocks from PDF/DOCX/TXT lines while retaining page/item provenance."""
    warnings: list[str] = []
    parsed_questions: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    active_field: str | None = None

    def _flush() -> None:
        nonlocal current, active_field
        if current and current.get("question", "").strip():
            current["question"] = current["question"].strip()
            if current.get("explanation"):
                current["explanation"] = current["explanation"].strip()
            current["options"] = [opt.strip() for opt in current.get("options", []) if opt.strip()]
            parsed_questions.append(current)
        current = None
        active_field = None

    for block in blocks:
        text_chunk = str(block.get("text", "") or "")
        page_num = block.get("page_number")
        item_ref = block.get("item_ref")
        ocr_conf = block.get("ocr_confidence")

        for raw_line in text_chunk.splitlines():
            line = raw_line.strip()
            if not line:
                continue

            q_match = _QUESTION_START_RE.match(line)
            if q_match:
                _flush()
                q_num = q_match.group(1) or q_match.group(2)
                current = {
                    "question": q_match.group(3),
                    "options": [],
                    "correctAnswer": "",
                    "explanation": "",
                    "__page_number__": page_num,
                    "__item_ref__": item_ref or f"q:{q_num}",
                    "__extraction_method__": extraction_method,
                    "__ocr_confidence__": ocr_conf,
                }
                active_field = "question"
                continue

            if current is None:
                # Start an implicit block if no numbering prefix is found
                current = {
                    "question": line,
                    "options": [],
                    "correctAnswer": "",
                    "explanation": "",
                    "__page_number__": page_num,
                    "__item_ref__": item_ref or f"block:{len(parsed_questions) + 1}",
                    "__extraction_method__": extraction_method,
                    "__ocr_confidence__": ocr_conf,
                }
                active_field = "question"
                continue

            ans_match = _ANSWER_LINE_RE.match(line)
            if ans_match:
                current["correctAnswer"] = ans_match.group(1).strip()
                active_field = "answer"
                continue

            exp_match = _EXPLANATION_LINE_RE.match(line)
            if exp_match:
                val = exp_match.group(1).strip()
                current["explanation"] = f"{current['explanation']} {val}".strip()
                active_field = "explanation"
                continue

            opt_match = _OPTION_LINE_RE.match(line)
            if opt_match:
                current["options"].append(opt_match.group(3).strip())
                active_field = "option"
                continue

            # Continuation line
            if active_field == "explanation":
                current["explanation"] = f"{current['explanation']} {line}".strip()
            elif active_field == "option" and current["options"]:
                current["options"][-1] = f"{current['options'][-1]} {line}".strip()
            elif active_field == "question":
                current["question"] = f"{current['question']} {line}".strip()
            else:
                current["explanation"] = f"{current['explanation']} {line}".strip()

    _flush()

    if not parsed_questions:
        warnings.append("No structured question blocks could be parsed from text.")
    return parsed_questions, warnings


def _read_txt(path: Path) -> tuple[list[dict[str, Any]], list[str], list[str], dict[str, Any]]:
    data = path.read_bytes()
    text, warnings = _decode_text_bytes(data)
    if not text.strip():
        raise FileReadError("TXT file is empty.")
    records, parse_warnings = parse_unstructured_blocks(
        [{"text": text, "page_number": None, "item_ref": "txt:1"}],
        extraction_method="text",
    )
    warnings.extend(parse_warnings)
    cols = ["question", "options", "correctAnswer", "explanation"]
    return records, cols, warnings, {"char_count": len(text)}


def _try_ocr_page(page: Any) -> tuple[str, float | None, str | None]:
    """Attempt optional OCR via pytesseract + Pillow. Fails gracefully if unavailable."""
    try:
        import pytesseract
        from PIL import Image
    except ImportError:
        return "", None, "OCR libraries (pytesseract/pillow) are not installed."

    try:
        pix = page.get_pixmap(dpi=200)
        img = Image.open(io.BytesIO(pix.tobytes("png")))
        data = pytesseract.image_to_data(img, output_type=pytesseract.Output.DICT)
        words: list[str] = []
        confidences: list[float] = []
        for txt, conf in zip(data.get("text", []), data.get("conf", [])):
            token = str(txt).strip()
            if token:
                words.append(token)
            try:
                c_val = float(conf)
                if c_val >= 0:
                    confidences.append(c_val / 100.0)
            except (TypeError, ValueError):
                pass
        avg_conf = round(sum(confidences) / len(confidences), 4) if confidences else None
        return " ".join(words), avg_conf, None
    except Exception as exc:
        return "", None, f"OCR execution failed: {exc}"


def _read_pdf(
    path: Path,
    ocr_enabled: bool = False,
    ocr_min_chars_per_page: int = 40,
) -> tuple[list[dict[str, Any]], list[str], list[str], dict[str, Any]]:
    try:
        import pymupdf
    except ImportError as exc:
        raise FileReadError("PyMuPDF (pymupdf) is required for PDF extraction.") from exc

    warnings: list[str] = []
    blocks: list[dict[str, Any]] = []
    ocr_pages = 0
    low_text_pages = 0

    try:
        doc = pymupdf.open(path)
    except Exception as exc:
        raise FileReadError(f"Failed to open PDF file: {exc}") from exc

    page_count = len(doc)
    if page_count == 0:
        doc.close()
        raise FileReadError("PDF file contains no pages.")

    try:
        for page_index in range(page_count):
            page = doc[page_index]
            page_num = page_index + 1
            text = (page.get_text("text") or "").strip()
            ocr_conf: float | None = None
            method = "pdf_text"

            if len(text) < ocr_min_chars_per_page:
                low_text_pages += 1
                if ocr_enabled:
                    ocr_text, ocr_conf, ocr_err = _try_ocr_page(page)
                    if ocr_err:
                        warnings.append(f"Page {page_num}: {ocr_err}")
                    elif ocr_text.strip():
                        text = ocr_text.strip()
                        method = "pdf_ocr"
                        ocr_pages += 1
                        if ocr_conf is not None and ocr_conf < 0.75:
                            warnings.append(
                                f"Page {page_num}: low OCR confidence ({ocr_conf:.2f}); manual review required."
                            )
                else:
                    warnings.append(
                        f"Page {page_num}: very little embedded text ({len(text)} chars). "
                        "Enable OCR (QBP_OCR_ENABLED=true with pytesseract + tesseract) for scanned PDFs."
                    )

            if text:
                blocks.append(
                    {
                        "text": text,
                        "page_number": page_num,
                        "item_ref": f"page:{page_num}",
                        "ocr_confidence": ocr_conf,
                        "method": method,
                    }
                )
    finally:
        doc.close()

    if not blocks:
        warnings.append("No text could be extracted from any page in this PDF.")
        return [], ["question", "options", "correctAnswer", "explanation"], warnings, {
            "page_count": page_count,
            "ocr_pages": ocr_pages,
            "low_text_pages": low_text_pages,
        }

    records: list[dict[str, Any]] = []
    for block in blocks:
        parsed, parse_warnings = parse_unstructured_blocks(
            [block], extraction_method=block["method"]
        )
        records.extend(parsed)
        warnings.extend(parse_warnings)

    cols = ["question", "options", "correctAnswer", "explanation"]
    meta = {
        "page_count": page_count,
        "ocr_pages": ocr_pages,
        "low_text_pages": low_text_pages,
    }
    return records, cols, warnings, meta


def _read_docx(path: Path) -> tuple[list[dict[str, Any]], list[str], list[str], dict[str, Any]]:
    try:
        from docx import Document
    except ImportError as exc:
        raise FileReadError("python-docx is required for DOCX extraction.") from exc

    warnings: list[str] = []
    try:
        doc = Document(path)
    except Exception as exc:
        raise FileReadError(f"Failed to open DOCX file: {exc}") from exc

    blocks: list[dict[str, Any]] = []
    para_count = 0
    for idx, para in enumerate(doc.paragraphs, start=1):
        txt = para.text.strip()
        if txt:
            para_count += 1
            blocks.append({"text": txt, "page_number": None, "item_ref": f"para:{idx}"})

    # If document stores questions in tables, extract table rows directly
    table_records: list[dict[str, Any]] = []
    table_cols: list[str] = []
    for t_idx, table in enumerate(doc.tables, start=1):
        rows = [[cell.text.strip() for cell in row.cells] for row in table.rows]
        if len(rows) >= 2 and len(rows[0]) >= 2:
            headers = [h or f"col_{i+1}" for i, h in enumerate(rows[0])]
            for h in headers:
                if h not in table_cols:
                    table_cols.append(h)
            for r_idx, row_vals in enumerate(rows[1:], start=2):
                rec = {
                    headers[i]: (row_vals[i] if i < len(row_vals) else None)
                    for i in range(len(headers))
                }
                rec["__item_ref__"] = f"table:{t_idx}:row:{r_idx}"
                rec["__extraction_method__"] = "docx_table"
                table_records.append(rec)

    para_records: list[dict[str, Any]] = []
    if blocks:
        # Join paragraphs preserving line breaks for multi-line question parsing
        combined_text = "\n".join(b["text"] for b in blocks)
        para_records, parse_warnings = parse_unstructured_blocks(
            [{"text": combined_text, "page_number": None, "item_ref": "docx:body"}],
            extraction_method="docx_text",
        )
        warnings.extend(parse_warnings)

    if table_records and not para_records:
        return table_records, table_cols, warnings, {
            "paragraphs": para_count,
            "tables": len(doc.tables),
            "mode": "table",
        }
    if table_records and para_records:
        warnings.append(
            f"DOCX contains both body text ({len(para_records)} parsed items) and "
            f"table rows ({len(table_records)} rows); body items loaded by default."
        )

    cols = ["question", "options", "correctAnswer", "explanation"]
    return para_records, cols, warnings, {
        "paragraphs": para_count,
        "tables": len(doc.tables),
        "mode": "text",
    }


def read_dataset_file(
    path: Path,
    *,
    original_filename: str | None = None,
    file_sha256: str | None = None,
    dataset_id: str | None = None,
    sheet_name: str | None = None,
    ocr_enabled: bool = False,
    ocr_min_chars_per_page: int = 40,
) -> LoadedDataset:
    """Read a supported raw dataset file from disk into a `LoadedDataset`."""
    if not path.exists():
        raise FileReadError(f"File not found: {path}")

    ext = path.suffix.lower()
    if ext not in SUPPORTED_EXTENSIONS:
        raise FileReadError(
            f"Unsupported file format '{ext}'. Supported: {', '.join(SUPPORTED_EXTENSIONS)}"
        )

    sha = file_sha256 or compute_file_sha256(path)
    ds_id = dataset_id or f"ds_{sha[:12]}"
    fname = original_filename or path.name
    size = path.stat().st_size

    if size == 0:
        raise FileReadError("File is empty (0 bytes).")

    sheet_names: list[str] = []
    selected_sheet: str | None = None
    malformed: list[dict[str, Any]] = []
    is_unstructured = False
    meta: dict[str, Any] = {}

    if ext == ".csv":
        records, columns, warnings, malformed = _read_csv(path)
    elif ext in (".xlsx", ".xls"):
        records, columns, warnings, sheet_names, selected_sheet = _read_excel(
            path, sheet_name=sheet_name
        )
    elif ext == ".json":
        records, columns, warnings, malformed = _read_json(path)
    elif ext == ".jsonl":
        records, columns, warnings, malformed = _read_jsonl(path)
    elif ext == ".txt":
        records, columns, warnings, meta = _read_txt(path)
        is_unstructured = True
    elif ext == ".pdf":
        records, columns, warnings, meta = _read_pdf(
            path,
            ocr_enabled=ocr_enabled,
            ocr_min_chars_per_page=ocr_min_chars_per_page,
        )
        is_unstructured = True
    elif ext == ".docx":
        records, columns, warnings, meta = _read_docx(path)
        is_unstructured = meta.get("mode") != "table"
    else:
        raise FileReadError(f"Unsupported extension: {ext}")

    return LoadedDataset(
        dataset_id=ds_id,
        filename=fname,
        stored_path=path,
        file_sha256=sha,
        file_size_bytes=size,
        file_format=ext.lstrip("."),
        records=records,
        columns=columns,
        sheet_names=sheet_names,
        selected_sheet=selected_sheet,
        is_unstructured=is_unstructured,
        warnings=warnings,
        malformed_lines=malformed,
        metadata=meta,
    )
