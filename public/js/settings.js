import { api } from './api.js';
import {
  renderHeader,
  renderFooter,
  setHeaderHealth,
  escapeHtml,
  showToast,
  statusChip,
} from './ui.js';

function renderProviderCard(title, cfg = {}) {
  const configured = Boolean(cfg.configured);
  return `
    <div class="paper-card p-5 sm:p-6 space-y-4">
      <div class="flex items-center justify-between gap-2 border-b border-gridline dark:border-dark-border pb-3">
        <div>
          <p class="micro-label">AI PROVIDER</p>
          <h2 class="font-display font-bold text-lg text-ink dark:text-dark-text">${escapeHtml(title)}</h2>
        </div>
        ${statusChip(configured ? 'CONFIGURED' : 'UNCONFIGURED')}
      </div>
      <dl class="space-y-2 font-mono text-xs">
        <div class="flex justify-between gap-3">
          <dt class="text-pencil dark:text-dark-muted">Model</dt>
          <dd class="text-ink dark:text-dark-text font-semibold text-right break-all">${escapeHtml(cfg.model || '-')}</dd>
        </div>
        <div class="flex justify-between gap-3">
          <dt class="text-pencil dark:text-dark-muted">Base URL</dt>
          <dd class="text-ink dark:text-dark-text text-right break-all">${escapeHtml(cfg.baseUrl || cfg.base_url || '-')}</dd>
        </div>
        <div class="flex justify-between gap-3">
          <dt class="text-pencil dark:text-dark-muted">API Key</dt>
          <dd class="text-ink dark:text-dark-text text-right">${cfg.apiKeySet || cfg.api_key_set ? 'Set (masked)' : 'Not set'}</dd>
        </div>
        <div class="flex justify-between gap-3">
          <dt class="text-pencil dark:text-dark-muted">Timeout / Retries</dt>
          <dd class="text-ink dark:text-dark-text text-right">${escapeHtml(cfg.timeoutSeconds ?? cfg.timeout_seconds ?? 60)}s / ${escapeHtml(cfg.maxRetries ?? cfg.max_retries ?? 3)}</dd>
        </div>
      </dl>
    </div>
  `;
}

function renderEnums(schemaConfig = {}) {
  const grid = document.getElementById('enums-grid');
  if (!grid) return;

  const groups = [
    { label: 'CONFIRMED TYPES', items: schemaConfig.confirmedQuestionTypes || ['MCQ_SINGLE'] },
    { label: 'EXTENDED TYPES', items: schemaConfig.extendedQuestionTypes || [] },
    { label: 'ALLOWED DIFFICULTIES', items: schemaConfig.allowedDifficulties || [] },
    { label: 'ALLOWED EXAMS', items: schemaConfig.allowedExams || [] },
    { label: 'ALLOWED CLASSES', items: schemaConfig.allowedClasses || [] },
    { label: 'ALLOWED SUBJECTS', items: schemaConfig.allowedSubjects || [] },
  ];

  grid.innerHTML = groups
    .map(
      (g) => `
      <div class="paper-subcard p-4 space-y-2">
        <p class="micro-label">${escapeHtml(g.label)}</p>
        <div class="flex flex-wrap gap-1.5">
          ${
            g.items.length
              ? g.items.map((item) => `<span class="paper-chip border-gridline dark:border-dark-border text-ink dark:text-dark-text">${escapeHtml(item)}</span>`).join('')
              : `<span class="font-mono text-xs text-pencil dark:text-dark-muted">None</span>`
          }
        </div>
      </div>
    `
    )
    .join('');
}

async function init() {
  renderHeader('settings');
  renderFooter();

  const errEl = document.getElementById('settings-error');
  try {
    const [health, settings] = await Promise.all([
      api.getHealth().catch(() => null),
      api.getSettings(),
    ]);

    if (health) {
      setHeaderHealth(Boolean(health.ok), health.qwen?.configured ? 'AI Ready' : 'Offline Mode');
    }

    const pv = document.getElementById('prompt-versions-text');
    if (pv) {
      pv.textContent = `Purifier Prompt: ${settings.promptVersion || 'qwen-purifier-v1.0.0'} · Verifier Prompt: ${
        settings.verifierPromptVersion || 'blind-verifier-v1.0.0'
      }`;
    }

    const provGrid = document.getElementById('providers-grid');
    if (provGrid) {
      provGrid.innerHTML =
        renderProviderCard('Qwen Purifier', settings.qwen || {}) +
        renderProviderCard('Blind AI Verifier', settings.verifier || {});
    }

    renderEnums(settings.schemaConfig || {});

    const viewer = document.getElementById('schema-json-viewer');
    if (viewer) {
      viewer.textContent = JSON.stringify(settings.targetJsonSchema || {}, null, 2);
    }
  } catch (err) {
    if (errEl) {
      errEl.textContent = `Failed to load settings: ${err.message}`;
      errEl.classList.remove('hidden');
    }
    showToast(err.message, 'error');
  }
}

document.addEventListener('DOMContentLoaded', init);
