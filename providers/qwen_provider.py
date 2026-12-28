"""Configurable Qwen (OpenAI-compatible) provider adapter."""

from __future__ import annotations

import logging
import time
from typing import Any

import httpx

from config import ProviderConfig
from providers.base_provider import (
    BaseAIProvider,
    ProviderError,
    ProviderNotConfiguredError,
    ProviderRateLimitError,
    ProviderResponse,
    parse_json_syntactic_repair,
)
from schemas.question_schema import TokenUsage

logger = logging.getLogger("qbp.providers.qwen")


class OpenAICompatibleProvider(BaseAIProvider):
    """Adapter for Qwen DashScope compatible-mode or any OpenAI-compatible API."""

    def __init__(self, config: ProviderConfig, client: httpx.Client | None = None) -> None:
        super().__init__(config)
        self._external_client = client

    def _endpoint_url(self) -> str:
        base = self.config.base_url.rstrip("/")
        if base.endswith("/chat/completions"):
            return base
        return f"{base}/chat/completions"

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.config.api_key}",
            "Content-Type": "application/json",
        }

    def complete_json(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        prompt_version: str,
    ) -> ProviderResponse:
        if not self.is_configured:
            raise ProviderNotConfiguredError(
                f"Provider '{self.config.name}' is not configured. "
                "Set API base URL, API key, and model name in .env."
            )

        url = self._endpoint_url()
        payload: dict[str, Any] = {
            "model": self.config.model,
            "temperature": self.config.temperature,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "response_format": {"type": "json_object"},
        }

        last_exc: Exception | None = None
        use_response_format = True

        client = self._external_client or httpx.Client(timeout=self.config.timeout_seconds)
        should_close = self._external_client is None
        try:
            for attempt in range(1, self.config.max_retries + 1):
                self._limiter.wait()
                req_payload = dict(payload)
                if not use_response_format:
                    req_payload.pop("response_format", None)

                start = time.perf_counter()
                try:
                    resp = client.post(url, headers=self._headers(), json=req_payload)
                except httpx.TimeoutException as exc:
                    last_exc = exc
                    logger.warning(
                        "%s request timeout on attempt %d/%d",
                        self.config.name,
                        attempt,
                        self.config.max_retries,
                    )
                    if attempt < self.config.max_retries:
                        time.sleep(min(2.0 ** attempt, 10.0))
                    continue
                except httpx.HTTPError as exc:
                    last_exc = exc
                    logger.warning(
                        "%s HTTP error on attempt %d/%d: %s",
                        self.config.name,
                        attempt,
                        self.config.max_retries,
                        type(exc).__name__,
                    )
                    if attempt < self.config.max_retries:
                        time.sleep(min(2.0 ** attempt, 10.0))
                    continue

                latency_ms = (time.perf_counter() - start) * 1000.0

                if resp.status_code == 429:
                    retry_after_raw = resp.headers.get("Retry-After", "")
                    try:
                        wait_s = min(float(retry_after_raw), 30.0)
                    except ValueError:
                        wait_s = min(2.0 ** attempt, 15.0)
                    logger.warning(
                        "%s hit rate limit (429) on attempt %d/%d; waiting %.1fs",
                        self.config.name,
                        attempt,
                        self.config.max_retries,
                        wait_s,
                    )
                    if attempt == self.config.max_retries:
                        raise ProviderRateLimitError(
                            f"Provider '{self.config.name}' rate-limited after {attempt} attempts."
                        )
                    time.sleep(wait_s)
                    continue

                # Some OpenAI-compatible gateways reject response_format
                if resp.status_code == 400 and use_response_format and "response_format" in resp.text:
                    use_response_format = False
                    logger.info(
                        "%s endpoint does not support response_format=json_object; retrying without it.",
                        self.config.name,
                    )
                    continue

                if resp.status_code >= 500:
                    last_exc = ProviderError(
                        f"Provider '{self.config.name}' server error HTTP {resp.status_code}."
                    )
                    logger.warning(
                        "%s server error %d on attempt %d/%d",
                        self.config.name,
                        resp.status_code,
                        attempt,
                        self.config.max_retries,
                    )
                    if attempt < self.config.max_retries:
                        time.sleep(min(2.0 ** attempt, 10.0))
                    continue

                if resp.status_code >= 400:
                    # Do NOT log headers or secrets
                    detail = resp.text[:300].strip()
                    raise ProviderError(
                        f"Provider '{self.config.name}' rejected request (HTTP {resp.status_code}): {detail}"
                    )

                try:
                    data = resp.json()
                except ValueError as exc:
                    raise ProviderError(
                        f"Provider '{self.config.name}' returned non-JSON HTTP body."
                    ) from exc

                choices = data.get("choices") or []
                if not choices:
                    raise ProviderError(f"Provider '{self.config.name}' returned no choices.")

                choice0 = choices[0]
                message = choice0.get("message") or {}
                content = message.get("content") or ""
                finish_reason = choice0.get("finish_reason")

                usage_raw = data.get("usage") or {}
                usage = TokenUsage(
                    prompt_tokens=int(usage_raw.get("prompt_tokens") or 0),
                    completion_tokens=int(usage_raw.get("completion_tokens") or 0),
                    total_tokens=int(usage_raw.get("total_tokens") or 0),
                )

                parsed, repaired = parse_json_syntactic_repair(content)
                actual_model = str(data.get("model") or self.config.model)

                logger.info(
                    "%s ok | model=%s | prompt_v=%s | tokens=%d | latency=%.0fms | repaired=%s",
                    self.config.name,
                    actual_model,
                    prompt_version,
                    usage.total_tokens,
                    latency_ms,
                    repaired,
                )

                return ProviderResponse(
                    content=content,
                    parsed_json=parsed,
                    model=actual_model,
                    prompt_version=prompt_version,
                    token_usage=usage,
                    latency_ms=round(latency_ms, 2),
                    finish_reason=finish_reason,
                    repaired_json=repaired,
                )

            raise ProviderError(
                f"Provider '{self.config.name}' failed after {self.config.max_retries} attempts: {last_exc}"
            )
        finally:
            if should_close:
                client.close()


class QwenProvider(OpenAICompatibleProvider):
    """Primary Qwen provider adapter for purification and classification."""
