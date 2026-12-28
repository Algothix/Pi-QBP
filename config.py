"""Configuration, local directory management, and logging setup for QBP."""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass, field
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

APP_NAME = "QBP — Question Bank Purifier"
APP_VERSION = "0.1.0"
PROMPT_VERSION = "qwen-purifier-v1.0.0"
VERIFIER_PROMPT_VERSION = "blind-verifier-v1.0.0"

SUPPORTED_EXTENSIONS = (".csv", ".xlsx", ".xls", ".json", ".jsonl", ".pdf", ".docx", ".txt")


def _parse_csv_env(name: str, default: list[str]) -> list[str]:
    raw = os.getenv(name, "").strip()
    if not raw:
        return list(default)
    return [item.strip() for item in raw.split(",") if item.strip()]


def _parse_bool_env(name: str, default: bool = False) -> bool:
    raw = os.getenv(name, "").strip().lower()
    if not raw:
        return default
    return raw in {"1", "true", "yes", "on"}


def _parse_int_env(name: str, default: int) -> int:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def _parse_float_env(name: str, default: float) -> float:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        return default


class SecretRedactingFilter(logging.Filter):
    """Prevents accidental leakage of API keys or bearer tokens in log records."""

    _PATTERNS = [
        re.compile(r"(Bearer\s+)[A-Za-z0-9._\-]+", re.IGNORECASE),
        re.compile(r"(api[_-]?key[\"']?\s*[:=]\s*[\"']?)[A-Za-z0-9._\-]+", re.IGNORECASE),
        re.compile(r"\bsk-[A-Za-z0-9]{10,}\b"),
    ]

    def __init__(self, secrets: list[str] | None = None) -> None:
        super().__init__()
        self._secrets = [s for s in (secrets or []) if s and len(s) >= 6]

    def _redact(self, text: str) -> str:
        out = text
        for secret in self._secrets:
            out = out.replace(secret, "[REDACTED]")
        for pattern in self._PATTERNS:
            if pattern.groups:
                out = pattern.sub(r"\1[REDACTED]", out)
            else:
                out = pattern.sub("[REDACTED]", out)
        return out

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = self._redact(record.msg)
        if record.args:
            if isinstance(record.args, tuple):
                record.args = tuple(
                    self._redact(a) if isinstance(a, str) else a for a in record.args
                )
            elif isinstance(record.args, dict):
                record.args = {
                    k: self._redact(v) if isinstance(v, str) else v
                    for k, v in record.args.items()
                }
        return True


@dataclass(frozen=True)
class ProviderConfig:
    """Configuration for an OpenAI-compatible AI model provider."""

    name: str
    base_url: str
    api_key: str
    model: str
    timeout_seconds: int = 60
    max_retries: int = 3
    rate_limit_rps: float = 1.0
    temperature: float = 0.1

    @property
    def is_configured(self) -> bool:
        return bool(self.base_url.strip() and self.api_key.strip() and self.model.strip())

    def masked_summary(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "base_url": self.base_url,
            "model": self.model,
            "api_key_set": bool(self.api_key.strip()),
            "configured": self.is_configured,
            "timeout_seconds": self.timeout_seconds,
            "max_retries": self.max_retries,
            "rate_limit_rps": self.rate_limit_rps,
        }


@dataclass(frozen=True)
class StoragePaths:
    """All local storage paths inside the QBP workspace."""

    root: Path
    data_dir: Path
    raw_dir: Path
    extracted_dir: Path
    purified_dir: Path
    verified_dir: Path
    approved_dir: Path
    review_dir: Path
    rejected_dir: Path
    audit_dir: Path
    reports_dir: Path
    logs_dir: Path

    def ensure_all(self) -> None:
        for path in (
            self.data_dir,
            self.raw_dir,
            self.extracted_dir,
            self.purified_dir,
            self.verified_dir,
            self.approved_dir,
            self.review_dir,
            self.rejected_dir,
            self.audit_dir,
            self.reports_dir,
            self.logs_dir,
        ):
            path.mkdir(parents=True, exist_ok=True)


@dataclass(frozen=True)
class SchemaConfig:
    """Configurable schema enum assumptions for QBP.

    Only `MCQ_SINGLE` (type), `"Moderate"` (difficulty), `"12"` (class),
    `"jee"` (exam), and `"Physics"` (subject) were explicitly present in the
    target example document. All other values are configurable assumptions and
    flagged transparently in review/audit reports.
    """

    confirmed_question_types: list[str] = field(default_factory=lambda: ["MCQ_SINGLE"])
    extended_question_types: list[str] = field(
        default_factory=lambda: [
            "MCQ_MULTI",
            "NUMERICAL",
            "TRUE_FALSE",
            "SUBJECTIVE",
            "ASSERTION_REASON",
        ]
    )
    allowed_difficulties: list[str] = field(
        default_factory=lambda: ["Easy", "Moderate", "Hard"]
    )
    allowed_exams: list[str] = field(
        default_factory=lambda: ["jee", "neet", "cbse", "board", "olympiad", "other"]
    )
    allowed_classes: list[str] = field(
        default_factory=lambda: [
            "6",
            "7",
            "8",
            "9",
            "10",
            "11",
            "12",
            "undergraduate",
            "other",
        ]
    )
    allowed_subjects: list[str] = field(
        default_factory=lambda: [
            "Physics",
            "Chemistry",
            "Mathematics",
            "Biology",
            "Computer Science",
            "General",
        ]
    )

    @property
    def all_known_question_types(self) -> list[str]:
        seen: list[str] = []
        for qtype in self.confirmed_question_types + self.extended_question_types:
            if qtype not in seen:
                seen.append(qtype)
        return seen


@dataclass(frozen=True)
class AppConfig:
    """Central runtime configuration loaded from environment variables."""

    paths: StoragePaths
    qwen: ProviderConfig
    verifier: ProviderConfig
    schema: SchemaConfig
    duplicate_near_threshold: float = 90.0
    duplicate_variant_threshold: float = 78.0
    ocr_enabled: bool = False
    ocr_min_chars_per_page: int = 40
    ocr_confidence_threshold: float = 0.75
    log_level: str = "INFO"
    max_upload_mb: int = 50


def build_storage_paths(base_dir: Path | None = None) -> StoragePaths:
    root = Path(base_dir) if base_dir else BASE_DIR
    env_data = os.getenv("QBP_DATA_DIR", "").strip()
    data_dir = Path(env_data) if (env_data and base_dir is None) else root / "data"
    return StoragePaths(
        root=root,
        data_dir=data_dir,
        raw_dir=data_dir / "raw",
        extracted_dir=data_dir / "extracted",
        purified_dir=data_dir / "purified",
        verified_dir=data_dir / "verified",
        approved_dir=data_dir / "approved_for_staging",
        review_dir=data_dir / "review_required",
        rejected_dir=data_dir / "rejected",
        audit_dir=data_dir / "audit",
        reports_dir=root / "reports",
        logs_dir=root / "logs",
    )


def load_config(base_dir: Path | None = None) -> AppConfig:
    """Load configuration from environment variables and ensure local folders exist."""
    paths = build_storage_paths(base_dir=base_dir)
    paths.ensure_all()

    qwen = ProviderConfig(
        name="qwen",
        base_url=os.getenv(
            "QWEN_API_BASE_URL",
            "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
        ).strip(),
        api_key=os.getenv("QWEN_API_KEY", "").strip(),
        model=os.getenv("QWEN_MODEL", "qwen-plus").strip(),
        timeout_seconds=_parse_int_env("QWEN_TIMEOUT_SECONDS", 60),
        max_retries=_parse_int_env("QWEN_MAX_RETRIES", 3),
        rate_limit_rps=_parse_float_env("QWEN_RATE_LIMIT_RPS", 1.0),
        temperature=_parse_float_env("QWEN_TEMPERATURE", 0.1),
    )

    verifier = ProviderConfig(
        name="verifier",
        base_url=os.getenv("VERIFIER_API_BASE_URL", "").strip(),
        api_key=os.getenv("VERIFIER_API_KEY", "").strip(),
        model=os.getenv("VERIFIER_MODEL", "").strip(),
        timeout_seconds=_parse_int_env("VERIFIER_TIMEOUT_SECONDS", 60),
        max_retries=_parse_int_env("VERIFIER_MAX_RETRIES", 3),
        rate_limit_rps=_parse_float_env("VERIFIER_RATE_LIMIT_RPS", 1.0),
        temperature=_parse_float_env("VERIFIER_TEMPERATURE", 0.0),
    )

    schema = SchemaConfig(
        confirmed_question_types=_parse_csv_env(
            "QBP_CONFIRMED_QUESTION_TYPES", ["MCQ_SINGLE"]
        ),
        extended_question_types=_parse_csv_env(
            "QBP_EXTENDED_QUESTION_TYPES",
            ["MCQ_MULTI", "NUMERICAL", "TRUE_FALSE", "SUBJECTIVE", "ASSERTION_REASON"],
        ),
        allowed_difficulties=_parse_csv_env(
            "QBP_ALLOWED_DIFFICULTIES", ["Easy", "Moderate", "Hard"]
        ),
        allowed_exams=_parse_csv_env(
            "QBP_ALLOWED_EXAMS", ["jee", "neet", "cbse", "board", "olympiad", "other"]
        ),
        allowed_classes=_parse_csv_env(
            "QBP_ALLOWED_CLASSES",
            ["6", "7", "8", "9", "10", "11", "12", "undergraduate", "other"],
        ),
        allowed_subjects=_parse_csv_env(
            "QBP_ALLOWED_SUBJECTS",
            ["Physics", "Chemistry", "Mathematics", "Biology", "Computer Science", "General"],
        ),
    )

    return AppConfig(
        paths=paths,
        qwen=qwen,
        verifier=verifier,
        schema=schema,
        duplicate_near_threshold=_parse_float_env("QBP_DUPLICATE_NEAR_THRESHOLD", 90.0),
        duplicate_variant_threshold=_parse_float_env("QBP_DUPLICATE_VARIANT_THRESHOLD", 78.0),
        ocr_enabled=_parse_bool_env("QBP_OCR_ENABLED", False),
        ocr_min_chars_per_page=_parse_int_env("QBP_OCR_MIN_CHARS_PER_PAGE", 40),
        ocr_confidence_threshold=_parse_float_env("QBP_OCR_CONFIDENCE_THRESHOLD", 0.75),
        log_level=os.getenv("QBP_LOG_LEVEL", "INFO").upper(),
        max_upload_mb=_parse_int_env("QBP_MAX_UPLOAD_MB", 50),
    )


def setup_logging(config: AppConfig | None = None) -> logging.Logger:
    """Configure rotating file + console logging with secret redaction."""
    cfg = config or load_config()
    cfg.paths.logs_dir.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger("qbp")
    level = getattr(logging, cfg.log_level, logging.INFO)
    logger.setLevel(level)

    if logger.handlers:
        return logger

    redactor = SecretRedactingFilter(
        secrets=[cfg.qwen.api_key, cfg.verifier.api_key]
    )
    formatter = logging.Formatter(
        fmt="%(asctime)s | %(levelname)-8s | %(name)s | %(message)s",
        datefmt="%Y-%m-%dT%H:%M:%SZ",
    )

    file_handler = RotatingFileHandler(
        cfg.paths.logs_dir / "qbp.log",
        maxBytes=5 * 1024 * 1024,
        backupCount=3,
        encoding="utf-8",
    )
    file_handler.setLevel(level)
    file_handler.setFormatter(formatter)
    file_handler.addFilter(redactor)

    stream_handler = logging.StreamHandler()
    stream_handler.setLevel(level)
    stream_handler.setFormatter(formatter)
    stream_handler.addFilter(redactor)

    logger.addHandler(file_handler)
    logger.addHandler(stream_handler)
    logger.propagate = False
    return logger
