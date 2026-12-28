import { api } from './api.js';
import {
  renderHeader,
  renderFooter,
  setHeaderHealth,
  escapeHtml,
  showToast,
  statusChip,
  examChip,
  renderMath,
} from './ui.js';

let records = [];
let currentIndex = 0;

function getPurified(rec) {
  return rec.purified || rec.normalized || rec.question || {};
}

function getRaw(rec) {
  return rec.raw || rec.original || {};
}

function renderRecord(rec) {
  const headerCard = document.getElementById('record-header-card');
  const origView = document.getElementById('original-view');
  const purView = document.getElementById('purified-view');
  const candBadges = document.getElementById('candidate-badges');
  const checksGrid = document.getElementById('verification-checks-grid');
  const auditView = document.getElementById('audit-log-view');

  const p = getPurified(rec);
  const raw = getRaw(rec);
  const rights = rec.rights || {};
  const ver = rec.verification || {};

  if (headerCard) {
    headerCard.innerHTML = `
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-mono text-xs font-semibold text-ink dark:text-dark-text">ID: ${escapeHtml(rec.recordId || rec.id)}</span>
        ${examChip(p.exam)}
        ${statusChip(rec.decision || 'REVIEW_REQUIRED')}
        ${statusChip(rights.status || rec.rightsStatus || 'COPYRIGHT_UNKNOWN')}
      </div>
      <div class="font-mono text-xs text-pencil dark:text-dark-muted">
        Score: <strong class="text-ink dark:text-dark-text">${escapeHtml(ver.score ?? rec.qualityScore ?? '-')}</strong>
        &middot; Source: ${escapeHtml(rec.sourceFilename || rec.datasetId || '-')}
      </div>
    `;
  }

  if (origView) {
    const rawOpts = Array.isArray(raw.options) ? raw.options : [];
    origView.innerHTML = `
      <div class="space-y-1">
        <p class="micro-label">QUESTION</p>
        <p class="font-serif text-ink dark:text-dark-text leading-relaxed">${escapeHtml(raw.question || raw.stem || JSON.stringify(raw))}</p>
      </div>
      ${
        rawOpts.length
          ? `<div class="space-y-1">
              <p class="micro-label">OPTIONS</p>
              <ul class="space-y-1 font-serif text-sm text-graphite dark:text-dark-text">
                ${rawOpts.map((o, idx) => `<li><span class="font-mono text-xs text-pencil mr-2">${String.fromCharCode(65 + idx)}.</span>${escapeHtml(o)}</li>`).join('')}
              </ul>
            </div>`
          : ''
      }
      <div class="grid grid-cols-2 gap-3 pt-2 border-t border-gridline dark:border-dark-border font-mono text-xs">
        <div><span class="text-pencil dark:text-dark-muted">Answer:</span> ${escapeHtml(raw.correctAnswer ?? raw.answer ?? '-')}</div>
        <div><span class="text-pencil dark:text-dark-muted">Subject:</span> ${escapeHtml(raw.subject ?? '-')}</div>
      </div>
    `;
    renderMath(origView);
  }

  if (candBadges) {
    const badges = [];
    if (p.verified) badges.push(statusChip('VERIFIED'));
    if (rec.answerIsAiCandidate || p.answer_is_ai_candidate) badges.push(statusChip('AI_ANSWER_CANDIDATE'));
    if (rec.explanationIsAiCandidate || p.explanation_is_ai_candidate) badges.push(statusChip('AI_EXPLANATION_CANDIDATE'));
    candBadges.innerHTML = badges.join('');
  }

  if (purView) {
    const opts = Array.isArray(p.options) ? p.options : [];
    purView.innerHTML = `
      <div class="space-y-1">
        <p class="micro-label">QUESTION</p>
        <p class="font-serif text-ink dark:text-dark-text leading-relaxed">${escapeHtml(p.question || '-')}</p>
      </div>
      ${
        opts.length
          ? `<div class="space-y-1">
              <p class="micro-label">OPTIONS</p>
              <ul class="space-y-1 font-serif text-sm text-graphite dark:text-dark-text">
                ${opts.map((o, idx) => `<li><span class="font-mono text-xs text-pencil mr-2">${String.fromCharCode(65 + idx)}.</span>${escapeHtml(o)}</li>`).join('')}
              </ul>
            </div>`
          : ''
      }
      <div class="space-y-1">
        <p class="micro-label">CORRECT ANSWER</p>
        <p class="font-mono text-sm font-semibold text-emerald-700 dark:text-emerald-400">${escapeHtml(p.correctAnswer || '-')}</p>
      </div>
      <div class="space-y-1">
        <p class="micro-label">EXPLANATION</p>
        <p class="font-serif text-sm text-graphite dark:text-dark-text leading-relaxed">${escapeHtml(p.explanation || '-')}</p>
      </div>
    `;
    renderMath(purView);
  }

  if (checksGrid) {
    const layers = ver.checks || ver.layers || [];
    if (Array.isArray(layers) && layers.length) {
      checksGrid.innerHTML = layers
        .map(
          (chk) => `
          <div class="paper-subcard p-3 space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono text-xs font-semibold text-ink dark:text-dark-text">${escapeHtml(chk.name || chk.layer || 'Check')}</span>
              ${statusChip(chk.status || (chk.passed ? 'PASS' : 'FAIL'))}
            </div>
            <p class="font-mono text-xs text-pencil dark:text-dark-muted">${escapeHtml(chk.message || chk.detail || '')}</p>
          </div>
        `
        )
        .join('');
    } else {
      const fallbackChecks = [
        { name: 'Schema & Structure', status: ver.structuralPassed === false ? 'FAIL' : 'PASS' },
        { name: 'Math Consistency', status: ver.mathStatus || (ver.mathPassed === false ? 'FAIL' : 'PASS') },
        { name: 'Duplicate Gate', status: rec.duplicate?.status || 'UNIQUE' },
        { name: 'Rights & Provenance', status: rights.status || rec.rightsStatus || 'COPYRIGHT_UNKNOWN' },
      ];
      checksGrid.innerHTML = fallbackChecks
        .map(
          (c) => `
          <div class="paper-subcard p-3 flex items-center justify-between gap-2">
            <span class="font-mono text-xs font-semibold text-ink dark:text-dark-text">${escapeHtml(c.name)}</span>
            ${statusChip(c.status)}
          </div>
        `
        )
        .join('');
    }
  }

  // Populate edit form
  document.getElementById('edit-exam').value = p.exam || '';
  document.getElementById('edit-class').value = p.class || '';
  document.getElementById('edit-subject').value = p.subject || '';
  document.getElementById('edit-topic').value = p.topic || '';
  document.getElementById('edit-difficulty').value = p.difficulty || 'Moderate';
  document.getElementById('edit-question').value = p.question || '';
  document.getElementById('edit-options').value = Array.isArray(p.options) ? p.options.join('\n') : '';
  document.getElementById('edit-answer').value = p.correctAnswer || '';
  document.getElementById('edit-type').value = p.type || 'MCQ_SINGLE';
  document.getElementById('edit-explanation').value = p.explanation || '';
  document.getElementById('edit-rights-status').value = rights.status || rec.rightsStatus || 'COPYRIGHT_UNKNOWN';
  document.getElementById('edit-rights-evidence').value = rights.evidence || rec.rightsEvidence || '';

  if (auditView) {
    const logs = rec.auditTrail || rec.auditLog || [];
    if (!logs.length) {
      auditView.innerHTML = `<p class="text-pencil dark:text-dark-muted">No human review actions recorded for this item yet.</p>`;
    } else {
      auditView.innerHTML = logs
        .map(
          (entry) => `
          <div class="paper-subcard p-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1">
            <span><strong>${escapeHtml(entry.reviewer || 'reviewer')}</strong> &rarr; ${escapeHtml(entry.decision || entry.action || '')} ${entry.notes ? `(${escapeHtml(entry.notes)})` : ''}</span>
            <span class="text-pencil dark:text-dark-muted">${escapeHtml(entry.timestamp || '')}</span>
          </div>
        `
        )
        .join('');
    }
  }
}

function syncSelection(idx) {
  const emptyEl = document.getElementById('review-empty');
  const wsEl = document.getElementById('review-workspace');
  const sel = document.getElementById('record-selector');
  const badge = document.getElementById('record-count-badge');

  if (badge) badge.textContent = String(records.length);

  if (!records.length) {
    emptyEl?.classList.remove('hidden');
    wsEl?.classList.add('hidden');
    if (sel) sel.innerHTML = '<option value="">No records</option>';
    return;
  }

  emptyEl?.classList.add('hidden');
  wsEl?.classList.remove('hidden');

  currentIndex = Math.max(0, Math.min(idx, records.length - 1));
  if (sel) {
    sel.innerHTML = records
      .map((r, i) => {
        const p = getPurified(r);
        return `<option value="${i}">${escapeHtml(r.recordId || r.id)} — ${escapeHtml(String(p.question || '').slice(0, 55))}</option>`;
      })
      .join('');
    sel.value = String(currentIndex);
  }

  renderRecord(records[currentIndex]);
}

async function loadQueue(category = '') {
  try {
    const res = await api.getReviewRecords(category);
    records = res.records || [];
    syncSelection(0);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function submitDecision(decision) {
  if (!records.length) return;
  const rec = records[currentIndex];
  const errEl = document.getElementById('review-form-error');
  errEl?.classList.add('hidden');

  const optsRaw = document.getElementById('edit-options').value;
  const options = optsRaw
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

  const payload = {
    decision,
    reviewer: document.getElementById('edit-reviewer').value.trim() || 'curator',
    notes: document.getElementById('edit-notes').value.trim(),
    rightsStatus: document.getElementById('edit-rights-status').value,
    rightsEvidence: document.getElementById('edit-rights-evidence').value.trim(),
    updates: {
      exam: document.getElementById('edit-exam').value.trim(),
      class: document.getElementById('edit-class').value.trim(),
      subject: document.getElementById('edit-subject').value.trim(),
      topic: document.getElementById('edit-topic').value.trim(),
      difficulty: document.getElementById('edit-difficulty').value,
      question: document.getElementById('edit-question').value.trim(),
      options,
      correctAnswer: document.getElementById('edit-answer').value.trim(),
      type: document.getElementById('edit-type').value.trim(),
      explanation: document.getElementById('edit-explanation').value.trim(),
    },
  };

  try {
    const res = await api.submitReviewAction(rec.recordId || rec.id, payload);
    if (res.record) {
      records[currentIndex] = res.record;
      renderRecord(res.record);
    }
    showToast(`Saved decision: ${decision}`, 'success');
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
    showToast(err.message, 'error');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  renderHeader('review');
  renderFooter();
  api.getHealth().then((h) => setHeaderHealth(Boolean(h.ok), h.qwen?.configured ? 'AI Ready' : 'Offline Mode')).catch(() => {});

  loadQueue('');

  document.getElementById('category-filter')?.addEventListener('change', (e) => {
    loadQueue(e.target.value);
  });

  document.getElementById('record-selector')?.addEventListener('change', (e) => {
    syncSelection(Number(e.target.value));
  });

  document.getElementById('prev-record-btn')?.addEventListener('click', () => {
    if (currentIndex > 0) syncSelection(currentIndex - 1);
  });

  document.getElementById('next-record-btn')?.addEventListener('click', () => {
    if (currentIndex < records.length - 1) syncSelection(currentIndex + 1);
  });

  document.querySelectorAll('[data-decision]').forEach((btn) => {
    btn.addEventListener('click', () => submitDecision(btn.getAttribute('data-decision')));
  });
});
