import { api } from './api.js';
import {
  renderHeader,
  renderFooter,
  setHeaderHealth,
  escapeHtml,
  showToast,
  statusChip,
} from './ui.js';

let decisionChart = null;
let subjectChart = null;
let latestDashboardData = null;

function renderStatCards(metrics = {}) {
  const grid = document.getElementById('stat-cards-grid');
  if (!grid) return;

  const m = {
    datasetsProcessed: metrics.datasetsProcessed ?? 0,
    questionsExtracted: metrics.questionsExtracted ?? 0,
    normalizedPurified: metrics.normalizedPurified ?? 0,
    passedVerification: metrics.passedVerification ?? 0,
    approvedForStaging: metrics.approvedForStaging ?? 0,
    reviewRequired: metrics.reviewRequired ?? 0,
    rejected: metrics.rejected ?? 0,
  };

  const cards = [
    {
      label: 'DATASETS PROCESSED',
      value: m.datasetsProcessed,
      helper: 'Immutable raw files ingested',
      accent: 'text-ink dark:text-dark-text',
    },
    {
      label: 'QUESTIONS EXTRACTED',
      value: m.questionsExtracted,
      helper: 'Total raw items parsed',
      accent: 'text-ink dark:text-dark-text',
    },
    {
      label: 'NORMALIZED / PURIFIED',
      value: m.normalizedPurified,
      helper: 'Mapped to target schema',
      accent: 'text-jeeblue dark:text-blue-300',
    },
    {
      label: 'PASSED VERIFICATION',
      value: m.passedVerification,
      helper: 'Cleared 6-layer checks',
      accent: 'text-emerald-700 dark:text-emerald-400',
    },
    {
      label: 'APPROVED FOR STAGING',
      value: m.approvedForStaging,
      helper: 'Ready for Firebase export',
      accent: 'text-emerald-700 dark:text-emerald-400',
    },
    {
      label: 'REVIEW / REJECTED',
      value: `${m.reviewRequired} / ${m.rejected}`,
      helper: `${m.reviewRequired} awaiting review · ${m.rejected} rejected`,
      accent: m.rejected > 0 ? 'text-examred dark:text-red-400' : 'text-ink dark:text-dark-text',
    },
  ];

  grid.innerHTML = cards
    .map(
      (c) => `
      <div class="paper-card p-5 space-y-2">
        <p class="micro-label">${escapeHtml(c.label)}</p>
        <p class="font-display font-bold text-3xl sm:text-4xl ${c.accent}">${escapeHtml(c.value)}</p>
        <p class="font-mono text-xs text-pencil dark:text-dark-muted">${escapeHtml(c.helper)}</p>
      </div>
    `
    )
    .join('');
}

function normalizeBreakdown(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((item) => ({
      label: item.label || item.name || item.key || 'Unknown',
      count: Number(item.count ?? item.value ?? 0),
    }));
  }
  return Object.entries(raw).map(([label, count]) => ({
    label,
    count: Number(count || 0),
  }));
}

function renderFallbackTable(containerId, rows, colLabel) {
  const el = document.getElementById(containerId);
  if (!el) return;
  if (!rows.length) {
    el.innerHTML = `<p class="font-mono text-xs text-pencil dark:text-dark-muted">No data recorded yet.</p>`;
    return;
  }
  el.innerHTML = `
    <table class="paper-table">
      <thead>
        <tr>
          <th>${escapeHtml(colLabel)}</th>
          <th class="text-right">Count</th>
        </tr>
      </thead>
      <tbody>
        ${rows
          .map(
            (r) => `
          <tr>
            <td class="font-mono text-xs text-ink dark:text-dark-text">${escapeHtml(r.label)}</td>
            <td class="font-mono text-xs text-right font-semibold text-ink dark:text-dark-text">${escapeHtml(r.count)}</td>
          </tr>
        `
          )
          .join('')}
      </tbody>
    </table>
  `;
}

function getChartTheme() {
  const isDark = document.documentElement.classList.contains('dark');
  return {
    tickColor: isDark ? '#94A3B8' : '#5B6472',
    gridColor: isDark ? '#1E2D40' : '#DCE6F0',
    inkColor: isDark ? '#E2E8F0' : '#0B1D33',
  };
}

function renderCharts(data) {
  const decisionRows = normalizeBreakdown(data.decisionBreakdown);
  const subjectRows = normalizeBreakdown(data.subjectDistribution);

  renderFallbackTable('decision-table-wrap', decisionRows, 'Decision');
  renderFallbackTable('subject-table-wrap', subjectRows, 'Subject');

  if (typeof window.Chart === 'undefined') return;
  const theme = getChartTheme();

  const dCanvas = document.getElementById('decision-chart');
  if (dCanvas) {
    if (decisionChart) decisionChart.destroy();
    const labels = decisionRows.length ? decisionRows.map((r) => r.label) : ['No Data'];
    const values = decisionRows.length ? decisionRows.map((r) => r.count) : [0];
    const colors = labels.map((lbl) => {
      const up = lbl.toUpperCase();
      if (up.includes('APPROV')) return '#059669';
      if (up.includes('REVIEW')) return '#1E4C8A';
      if (up.includes('REJECT')) return '#B23327';
      return '#5B6472';
    });

    decisionChart = new window.Chart(dCanvas, {
      type: 'bar',
      data: {
        labels,
        datasets: [
          {
            label: 'Questions',
            data: values,
            backgroundColor: colors,
            borderColor: theme.inkColor,
            borderWidth: 1,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: {
            ticks: { color: theme.tickColor, font: { family: '"IBM Plex Mono"', size: 11 } },
            grid: { color: theme.gridColor },
          },
          y: {
            beginAtZero: true,
            ticks: { precision: 0, color: theme.tickColor, font: { family: '"IBM Plex Mono"', size: 11 } },
            grid: { color: theme.gridColor },
          },
        },
      },
    });
  }

  const sCanvas = document.getElementById('subject-chart');
  if (sCanvas) {
    if (subjectChart) subjectChart.destroy();
    const labels = subjectRows.length ? subjectRows.map((r) => r.label) : ['No Data'];
    const values = subjectRows.length ? subjectRows.map((r) => r.count) : [0];
    const palette = ['#1E4C8A', '#059669', '#B23327', '#0B1D33', '#5B6472'];

    subjectChart = new window.Chart(sCanvas, {
      type: 'bar',
      data: {
        labels,
        datasets: [
          {
            label: 'Questions',
            data: values,
            backgroundColor: labels.map((_, i) => palette[i % palette.length]),
            borderColor: theme.inkColor,
            borderWidth: 1,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: {
            ticks: { color: theme.tickColor, font: { family: '"IBM Plex Mono"', size: 11 } },
            grid: { color: theme.gridColor },
          },
          y: {
            beginAtZero: true,
            ticks: { precision: 0, color: theme.tickColor, font: { family: '"IBM Plex Mono"', size: 11 } },
            grid: { color: theme.gridColor },
          },
        },
      },
    });
  }
}

function renderActivity(activity = []) {
  const container = document.getElementById('activity-container');
  if (!container) return;

  if (!activity.length) {
    container.innerHTML = `
      <div class="py-8 text-center space-y-3">
        <p class="micro-label">NO ACTIVITY YET</p>
        <p class="text-sm text-pencil dark:text-dark-muted">Upload a question bank file and run the purification pipeline to see activity logs.</p>
        <a href="/upload.html" class="btn-primary">Upload First Dataset</a>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <table class="paper-table hidden sm:table">
      <thead>
        <tr>
          <th>Timestamp</th>
          <th>Event</th>
          <th>Dataset / Record</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${activity
          .slice(0, 15)
          .map((item) => {
            const ts = item.timestamp || item.time || item.createdAt || '';
            const event = item.event || item.action || item.type || 'PIPELINE';
            const detail = item.dataset || item.filename || item.recordId || item.message || '-';
            const status = item.decision || item.status || 'INFO';
            return `
              <tr>
                <td class="font-mono text-xs text-pencil dark:text-dark-muted whitespace-nowrap">${escapeHtml(ts)}</td>
                <td class="font-mono text-xs font-semibold text-ink dark:text-dark-text">${escapeHtml(event)}</td>
                <td class="font-mono text-xs text-graphite dark:text-dark-text">${escapeHtml(detail)}</td>
                <td>${statusChip(status)}</td>
              </tr>
            `;
          })
          .join('')}
      </tbody>
    </table>

    <div class="sm:hidden space-y-3">
      ${activity
        .slice(0, 10)
        .map((item) => {
          const ts = item.timestamp || item.time || item.createdAt || '';
          const event = item.event || item.action || item.type || 'PIPELINE';
          const detail = item.dataset || item.filename || item.recordId || item.message || '-';
          const status = item.decision || item.status || 'INFO';
          return `
            <div class="paper-subcard p-3 space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <span class="font-mono text-xs font-semibold text-ink dark:text-dark-text">${escapeHtml(event)}</span>
                ${statusChip(status)}
              </div>
              <p class="font-mono text-xs text-graphite dark:text-dark-text break-all">${escapeHtml(detail)}</p>
              <p class="font-mono text-[10px] text-pencil dark:text-dark-muted">${escapeHtml(ts)}</p>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

async function loadDashboard() {
  const errEl = document.getElementById('dashboard-error');
  errEl?.classList.add('hidden');
  try {
    const [health, dash] = await Promise.all([
      api.getHealth().catch(() => null),
      api.getDashboard(),
    ]);
    if (health) {
      setHeaderHealth(Boolean(health.ok), health.qwen?.configured ? 'AI Ready' : 'Offline Mode');
    }
    latestDashboardData = dash;
    renderStatCards(dash.metrics || {});
    renderCharts(dash);
    renderActivity(dash.activity || []);
  } catch (err) {
    setHeaderHealth(false, 'Error');
    if (errEl) {
      errEl.textContent = `Could not load dashboard metrics: ${err.message}`;
      errEl.classList.remove('hidden');
    }
    showToast(err.message, 'error');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  renderHeader('dashboard');
  renderFooter();
  loadDashboard();

  document.getElementById('refresh-dashboard-btn')?.addEventListener('click', () => {
    loadDashboard();
    showToast('Dashboard refreshed.', 'info');
  });

  window.addEventListener('piqbp:theme-changed', () => {
    if (latestDashboardData) renderCharts(latestDashboardData);
  });
});
