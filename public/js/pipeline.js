import { api } from './api.js';
import {
  renderHeader,
  renderFooter,
  setHeaderHealth,
  renderStepper,
  escapeHtml,
  showToast,
  statusChip,
  examChip,
} from './ui.js';

const STEPS = ['Extracting', 'Purifying', 'Verifying', 'Ready'];

let sessionMapping = {};

function populateSelect(id, items, defaultVal) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = items
    .map((v) => `<option value="${escapeHtml(v)}" ${v === defaultVal ? 'selected' : ''}>${escapeHtml(v)}</option>`)
    .join('');
}

function renderResults(summary = {}, records = []) {
  const sec = document.getElementById('pipeline-results-section');
  const strip = document.getElementById('pipeline-summary-strip');
  const tableWrap = document.getElementById('pipeline-results-table');
  if (!sec || !strip || !tableWrap) return;

  sec.classList.remove('hidden');

  const total = summary.total ?? records.length;
  const approved = summary.approved ?? summary.approvedForStaging ?? records.filter((r) => r.decision === 'APPROVED_FOR_STAGING').length;
  const review = summary.review ?? summary.reviewRequired ?? records.filter((r) => r.decision === 'REVIEW_REQUIRED').length;
  const rejected = summary.rejected ?? records.filter((r) => r.decision === 'REJECTED').length;

  strip.innerHTML = [
    { label: 'PROCESSED', val: total },
    { label: 'APPROVED', val: approved },
    { label: 'REVIEW REQUIRED', val: review },
    { label: 'REJECTED', val: rejected },
  ]
    .map(
      (s) => `
      <div class="paper-subcard p-3">
        <p class="micro-label">${escapeHtml(s.label)}</p>
        <p class="font-display font-bold text-2xl text-ink dark:text-dark-text">${escapeHtml(s.val)}</p>
      </div>
    `
    )
    .join('');

  if (!records.length) {
    tableWrap.innerHTML = `<p class="font-mono text-xs text-pencil dark:text-dark-muted">No records returned.</p>`;
    return;
  }

  tableWrap.innerHTML = `
    <table class="paper-table">
      <thead>
        <tr>
          <th>ID</th>
          <th>Question</th>
          <th>Exam / Subject</th>
          <th>Duplicate</th>
          <th>Decision</th>
          <th>Score</th>
        </tr>
      </thead>
      <tbody>
        ${records
          .map((r) => {
            const p = r.purified || r.question || r;
            const qText = p.question || r.raw?.question || '-';
            const dupStatus = r.duplicate?.status || r.duplicateStatus || 'UNIQUE';
            const score = r.verification?.score ?? r.qualityScore ?? r.score ?? '-';
            return `
              <tr>
                <td class="font-mono text-xs text-pencil dark:text-dark-muted whitespace-nowrap">${escapeHtml(r.recordId || r.id || '-')}</td>
                <td class="text-sm text-ink dark:text-dark-text max-w-md">${escapeHtml(String(qText).slice(0, 140))}</td>
                <td class="space-y-1">${examChip(p.exam)} <span class="font-mono text-xs text-pencil dark:text-dark-muted block">${escapeHtml(p.subject || '-')}</span></td>
                <td>${statusChip(dupStatus)}</td>
                <td>${statusChip(r.decision || 'REVIEW_REQUIRED')}</td>
                <td class="font-mono text-xs font-semibold text-ink dark:text-dark-text">${escapeHtml(score)}</td>
              </tr>
            `;
          })
          .join('')}
      </tbody>
    </table>
  `;
}

async function init() {
  renderHeader('pipeline');
  renderFooter();

  const stepperHost = document.getElementById('pipeline-stepper-host');
  renderStepper(stepperHost, STEPS, 0, 'Select a dataset and configure options to start.');

  const urlParams = new URLSearchParams(window.location.search);
  const queryDatasetId = urlParams.get('datasetId');

  try {
    const rawSession = sessionStorage.getItem('piqbp_active_dataset');
    if (rawSession) {
      const parsed = JSON.parse(rawSession);
      sessionMapping = parsed.mapping || {};
    }
  } catch {
    sessionMapping = {};
  }

  try {
    const [health, dsData, settings] = await Promise.all([
      api.getHealth().catch(() => null),
      api.getDatasets().catch(() => ({ datasets: [] })),
      api.getSettings().catch(() => null),
    ]);

    if (health) {
      setHeaderHealth(Boolean(health.ok), health.qwen?.configured ? 'AI Ready' : 'Offline Mode');
      const qwenHint = document.getElementById('qwen-status-hint');
      const verHint = document.getElementById('verifier-status-hint');
      const qwenChk = document.getElementById('toggle-qwen');
      const verChk = document.getElementById('toggle-verifier');

      if (qwenHint) {
        qwenHint.textContent = health.qwen?.configured
          ? `Configured (${health.qwen.model || 'Qwen'})`
          : 'Not configured in .env (disabled)';
      }
      if (verHint) {
        verHint.textContent = health.verifier?.configured
          ? `Configured (${health.verifier.model || 'Verifier'})`
          : 'Not configured in .env (disabled)';
      }
      if (qwenChk && !health.qwen?.configured) qwenChk.disabled = true;
      if (verChk && !health.verifier?.configured) verChk.disabled = true;
    }

    const dsSelect = document.getElementById('pipeline-dataset');
    const datasets = dsData.datasets || [];
    if (dsSelect) {
      if (!datasets.length) {
        dsSelect.innerHTML = `<option value="">No uploaded datasets found — upload one first</option>`;
      } else {
        dsSelect.innerHTML = datasets
          .map(
            (d) =>
              `<option value="${escapeHtml(d.datasetId)}">${escapeHtml(d.filename)} (${escapeHtml(
                d.recordCount ?? 0
              )} rows)</option>`
          )
          .join('');
        const targetId = queryDatasetId || dsData.activeDatasetId || datasets[datasets.length - 1].datasetId;
        dsSelect.value = targetId;
      }
    }

    const sc = settings?.schemaConfig || {};
    populateSelect('def-exam', sc.allowedExams || ['jee', 'neet', 'cbse', 'board', 'olympiad', 'other'], 'jee');
    populateSelect('def-class', sc.allowedClasses || ['11', '12', '10', '9', 'undergraduate', 'other'], '12');
    populateSelect(
      'def-subject',
      sc.allowedSubjects || ['Physics', 'Chemistry', 'Mathematics', 'Biology', 'Computer Science', 'General'],
      'Physics'
    );
    populateSelect('def-difficulty', sc.allowedDifficulties || ['Easy', 'Moderate', 'Hard'], 'Moderate');
    populateSelect(
      'def-type',
      sc.allKnownQuestionTypes || ['MCQ_SINGLE', 'MCQ_MULTI', 'NUMERICAL', 'TRUE_FALSE', 'SUBJECTIVE', 'ASSERTION_REASON'],
      'MCQ_SINGLE'
    );
  } catch (err) {
    showToast(err.message, 'error');
  }

  const form = document.getElementById('pipeline-form');
  const runBtn = document.getElementById('run-pipeline-btn');
  const errEl = document.getElementById('pipeline-error');

  const executePipeline = async () => {
    errEl?.classList.add('hidden');
    const datasetId = document.getElementById('pipeline-dataset')?.value;
    if (!datasetId) {
      if (errEl) {
        errEl.textContent = 'No dataset selected. Please upload a dataset first.';
        errEl.classList.remove('hidden');
      }
      return;
    }

    const payload = {
      datasetId,
      mapping: sessionMapping,
      useQwen: Boolean(document.getElementById('toggle-qwen')?.checked),
      useVerifier: Boolean(document.getElementById('toggle-verifier')?.checked),
      defaultRightsStatus: document.getElementById('default-rights-status')?.value || 'COPYRIGHT_UNKNOWN',
      defaultRightsEvidence: document.getElementById('default-rights-evidence')?.value?.trim() || '',
      defaults: {
        exam: document.getElementById('def-exam')?.value || 'jee',
        class: document.getElementById('def-class')?.value || '12',
        subject: document.getElementById('def-subject')?.value || 'Physics',
        difficulty: document.getElementById('def-difficulty')?.value || 'Moderate',
        type: document.getElementById('def-type')?.value || 'MCQ_SINGLE',
      },
    };

    runBtn.disabled = true;
    runBtn.textContent = 'Running...';

    renderStepper(stepperHost, STEPS, 1, 'Purifying and normalizing extracted questions...');
    const verifyTimer = setTimeout(() => {
      renderStepper(stepperHost, STEPS, 2, 'Running 6-layer verification and duplicate detection...');
    }, 600);

    try {
      const res = await api.runPipeline(payload);
      clearTimeout(verifyTimer);
      renderStepper(stepperHost, STEPS, 4, `Completed: ${(res.records || []).length} question(s) processed.`);
      renderResults(res.summary || {}, res.records || []);
      showToast('Pipeline completed successfully.', 'success');
    } catch (err) {
      clearTimeout(verifyTimer);
      renderStepper(stepperHost, STEPS, 2, 'Pipeline halted due to an error.', err.message, executePipeline);
      if (errEl) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
      showToast(err.message, 'error');
    } finally {
      runBtn.disabled = false;
      runBtn.textContent = 'Run Pipeline';
    }
  };

  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    executePipeline();
  });
}

document.addEventListener('DOMContentLoaded', init);
