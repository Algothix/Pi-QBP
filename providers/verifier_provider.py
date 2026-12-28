"""Independent second-model verifier provider adapter."""

from __future__ import annotations

from providers.qwen_provider import OpenAICompatibleProvider


class VerifierProvider(OpenAICompatibleProvider):
    """Independent model provider used for blind-solve verification."""
