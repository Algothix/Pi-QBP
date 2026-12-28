/**
 * Configuration, local directory management, and secret-redacting logging for Pi-QBP.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const BASE_DIR = path.resolve(__dirname, "..");
export const IS_VERCEL = Boolean(process.env.VERCEL);

dotenv.config({ path: path.join(BASE_DIR, ".env") });

export const APP_NAME = "QBP — Question Bank Purifier";
export const APP_VERSION = "0.1.0";
export const PROMPT_VERSION = "qwen-purifier-v1.0.0";
export const VERIFIER_PROMPT_VERSION = "blind-verifier-v1.0.0";

export const SUPPORTED_EXTENSIONS = Object.freeze([
  ".csv",
  ".xlsx",
  ".xls",
  ".json",
  ".jsonl",
  ".pdf",
  ".docx",
  ".txt",
]);

function parseCsvEnv(name, defaultVal) {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return [...defaultVal];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseBoolEnv(name, defaultVal = false) {
  const raw = (process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return defaultVal;
  return ["1", "true", "yes", "on"].includes(raw);
}

function parseIntEnv(name, defaultVal) {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return defaultVal;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : defaultVal;
}

function parseFloatEnv(name, defaultVal) {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return defaultVal;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : defaultVal;
}

const SECRET_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._\-]+/gi,
  /(api[_-]?key["']?\s*[:=]\s*["']?)[A-Za-z0-9._\-]+/gi,
  /\bsk-[A-Za-z0-9]{10,}\b/g,
];

/**
 * Redact known secrets and common API key / Bearer token patterns from log text.
 * @param {string} text
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function redactSecrets(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replace(SECRET_PATTERNS[0], "$1[REDACTED]");
  out = out.replace(SECRET_PATTERNS[1], "$1[REDACTED]");
  out = out.replace(SECRET_PATTERNS[2], "[REDACTED]");
  return out;
}

export class ProviderConfig {
  /**
   * @param {object} opts
   * @param {string} opts.name
   * @param {string} opts.base_url
   * @param {string} opts.api_key
   * @param {string} opts.model
   * @param {number} [opts.timeout_seconds=60]
   * @param {number} [opts.max_retries=3]
   * @param {number} [opts.rate_limit_rps=1.0]
   * @param {number} [opts.temperature=0.1]
   */
  constructor({
    name,
    base_url = "",
    api_key = "",
    model = "",
    timeout_seconds = 60,
    max_retries = 3,
    rate_limit_rps = 1.0,
    temperature = 0.1,
  }) {
    this.name = name;
    this.base_url = String(base_url ?? "").trim();
    this.api_key = String(api_key ?? "").trim();
    this.model = String(model ?? "").trim();
    this.timeout_seconds = timeout_seconds;
    this.max_retries = max_retries;
    this.rate_limit_rps = rate_limit_rps;
    this.temperature = temperature;
    Object.freeze(this);
  }

  get is_configured() {
    return Boolean(this.base_url && this.api_key && this.model);
  }

  maskedSummary() {
    return {
      name: this.name,
      base_url: this.base_url,
      model: this.model,
      api_key_set: Boolean(this.api_key),
      configured: this.is_configured,
      timeout_seconds: this.timeout_seconds,
      max_retries: this.max_retries,
      rate_limit_rps: this.rate_limit_rps,
    };
  }

  masked_summary() {
    return this.maskedSummary();
  }
}

export class StoragePaths {
  /**
   * @param {object} paths
   */
  constructor({
    root,
    data_dir,
    raw_dir,
    extracted_dir,
    purified_dir,
    verified_dir,
    approved_dir,
    review_dir,
    rejected_dir,
    audit_dir,
    reports_dir,
    logs_dir,
  }) {
    this.root = root;
    this.data_dir = data_dir;
    this.raw_dir = raw_dir;
    this.extracted_dir = extracted_dir;
    this.purified_dir = purified_dir;
    this.verified_dir = verified_dir;
    this.approved_dir = approved_dir;
    this.review_dir = review_dir;
    this.rejected_dir = rejected_dir;
    this.audit_dir = audit_dir;
    this.reports_dir = reports_dir;
    this.logs_dir = logs_dir;
    Object.freeze(this);
  }

  ensureAll() {
    const dirs = [
      this.data_dir,
      this.raw_dir,
      this.extracted_dir,
      this.purified_dir,
      this.verified_dir,
      this.approved_dir,
      this.review_dir,
      this.rejected_dir,
      this.audit_dir,
      this.reports_dir,
      this.logs_dir,
    ];
    for (const dir of dirs) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        if (err?.code !== "EROFS" && err?.code !== "EACCES") {
          throw err;
        }
      }
    }
  }

  ensure_all() {
    this.ensureAll();
  }
}

export class SchemaConfig {
  constructor({
    confirmed_question_types = ["MCQ_SINGLE"],
    extended_question_types = [
      "MCQ_MULTI",
      "NUMERICAL",
      "TRUE_FALSE",
      "SUBJECTIVE",
      "ASSERTION_REASON",
    ],
    allowed_difficulties = ["Easy", "Moderate", "Hard"],
    allowed_exams = ["jee", "neet", "cbse", "board", "olympiad", "other"],
    allowed_classes = ["6", "7", "8", "9", "10", "11", "12", "undergraduate", "other"],
    allowed_subjects = [
      "Physics",
      "Chemistry",
      "Mathematics",
      "Biology",
      "Computer Science",
      "General",
    ],
  } = {}) {
    this.confirmed_question_types = [...confirmed_question_types];
    this.extended_question_types = [...extended_question_types];
    this.allowed_difficulties = [...allowed_difficulties];
    this.allowed_exams = [...allowed_exams];
    this.allowed_classes = [...allowed_classes];
    this.allowed_subjects = [...allowed_subjects];
    Object.freeze(this);
  }

  get all_known_question_types() {
    const seen = [];
    for (const qt of [...this.confirmed_question_types, ...this.extended_question_types]) {
      if (!seen.includes(qt)) seen.push(qt);
    }
    return seen;
  }
}

/**
 * Build workspace storage paths.
 * @param {string | null} [baseDir]
 * @returns {StoragePaths}
 */
export function buildStoragePaths(baseDir = null) {
  const defaultRoot = IS_VERCEL ? path.join(os.tmpdir(), "pi-qbp") : BASE_DIR;
  const root = baseDir ? path.resolve(baseDir) : defaultRoot;
  const envData = (process.env.QBP_DATA_DIR ?? "").trim();
  const data_dir = envData && !baseDir ? path.resolve(envData) : path.join(root, "data");
  return new StoragePaths({
    root,
    data_dir,
    raw_dir: path.join(data_dir, "raw"),
    extracted_dir: path.join(data_dir, "extracted"),
    purified_dir: path.join(data_dir, "purified"),
    verified_dir: path.join(data_dir, "verified"),
    approved_dir: path.join(data_dir, "approved_for_staging"),
    review_dir: path.join(data_dir, "review_required"),
    rejected_dir: path.join(data_dir, "rejected"),
    audit_dir: path.join(data_dir, "audit"),
    reports_dir: path.join(root, "reports"),
    logs_dir: path.join(root, "logs"),
  });
}

/**
 * Load configuration from environment variables and ensure local directories exist.
 * @param {string | null} [baseDir]
 */
export function loadConfig(baseDir = null) {
  const paths = buildStoragePaths(baseDir);
  paths.ensureAll();

  const qwen = new ProviderConfig({
    name: "qwen",
    base_url:
      process.env.QWEN_API_BASE_URL ??
      "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    api_key: process.env.QWEN_API_KEY ?? "",
    model: process.env.QWEN_MODEL ?? "qwen-plus",
    timeout_seconds: parseIntEnv("QWEN_TIMEOUT_SECONDS", 60),
    max_retries: parseIntEnv("QWEN_MAX_RETRIES", 3),
    rate_limit_rps: parseFloatEnv("QWEN_RATE_LIMIT_RPS", 1.0),
    temperature: parseFloatEnv("QWEN_TEMPERATURE", 0.1),
  });

  const verifier = new ProviderConfig({
    name: "verifier",
    base_url: process.env.VERIFIER_API_BASE_URL ?? "",
    api_key: process.env.VERIFIER_API_KEY ?? "",
    model: process.env.VERIFIER_MODEL ?? "",
    timeout_seconds: parseIntEnv("VERIFIER_TIMEOUT_SECONDS", 60),
    max_retries: parseIntEnv("VERIFIER_MAX_RETRIES", 3),
    rate_limit_rps: parseFloatEnv("VERIFIER_RATE_LIMIT_RPS", 1.0),
    temperature: parseFloatEnv("VERIFIER_TEMPERATURE", 0.0),
  });

  const schema = new SchemaConfig({
    confirmed_question_types: parseCsvEnv("QBP_CONFIRMED_QUESTION_TYPES", ["MCQ_SINGLE"]),
    extended_question_types: parseCsvEnv("QBP_EXTENDED_QUESTION_TYPES", [
      "MCQ_MULTI",
      "NUMERICAL",
      "TRUE_FALSE",
      "SUBJECTIVE",
      "ASSERTION_REASON",
    ]),
    allowed_difficulties: parseCsvEnv("QBP_ALLOWED_DIFFICULTIES", [
      "Easy",
      "Moderate",
      "Hard",
    ]),
    allowed_exams: parseCsvEnv("QBP_ALLOWED_EXAMS", [
      "jee",
      "neet",
      "cbse",
      "board",
      "olympiad",
      "other",
    ]),
    allowed_classes: parseCsvEnv("QBP_ALLOWED_CLASSES", [
      "6",
      "7",
      "8",
      "9",
      "10",
      "11",
      "12",
      "undergraduate",
      "other",
    ]),
    allowed_subjects: parseCsvEnv("QBP_ALLOWED_SUBJECTS", [
      "Physics",
      "Chemistry",
      "Mathematics",
      "Biology",
      "Computer Science",
      "General",
    ]),
  });

  return Object.freeze({
    paths,
    qwen,
    verifier,
    schema,
    duplicate_near_threshold: parseFloatEnv("QBP_DUPLICATE_NEAR_THRESHOLD", 90.0),
    duplicate_variant_threshold: parseFloatEnv("QBP_DUPLICATE_VARIANT_THRESHOLD", 78.0),
    ocr_enabled: parseBoolEnv("QBP_OCR_ENABLED", false),
    ocr_min_chars_per_page: parseIntEnv("QBP_OCR_MIN_CHARS_PER_PAGE", 40),
    ocr_confidence_threshold: parseFloatEnv("QBP_OCR_CONFIDENCE_THRESHOLD", 0.75),
    log_level: (process.env.QBP_LOG_LEVEL ?? "INFO").trim().toUpperCase(),
    max_upload_mb: parseIntEnv("QBP_MAX_UPLOAD_MB", IS_VERCEL ? 4 : 50),
    is_vercel: IS_VERCEL,
  });
}

const LEVEL_RANK = {
  DEBUG: 10,
  INFO: 20,
  WARN: 30,
  WARNING: 30,
  ERROR: 40,
};

let _rootLogger = null;

function formatLogLine(level, name, args) {
  const ts = new Date().toISOString();
  const msg = args
    .map((a) => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === "object" && a !== null) {
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      }
      return String(a);
    })
    .join(" ");
  return `${ts} | ${level.padEnd(8)} | ${name} | ${msg}`;
}

function rotateLogIfNeeded(logPath, maxBytes = 5 * 1024 * 1024, backupCount = 3) {
  try {
    if (!fs.existsSync(logPath)) return;
    const stat = fs.statSync(logPath);
    if (stat.size < maxBytes) return;
    for (let i = backupCount - 1; i >= 1; i--) {
      const src = `${logPath}.${i}`;
      const dst = `${logPath}.${i + 1}`;
      if (fs.existsSync(src)) fs.renameSync(src, dst);
    }
    fs.renameSync(logPath, `${logPath}.1`);
  } catch {
    // Ignore rotation errors to avoid crashing application
  }
}

/**
 * Configure rotating file + console logging with secret redaction.
 * @param {ReturnType<typeof loadConfig> | null} [config]
 */
export function setupLogging(config = null) {
  const cfg = config || loadConfig();
  fs.mkdirSync(cfg.paths.logs_dir, { recursive: true });
  const logFilePath = path.join(cfg.paths.logs_dir, "qbp.log");
  const secrets = [cfg.qwen?.api_key, cfg.verifier?.api_key].filter(Boolean);
  const minRank = LEVEL_RANK[cfg.log_level] ?? LEVEL_RANK.INFO;

  function makeLogger(name = "qbp") {
    function emit(level, rank, consoleFn, ...args) {
      if (rank < minRank) return;
      const line = redactSecrets(formatLogLine(level, name, args), secrets);
      try {
        rotateLogIfNeeded(logFilePath);
        fs.appendFileSync(logFilePath, `${line}\n`, "utf-8");
      } catch {
        // Fallback to console only if disk write fails
      }
      consoleFn(line);
    }

    return {
      debug: (...args) => emit("DEBUG", LEVEL_RANK.DEBUG, console.debug, ...args),
      info: (...args) => emit("INFO", LEVEL_RANK.INFO, console.log, ...args),
      warn: (...args) => emit("WARN", LEVEL_RANK.WARN, console.warn, ...args),
      warning: (...args) => emit("WARN", LEVEL_RANK.WARN, console.warn, ...args),
      error: (...args) => emit("ERROR", LEVEL_RANK.ERROR, console.error, ...args),
      child: (subName) => makeLogger(subName ? `${name}.${subName}` : name),
    };
  }

  _rootLogger = makeLogger("qbp");
  return _rootLogger;
}

export function getLogger(name = "qbp") {
  if (!_rootLogger) {
    setupLogging();
  }
  return name === "qbp" ? _rootLogger : _rootLogger.child(name.replace(/^qbp\./, ""));
}
