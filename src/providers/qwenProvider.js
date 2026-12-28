/**
 * Configurable Qwen (OpenAI-compatible) provider adapter using native Node 22 fetch + AbortController.
 */

import { getLogger } from '../config.js';
import {
  BaseAIProvider,
  ProviderError,
  ProviderNotConfiguredError,
  ProviderRateLimitError,
  parseJsonSyntacticRepair,
  sleep,
} from './baseProvider.js';

const logger = getLogger('qbp.providers.qwen');

export class OpenAICompatibleProvider extends BaseAIProvider {
  /**
   * @param {import('../config.js').ProviderConfig} config
   * @param {typeof fetch | null} [fetchImpl] Optional fetch override for testing
   */
  constructor(config, fetchImpl = null) {
    super(config);
    this._fetch = fetchImpl || globalThis.fetch;
  }

  _endpointUrl() {
    const base = String(this.config.base_url ?? '').replace(/\/+$/, '');
    if (base.endsWith('/chat/completions')) {
      return base;
    }
    return `${base}/chat/completions`;
  }

  _headers() {
    return {
      Authorization: `Bearer ${this.config.api_key}`,
      'Content-Type': 'application/json',
    };
  }

  /**
   * Send a structured JSON completion request.
   * @param {{ systemPrompt: string, userPrompt: string, promptVersion: string }} params
   */
  async completeJson({ systemPrompt, userPrompt, promptVersion }) {
    if (!this.isConfigured) {
      throw new ProviderNotConfiguredError(
        `Provider '${this.config?.name ?? 'unknown'}' is not configured. Set API base URL, API key, and model name in .env.`
      );
    }

    const url = this._endpointUrl();
    const maxRetries = Math.max(1, Number(this.config.max_retries ?? 3));
    const timeoutMs = Math.max(1000, Number(this.config.timeout_seconds ?? 60) * 1000);

    const basePayload = {
      model: this.config.model,
      temperature: this.config.temperature ?? 0.1,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      response_format: { type: 'json_object' },
    };

    let lastErr = null;
    let useResponseFormat = true;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      await this._limiter.wait();

      const reqPayload = { ...basePayload };
      if (!useResponseFormat) {
        delete reqPayload.response_format;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const start = performance.now();

      let resp;
      try {
        resp = await this._fetch(url, {
          method: 'POST',
          headers: this._headers(),
          body: JSON.stringify(reqPayload),
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError';
        if (isTimeout) {
          logger.warn(
            `${this.config.name} request timeout on attempt ${attempt}/${maxRetries}`
          );
        } else {
          logger.warn(
            `${this.config.name} HTTP error on attempt ${attempt}/${maxRetries}: ${err?.name || 'Error'}`
          );
        }
        if (attempt < maxRetries) {
          await sleep(Math.min(2 ** attempt, 10) * 1000);
        }
        continue;
      } finally {
        clearTimeout(timer);
      }

      const latencyMs = performance.now() - start;

      if (resp.status === 429) {
        const retryAfterRaw = resp.headers?.get?.('Retry-After') ?? '';
        const parsedWait = Number.parseFloat(retryAfterRaw);
        const waitSec = Number.isFinite(parsedWait)
          ? Math.min(Math.max(parsedWait, 0), 30.0)
          : Math.min(2 ** attempt, 15.0);

        logger.warn(
          `${this.config.name} hit rate limit (429) on attempt ${attempt}/${maxRetries}; waiting ${waitSec.toFixed(1)}s`
        );

        if (attempt === maxRetries) {
          throw new ProviderRateLimitError(
            `Provider '${this.config.name}' rate-limited after ${attempt} attempts.`
          );
        }
        await sleep(waitSec * 1000);
        continue;
      }

      const rawBodyText = await resp.text();

      // Some OpenAI-compatible gateways reject response_format
      if (
        resp.status === 400 &&
        useResponseFormat &&
        rawBodyText.includes('response_format')
      ) {
        useResponseFormat = false;
        logger.info(
          `${this.config.name} endpoint does not support response_format=json_object; retrying without it.`
        );
        continue;
      }

      if (resp.status >= 500) {
        lastErr = new ProviderError(
          `Provider '${this.config.name}' server error HTTP ${resp.status}.`
        );
        logger.warn(
          `${this.config.name} server error ${resp.status} on attempt ${attempt}/${maxRetries}`
        );
        if (attempt < maxRetries) {
          await sleep(Math.min(2 ** attempt, 10) * 1000);
        }
        continue;
      }

      if (resp.status >= 400) {
        // Do NOT log headers or secrets
        const detail = rawBodyText.slice(0, 300).trim();
        throw new ProviderError(
          `Provider '${this.config.name}' rejected request (HTTP ${resp.status}): ${detail}`
        );
      }

      let data;
      try {
        data = JSON.parse(rawBodyText);
      } catch (err) {
        throw new ProviderError(
          `Provider '${this.config.name}' returned non-JSON HTTP body.`,
          { cause: err }
        );
      }

      const choices = data?.choices ?? [];
      if (!Array.isArray(choices) || choices.length === 0) {
        throw new ProviderError(`Provider '${this.config.name}' returned no choices.`);
      }

      const choice0 = choices[0] ?? {};
      const message = choice0?.message ?? {};
      const content = String(message?.content ?? '');
      const finishReason = choice0?.finish_reason ?? null;

      const usageRaw = data?.usage ?? {};
      const tokenUsage = {
        prompt_tokens: Number.parseInt(usageRaw.prompt_tokens ?? 0, 10) || 0,
        completion_tokens: Number.parseInt(usageRaw.completion_tokens ?? 0, 10) || 0,
        total_tokens: Number.parseInt(usageRaw.total_tokens ?? 0, 10) || 0,
      };

      const { parsed, repaired } = parseJsonSyntacticRepair(content);
      const actualModel = String(data?.model || this.config.model);

      logger.info(
        `${this.config.name} ok | model=${actualModel} | prompt_v=${promptVersion} | tokens=${tokenUsage.total_tokens} | latency=${Math.round(latencyMs)}ms | repaired=${repaired}`
      );

      return {
        content,
        parsed_json: parsed,
        model: actualModel,
        prompt_version: promptVersion,
        token_usage: tokenUsage,
        latency_ms: Math.round(latencyMs * 100) / 100,
        finish_reason: finishReason,
        repaired_json: repaired,
      };
    }

    throw new ProviderError(
      `Provider '${this.config.name}' failed after ${maxRetries} attempts: ${lastErr?.message || lastErr}`
    );
  }
}

export class QwenProvider extends OpenAICompatibleProvider {}
