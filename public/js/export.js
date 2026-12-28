import { api } from './api.js';
import {
  renderHeader,
  renderFooter,
  setHeaderHealth,
  escapeHtml,
  showToast,
  statusChip,
} from './ui.js';

let selectedFormat = 'json';
let lastExportResult = null;

function setFormat(fmt) {
  selectedFormat = fmt;
  document.querySelectorAll('[data-format]').forEach((btn) => {
    const active = btn.getAttribute('data-format') === fmt;
    btn.className = active ? 'btn-primary' : 'btn-secondary';
    btn.setAttribute('aria-pressed', String(active));
  });
}

function renderExportResult(res) {
  lastExportResult = res;
  const sec = document.getElementById('export-output-section');
  const badge = document.getElementById('export-schema-badge');
  const meta = document.getElementById('export-meta-text');
  const warnWrap = document.getElementById('export-warnings');
  const pre = document.getElementById('export-payload-pre');

  sec?.classList.remove('hidden');

  if (badge) {
    badge.innerHTML = statusChip(res.schemaValid === false ? 'INVALID' : 'VALID');
  }
  if (meta) {
    const parts = [
      `File: ${res.filename || 'export.json'}`,
      `Exported: ${res.exportedCount ?? 0}`,
      `Skipped: ${res.skippedCount ?? 0}`,
    ];
    if (res.savedPath) parts.push(`Saved: ${res.savedPath}`);
    meta.textContent = parts.join(' · ');
  }

  if (warnWrap) {
    const errs = [...(res.validationErrors || []), ...(res.skippedReasons || [])];
    if (errs.length) {
      warnWrap.classList.remove('hidden');
      warnWrap.innerHTML = errs
        .map((e) => `<div class="border-l-2 border-examred pl-3 py-1 font-mono text-xs text-examred">${escapeHtml(typeof e === 'string' ? e : JSON.stringify(e))}</div>`)
        .join('');
    } else {
      warnWrap.classList.add('hidden');
      warnWrap.innerHTML = '';
    }
  }

  if (pre) {
    const content = typeof res.content === 'string' ? res.content : JSON.stringify(res.content ?? res, null, 2);
    pre.textContent = content;
  }
}

async function runExport(saveToReports = false) {
  const errEl = document.getElementById('export-error');
  errEl?.classList.add('hidden');

  const subset = document.getElementById('export-subset')?.value || 'approved';
  const format = subset === 'report' ? 'json' : selectedFormat;

  const btn = saveToReports
    ? document.getElementById('save-report-btn')
    : document.getElementById('preview-export-btn');
  const origText = btn?.textContent || '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = saveToReports ? 'Saving...' : 'Generating...';
  }

  try {
    const res = await api.exportRecords({ subset, format, saveToReports });
    renderExportResult(res);
    showToast(
      saveToReports
        ? `Saved export to ${res.savedPath || 'reports/'}.`
        : `Generated ${format.toUpperCase()} preview.`,
      'success'
    );
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
    showToast(err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

function downloadLastExport() {
  if (!lastExportResult) return;
  const content =
    typeof lastExportResult.content === 'string'
      ? lastExportResult.content
      : JSON.stringify(lastExportResult.content ?? {}, null, 2);
  const blob = new Blob([content], { type: lastExportResult.mimeType || 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = lastExportResult.filename || `pi-qbp-export.${selectedFormat}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

document.addEventListener('DOMContentLoaded', () => {
  renderHeader('export');
  renderFooter();
  api.getHealth().then((h) => setHeaderHealth(Boolean(h.ok), h.qwen?.configured ? 'AI Ready' : 'Offline Mode')).catch(() => {});

  setFormat('json');

  document.querySelectorAll('[data-format]').forEach((btn) => {
    btn.addEventListener('click', () => setFormat(btn.getAttribute('data-format')));
  });

  document.getElementById('preview-export-btn')?.addEventListener('click', () => runExport(false));
  document.getElementById('save-report-btn')?.addEventListener('click', () => runExport(true));
  document.getElementById('download-export-btn')?.addEventListener('click', downloadLastExport);
});
