/**
 * Base AI provider interface, rate limiter, and syntactic JSON repair helpers.
 */

export class ProviderError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'ProviderError';
  }
}

export class ProviderNotConfiguredError extends ProviderError {
  constructor(message, options) {
    super(message, options);
    this.name = 'ProviderNotConfiguredError';
  }
}

export class ProviderRateLimitError extends ProviderError {
  constructor(message, options) {
    super(message, options);
    this.name = 'ProviderRateLimitError';
  }
}

export class ProviderResponseError extends ProviderError {
  constructor(message, options) {
    super(message, options);
    this.name = 'ProviderResponseError';
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Simple async minimum-interval rate limiter that serializes waits across concurrent callers.
 */
export class RateLimiter {
  constructor(rps) {
    this._minIntervalMs = rps && rps > 0 ? 1000 / rps : 0;
    this._lastCallMs = 0;
    this._queue = Promise.resolve();
  }

  async wait() {
    if (this._minIntervalMs <= 0) {
      return;
    }
    const run = this._queue.then(async () => {
      const now = performance.now();
      const elapsed = now - this._lastCallMs;
      const sleepFor = this._minIntervalMs - elapsed;
      if (sleepFor > 0) {
        await sleep(sleepFor);
      }
      this._lastCallMs = performance.now();
    });
    this._queue = run.catch(() => {});
    return run;
  }
}

const CODE_FENCE_RE = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;
const TRAILING_COMMA_RE = /,\s*([}\]])/g;

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Parse JSON with strictly syntactic cleanup (fences, outer braces, trailing commas).
 * Never fabricates or alters academic values. Throws ProviderResponseError if unrecoverable.
 *
 * @param {string} text
 * @returns {{ parsed: Record<string, any>, repaired: boolean }}
 */
export function parseJsonSyntacticRepair(text) {
  const raw = (text ?? '').trim();
  if (!raw) {
    throw new ProviderResponseError('AI provider returned an empty response.');
  }

  // 1. Direct parse
  try {
    const obj = JSON.parse(raw);
    if (isPlainObject(obj)) {
      return { parsed: obj, repaired: false };
    }
    throw new ProviderResponseError(
      `Expected JSON object, got ${Array.isArray(obj) ? 'array' : typeof obj}.`
    );
  } catch (err) {
    if (err instanceof ProviderResponseError) {
      throw err;
    }
  }

  let repaired = false;
  let candidate = raw;

  // 2. Strip markdown code fence
  const fenceMatch = candidate.match(CODE_FENCE_RE);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
    repaired = true;
  }

  // 3. Extract outermost JSON object
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end > start) {
    const sliced = candidate.slice(start, end + 1);
    if (sliced !== candidate) {
      candidate = sliced;
      repaired = true;
    }
  }

  // 4. Try parsing stripped/sliced
  try {
    const obj = JSON.parse(candidate);
    if (isPlainObject(obj)) {
      return { parsed: obj, repaired };
    }
    throw new ProviderResponseError(
      `Expected JSON object, got ${Array.isArray(obj) ? 'array' : typeof obj}.`
    );
  } catch (err) {
    if (err instanceof ProviderResponseError) {
      throw err;
    }
  }

  // 5. Remove trailing commas before closing brace/bracket
  const noTrailing = candidate.replace(TRAILING_COMMA_RE, '$1');
  if (noTrailing !== candidate) {
    repaired = true;
    try {
      const obj = JSON.parse(noTrailing);
      if (isPlainObject(obj)) {
        return { parsed: obj, repaired };
      }
      throw new ProviderResponseError(
        `Expected JSON object, got ${Array.isArray(obj) ? 'array' : typeof obj}.`
      );
    } catch (err) {
      if (err instanceof ProviderResponseError) {
        throw err;
      }
      throw new ProviderResponseError(
        `Model response could not be parsed as valid JSON after syntactic cleanup: ${err.message}`,
        { cause: err }
      );
    }
  }

  throw new ProviderResponseError('Model response could not be parsed as a valid JSON object.');
}

/**
 * Abstract adapter for QBP AI model providers.
 */
export class BaseAIProvider {
  constructor(config) {
    this.config = config;
    this._limiter = new RateLimiter(config?.rate_limit_rps ?? 1.0);
  }

  get isConfigured() {
    if (!this.config) return false;
    if (typeof this.config.isConfigured === 'boolean') return this.config.isConfigured;
    if (typeof this.config.is_configured === 'boolean') return this.config.is_configured;
    return Boolean(
      String(this.config.base_url ?? '').trim() &&
        String(this.config.api_key ?? '').trim() &&
        String(this.config.model ?? '').trim()
    );
  }

  get modelName() {
    return this.config?.model ?? '';
  }

  /**
   * Send a structured JSON completion request.
   * @param {{ systemPrompt: string, userPrompt: string, promptVersion: string }} params
   * @returns {Promise<{
   *   content: string,
   *   parsed_json: Record<string, any> | null,
   *   model: string,
   *   prompt_version: string,
   *   token_usage: { prompt_tokens: number, completion_tokens: number, total_tokens: number },
   *   latency_ms: number,
   *   finish_reason: string | null,
   *   repaired_json: boolean
   * }>}
   */
  async completeJson(_params) {
    throw new Error('completeJson() must be implemented by subclass.');
  }
}
