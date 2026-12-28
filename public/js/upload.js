import { api } from './api.js';
import {
  renderHeader,
  renderFooter,
  setHeaderHealth,
  escapeHtml,
  showToast,
} from './ui.js';

const TARGET_FIELDS = [
  { key: 'question', label: 'Question Text *' },
  { key: 'options', label: 'Options (List / Columns)' },
  { key: 'correctAnswer', label: 'Correct Answer' },
  { key: 'explanation', label: 'Explanation / Solution' },
  { key: 'exam', label: 'Exam' },
  { key: 'class', label: 'Class / Grade' },
  { key: 'subject', label: 'Subject' },
  { key: 'topic', label: 'Topic' },
  { key: 'difficulty', label: 'Difficulty' },
  { key: 'type', label: 'Question Type' },
  { key: 'rightsStatus', label: 'Rights Status' },
  { key: 'rightsEvidence', label: 'Rights Evidence' },
];

let datasets = [];
let activeDataset = null;

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function saveSessionState(ds, mappingOverride = null) {
  if (!ds) return;
  const payload = {
    datasetId: ds.datasetId,
    filename: ds.filename,
    mapping: mappingOverride || ds.mapping || {},
  };
  sessionStorage.setItem('piqbp_active_dataset', JSON.stringify(payload));
}

function renderDatasetSelector() {
  const sec = document.getElementById('datasets-section');
  const sel = document.getElementById('dataset-select');
  if (!sec || !sel) return;

  if (!datasets.length) {
    sec.classList.add('hidden');
    return;
  }

  sec.classList.remove('hidden');
  sel.innerHTML = datasets
    .map(
      (ds) =>
        `<option value="${escapeHtml(ds.datasetId)}">${escapeHtml(ds.filename)} (${escapeHtml(
          ds.recordCount ?? 0
        )} rows)</option>`
    )
    .join('');

  if (activeDataset) {
    sel.value = activeDataset.datasetId;
  }
}

function renderFileInfo(ds) {
  const grid = document.getElementById('file-info-grid');
  if (!grid) return;

  const items = [
    { label: 'FILENAME', value: ds.filename || '-' },
    { label: 'FORMAT & SIZE', value: `${(ds.fileFormat || '-').toUpperCase()} · ${formatBytes(ds.fileSizeBytes)}` },
    { label: 'RECORDS PARSED', value: String(ds.recordCount ?? 0) },
    { label: 'SHA-256', value: ds.fileSha256 ? `${ds.fileSha256.slice(0, 16)}...` : '-', full: ds.fileSha256 || '' },
  ];

  grid.innerHTML = items
    .map(
      (item) => `
      <div class="paper-subcard p-3 space-y-1">
        <p class="micro-label">${escapeHtml(item.label)}</p>
        <p class="font-mono text-xs sm:text-sm font-semibold text-ink dark:text-dark-text break-all" ${
          item.full ? `title="${escapeHtml(item.full)}"` : ''
        }>${escapeHtml(item.value)}</p>
      </div>
    `
    )
    .join('');

  const sheetWrap = document.getElementById('sheet-selector-wrap');
  const sheetSel = document.getElementById('sheet-select');
  if (sheetWrap && sheetSel) {
    const sheets = ds.sheetNames || [];
    if (sheets.length > 1) {
      sheetWrap.classList.remove('hidden');
      sheetSel.innerHTML = sheets
        .map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`)
        .join('');
      if (ds.selectedSheet) sheetSel.value = ds.selectedSheet;
    } else {
      sheetWrap.classList.add('hidden');
    }
  }

  const warnWrap = document.getElementById('dataset-warnings');
  if (warnWrap) {
    const warnings = ds.warnings || [];
    if (warnings.length) {
      warnWrap.classList.remove('hidden');
      warnWrap.innerHTML = warnings
        .map(
          (w) =>
            `<div class="border-l-2 border-examred pl-3 py-1 font-mono text-xs text-examred">${escapeHtml(w)}</div>`
        )
        .join('');
    } else {
      warnWrap.classList.add('hidden');
      warnWrap.innerHTML = '';
    }
  }
}

function renderAnalysis(ds) {
  const grid = document.getElementById('analysis-grid');
  if (!grid) return;

  const analysis = ds.analysis || {};
  const missingness = analysis.missingness || analysis.missingCounts || {};
  const duplicates = analysis.duplicates || analysis.duplicateCount || analysis.exactDuplicates || 0;
  const flags = analysis.formattingFlags || analysis.flags || [];

  const missingEntries = Object.entries(missingness).filter(([, count]) => Number(count) > 0);
  const dupCount = typeof duplicates === 'object' ? duplicates.exact ?? duplicates.total ?? 0 : duplicates;

  grid.innerHTML = `
    <div class="paper-subcard p-4 space-y-2">
      <p class="micro-label">MISSINGNESS</p>
      ${
        missingEntries.length
          ? `<ul class="space-y-1 font-mono text-xs text-ink dark:text-dark-text">
              ${missingEntries
                .slice(0, 8)
                .map(([col, cnt]) => `<li class="flex justify-between gap-2"><span>${escapeHtml(col)}</span><span class="text-examred font-semibold">${escapeHtml(cnt)} missing</span></li>`)
                .join('')}
            </ul>`
          : `<p class="font-mono text-xs text-emerald-700 dark:text-emerald-400">No missing values detected in mapped columns.</p>`
      }
    </div>

    <div class="paper-subcard p-4 space-y-2">
      <p class="micro-label">DUPLICATE SCAN</p>
      <p class="font-display font-bold text-2xl text-ink dark:text-dark-text">${escapeHtml(dupCount)}</p>
      <p class="font-mono text-xs text-pencil dark:text-dark-muted">Exact duplicate stems flagged in batch</p>
    </div>

    <div class="paper-subcard p-4 space-y-2">
      <p class="micro-label">FORMATTING FLAGS</p>
      ${
        flags.length
          ? `<ul class="space-y-1 font-mono text-xs text-jeeblue dark:text-blue-300">
              ${flags.slice(0, 6).map((f) => `<li>&bull; ${escapeHtml(typeof f === 'string' ? f : f.message || JSON.stringify(f))}</li>`).join('')}
            </ul>`
          : `<p class="font-mono text-xs text-emerald-700 dark:text-emerald-400">No formatting anomalies flagged.</p>`
      }
    </div>
  `;
}

function renderPreview(ds) {
  const wrap = document.getElementById('preview-table-wrap');
  const label = document.getElementById('preview-count-label');
  if (!wrap) return;

  const rows = ds.previewRows || [];
  const cols = ds.columns?.length ? ds.columns : rows.length ? Object.keys(rows[0]) : [];
  if (label) {
    label.textContent = `Showing ${rows.length} of ${ds.recordCount ?? rows.length} rows`;
  }

  if (!rows.length || !cols.length) {
    wrap.innerHTML = `<p class="font-mono text-xs text-pencil dark:text-dark-muted">No preview rows available.</p>`;
    return;
  }

  wrap.innerHTML = `
    <table class="paper-table">
      <thead>
        <tr>
          ${cols.map((c) => `<th class="whitespace-nowrap">${escapeHtml(c)}</th>`).join('')}
        </tr>
      </thead>
      <tbody>
        ${rows
          .slice(0, 10)
          .map(
            (row) => `
          <tr>
            ${cols
              .map((c) => {
                const val = row[c];
                const str = val === null || val === undefined ? '' : typeof val === 'object' ? JSON.stringify(val) : String(val);
                return `<td class="font-mono text-xs text-graphite dark:text-dark-text max-w-xs truncate" title="${escapeHtml(str)}">${escapeHtml(str.slice(0, 120))}</td>`;
              })
              .join('')}
          </tr>
        `
          )
          .join('')}
      </tbody>
    </table>
  `;
}

function renderMappingForm(ds) {
  const grid = document.getElementById('mapping-fields-grid');
  if (!grid) return;

  const cols = ds.columns || [];
  const current = ds.mapping || {};

  grid.innerHTML = TARGET_FIELDS.map((f) => {
    const selected = current[f.key] || '';
    const optionsHtml = [
      `<option value="">-- Unmapped / Use Default --</option>`,
      ...cols.map(
        (c) => `<option value="${escapeHtml(c)}" ${c === selected ? 'selected' : ''}>${escapeHtml(c)}</option>`
      ),
    ].join('');

    return `
      <div class="space-y-1">
        <label for="map-${escapeHtml(f.key)}" class="micro-label block">${escapeHtml(f.label)}</label>
        <select id="map-${escapeHtml(f.key)}" name="${escapeHtml(f.key)}" class="paper-select">
          ${optionsHtml}
        </select>
      </div>
    `;
  }).join('');
}

function readMappingFromForm() {
  const mapping = {};
  TARGET_FIELDS.forEach((f) => {
    const el = document.getElementById(`map-${f.key}`);
    if (el && el.value) {
      mapping[f.key] = el.value;
    }
  });
  return mapping;
}

function selectDataset(ds) {
  activeDataset = ds;
  renderDatasetSelector();
  renderFileInfo(ds);
  renderAnalysis(ds);
  renderPreview(ds);
  renderMappingForm(ds);
  saveSessionState(ds);
}

async function init() {
  renderHeader('upload');
  renderFooter();

  api.getHealth().then((h) => setHeaderHealth(Boolean(h.ok), h.qwen?.configured ? 'AI Ready' : 'Offline Mode')).catch(() => {});

  try {
    const existing = await api.getDatasets();
    datasets = existing.datasets || [];
    if (datasets.length) {
      const preferred =
        datasets.find((d) => d.datasetId === existing.activeDatasetId) || datasets[datasets.length - 1];
      selectDataset(preferred);
    }
  } catch {
    // Ignore if no datasets yet
  }

  const form = document.getElementById('upload-form');
  const fileInput = document.getElementById('file-input');
  const submitBtn = document.getElementById('upload-submit-btn');
  const errEl = document.getElementById('upload-error');

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl?.classList.add('hidden');

    const files = fileInput?.files;
    if (!files || !files.length) {
      if (errEl) {
        errEl.textContent = 'Please select at least one file to upload.';
        errEl.classList.remove('hidden');
      }
      return;
    }

    const fd = new FormData();
    for (const file of files) {
      fd.append('files', file);
    }

    const origText = submitBtn.textContent;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Uploading...';

    try {
      const res = await api.uploadFiles(fd);
      const uploaded = res.datasets || (res.dataset ? [res.dataset] : []);
      if (!uploaded.length) {
        throw new Error('Server returned no parsed datasets.');
      }
      datasets = [...datasets.filter((d) => !uploaded.some((u) => u.datasetId === d.datasetId)), ...uploaded];
      selectDataset(uploaded[0]);
      showToast(`Uploaded ${uploaded.length} dataset(s) successfully.`, 'success');
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
      showToast(err.message, 'error');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = origText;
    }
  });

  document.getElementById('dataset-select')?.addEventListener('change', (e) => {
    const found = datasets.find((d) => d.datasetId === e.target.value);
    if (found) selectDataset(found);
  });

  document.getElementById('apply-sheet-btn')?.addEventListener('click', async () => {
    if (!activeDataset) return;
    const sheetSel = document.getElementById('sheet-select');
    const btn = document.getElementById('apply-sheet-btn');
    if (!sheetSel) return;

    btn.disabled = true;
    btn.textContent = 'Loading...';
    try {
      const updated = await api.selectDatasetSheet(activeDataset.datasetId, sheetSel.value);
      activeDataset = { ...activeDataset, ...updated };
      datasets = datasets.map((d) => (d.datasetId === activeDataset.datasetId ? activeDataset : d));
      selectDataset(activeDataset);
      showToast(`Loaded sheet "${sheetSel.value}".`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Load Sheet';
    }
  });

  document.getElementById('save-mapping-btn')?.addEventListener('click', () => {
    if (!activeDataset) return;
    const mapping = readMappingFromForm();
    activeDataset.mapping = mapping;
    saveSessionState(activeDataset, mapping);
    showToast('Column mapping saved for pipeline.', 'success');
  });

  document.getElementById('mapping-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!activeDataset) return;
    const mapping = readMappingFromForm();
    activeDataset.mapping = mapping;
    saveSessionState(activeDataset, mapping);
    window.location.href = `/pipeline.html?datasetId=${encodeURIComponent(activeDataset.datasetId)}`;
  });
}

document.addEventListener('DOMContentLoaded', init);
