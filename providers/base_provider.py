"""Base AI provider interface, rate limiter, and syntactic JSON repair helpers."""

from __future__ import annotations

import json
import re
import threading
import time
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any

from config import ProviderConfig
from schemas.question_schema import TokenUsage


class ProviderError(Exception):
    """Base exception for AI provider errors."""


class ProviderNotConfiguredError(ProviderError):
    """Raised when an AI operation is attempted without API configuration."""


class ProviderRateLimitError(ProviderError):
    """Raised when rate-limiting persists beyond configured retries."""


class ProviderResponseError(ProviderError):
    """Raised when a provider returns unparseable or invalid JSON."""


@dataclass
class ProviderResponse:
    """Standardized response envelope returned by all QBP providers."""

    content: str
    parsed_json: dict[str, Any] | None
    model: str
    prompt_version: str
    token_usage: TokenUsage = field(default_factory=TokenUsage)
    latency_ms: float = 0.0
    finish_reason: str | None = None
    repaired_json: bool = False


class RateLimiter:
    """Simple thread-safe minimum-interval rate limiter."""

    def __init__(self, rps: float) -> None:
        self._min_interval = (1.0 / rps) if rps and rps > 0 else 0.0
        self._lock = threading.Lock()
        self._last_call = 0.0

    def wait(self) -> None:
        if self._min_interval <= 0:
            return
        with self._lock:
            now = time.monotonic()
            elapsed = now - self._last_call
            sleep_for = self._min_interval - elapsed
            if sleep_for > 0:
                time.sleep(sleep_for)
            self._last_call = time.monotonic()


_CODE_FENCE_RE = re.compile(r"^```(?:json)?\s*(.*?)\s*```$", re.DOTALL | re.IGNORECASE)
_TRAILING_COMMA_RE = re.compile(r",\s*([}\]])")


def parse_json_syntactic_repair(text: str) -> tuple[dict[str, Any], bool]:
    """Parse JSON with strictly syntactic cleanup (fences, outer braces, trailing commas).

    Never fabricates or alters academic values. Raises `ProviderResponseError` if unrecoverable.
    """
    raw = (text or "").strip()
    if not raw:
        raise ProviderResponseError("AI provider returned an empty response.")

    # 1. Direct parse
    try:
        obj = json.loads(raw)
        if isinstance(obj, dict):
            return obj, False
        raise ProviderResponseError(f"Expected JSON object, got {type(obj).__name__}.")
    except json.JSONDecodeError:
        pass

    repaired = False
    candidate = raw

    # 2. Strip markdown code fence
    m = _CODE_FENCE_RE.match(candidate)
    if m:
        candidate = m.group(1).strip()
        repaired = True

    # 3. Extract outermost JSON object
    start = candidate.find("{")
    end = candidate.rfind("}")
    if start != -1 and end != -1 and end > start:
        sliced = candidate[start : end + 1]
        if sliced != candidate:
            candidate = sliced
            repaired = True

    # 4. Try parsing stripped/sliced
    try:
        obj = json.loads(candidate)
        if isinstance(obj, dict):
            return obj, repaired
        raise ProviderResponseError(f"Expected JSON object, got {type(obj).__name__}.")
    except json.JSONDecodeError:
        pass

    # 5. Remove trailing commas before closing brace/bracket
    no_trailing = _TRAILING_COMMA_RE.sub(r"\1", candidate)
    if no_trailing != candidate:
        repaired = True
        try:
            obj = json.loads(no_trailing)
            if isinstance(obj, dict):
                return obj, repaired
            raise ProviderResponseError(f"Expected JSON object, got {type(obj).__name__}.")
        except json.JSONDecodeError as exc:
            raise ProviderResponseError(
                f"Model response could not be parsed as valid JSON after syntactic cleanup: {exc}"
            ) from exc

    raise ProviderResponseError("Model response could not be parsed as a valid JSON object.")


class BaseAIProvider(ABC):
    """Abstract adapter for QBP AI model providers."""

    def __init__(self, config: ProviderConfig) -> None:
        self.config = config
        self._limiter = RateLimiter(config.rate_limit_rps)

    @property
    def is_configured(self) -> bool:
        return self.config.is_configured

    @property
    def model_name(self) -> str:
        return self.config.model

    @abstractmethod
    def complete_json(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        prompt_version: str,
    ) -> ProviderResponse:
        """Send a structured JSON completion request."""
