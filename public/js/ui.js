// Pi-QBP Shared UI Components & Helpers (Paper AI Design System)

const THEME_KEY = 'paper_theme';

const NAV_ITEMS = [
  { key: 'dashboard', label: 'Dashboard', href: '/index.html' },
  { key: 'upload', label: 'Upload', href: '/upload.html' },
  { key: 'pipeline', label: 'Pipeline', href: '/pipeline.html' },
  { key: 'review', label: 'Review', href: '/review.html' },
  { key: 'export', label: 'Export', href: '/export.html' },
  { key: 'settings', label: 'Settings', href: '/settings.html' },
];

export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const isDark = saved === 'dark';
  document.documentElement.classList.toggle('dark', isDark);
  if (document.body) {
    document.body.classList.toggle('dark', isDark);
  }
  return isDark;
}

export function toggleTheme() {
  const isDark = !document.documentElement.classList.contains('dark');
  document.documentElement.classList.toggle('dark', isDark);
  if (document.body) {
    document.body.classList.toggle('dark', isDark);
  }
  localStorage.setItem(THEME_KEY, isDark ? 'dark' : 'light');
  updateThemeButton(isDark);
  window.dispatchEvent(new CustomEvent('piqbp:theme-changed', { detail: { isDark } }));
  return isDark;
}

function updateThemeButton(isDark) {
  const btn = document.getElementById('theme-toggle-btn');
  if (!btn) return;
  const label = btn.querySelector('[data-theme-label]');
  if (label) {
    label.textContent = isDark ? 'Light' : 'Dark';
  }
  btn.setAttribute('aria-pressed', String(isDark));
  btn.setAttribute('aria-label', isDark ? 'Switch to light mode' : 'Switch to dark mode');
}

export function renderHeader(activeKey = 'dashboard') {
  const isDark = initTheme();
  const host = document.getElementById('app-header');
  if (!host) return;

  const desktopLinks = NAV_ITEMS.map((item) => {
    const active = item.key === activeKey;
    return `<a href="${item.href}" class="inline-flex items-center min-h-[44px] px-2.5 font-display text-xs tracking-wider uppercase transition-colors ${
      active
        ? 'font-bold text-ink dark:text-dark-text border-b-2 border-ink dark:border-dark-text'
        : 'font-medium text-pencil dark:text-dark-muted hover:text-ink dark:hover:text-dark-text'
    }" ${active ? 'aria-current="page"' : ''}>${escapeHtml(item.label)}</a>`;
  }).join('');

  const mobileLinks = NAV_ITEMS.map((item) => {
    const active = item.key === activeKey;
    return `<a href="${item.href}" class="flex items-center justify-between min-h-[44px] px-3 py-2 border-b border-gridline dark:border-dark-border font-display text-xs tracking-wider uppercase ${
      active
        ? 'font-bold bg-ink text-paper dark:bg-dark-text dark:text-dark-bg'
        : 'text-ink dark:text-dark-text hover:bg-ink/5 dark:hover:bg-dark-border/40'
    }" ${active ? 'aria-current="page"' : ''}><span>${escapeHtml(item.label)}</span>${
      active ? '<span class="font-mono text-[10px]">ACTIVE</span>' : ''
    }</a>`;
  }).join('');

  host.innerHTML = `
    <header class="sticky top-0 z-40 bg-paper/95 dark:bg-dark-bg/95 backdrop-blur border-b-2 border-ink dark:border-dark-border">
      <div class="max-w-6xl mx-auto px-4 sm:px-5 h-16 flex items-center justify-between gap-3">
        <a href="/index.html" class="flex items-center gap-3 shrink-0 group">
          <img
            src="/assets/logo.jpg"
            alt="Pi-QBP Logo"
            class="w-8 h-8 object-cover border-2 border-ink dark:border-dark-text shrink-0"
          />
          <div class="flex items-baseline gap-2">
            <span class="font-display font-bold text-lg tracking-tight text-ink dark:text-dark-text">Pi-QBP</span>
            <span class="hidden sm:inline font-mono text-[10px] uppercase tracking-widest text-pencil dark:text-dark-muted">Purifier</span>
          </div>
        </a>

        <nav class="hidden md:flex items-center gap-1 lg:gap-2" aria-label="Primary navigation">
          ${desktopLinks}
        </nav>

        <div class="flex items-center gap-2 shrink-0">
          <span id="header-health-dot" class="hidden sm:inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider text-pencil dark:text-dark-muted border border-gridline dark:border-dark-border px-2 py-1" title="Backend status">
            <span class="w-2 h-2 rounded-full bg-pencil inline-block" data-health-circle></span>
            <span data-health-text>Local</span>
          </span>

          <button
            id="theme-toggle-btn"
            type="button"
            class="inline-flex items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] px-2.5 border-2 border-ink dark:border-dark-border bg-white dark:bg-dark-card text-ink dark:text-dark-text font-mono text-[11px] uppercase tracking-wider hover:bg-ink hover:text-paper dark:hover:bg-dark-text dark:hover:text-dark-bg transition-colors"
            aria-pressed="${isDark}"
            aria-label="${isDark ? 'Switch to light mode' : 'Switch to dark mode'}"
          >
            <svg class="w-4 h-4 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="square" stroke-linejoin="miter" d="M12 3v2m0 14v2m9-9h-2M5 12H3m15.364 6.364-1.414-1.414M7.05 7.05 5.636 5.636m12.728 0-1.414 1.414M7.05 16.95l-1.414 1.414M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z"/>
            </svg>
            <span data-theme-label class="hidden sm:inline">${isDark ? 'Light' : 'Dark'}</span>
          </button>

          <button
            id="mobile-menu-btn"
            type="button"
            class="md:hidden inline-flex items-center justify-center min-h-[44px] min-w-[44px] border-2 border-ink dark:border-dark-border bg-white dark:bg-dark-card text-ink dark:text-dark-text"
            aria-expanded="false"
            aria-controls="mobile-nav-drawer"
            aria-label="Toggle navigation menu"
          >
            <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="square" d="M4 6h16M4 12h16M4 18h16"/>
            </svg>
          </button>
        </div>
      </div>

      <div id="mobile-nav-drawer" class="hidden md:hidden border-t-2 border-ink dark:border-dark-border bg-paper dark:bg-dark-card">
        <nav class="flex flex-col" aria-label="Mobile navigation">
          ${mobileLinks}
        </nav>
      </div>
    </header>
  `;

  document.getElementById('theme-toggle-btn')?.addEventListener('click', toggleTheme);

  const mobileBtn = document.getElementById('mobile-menu-btn');
  const mobileDrawer = document.getElementById('mobile-nav-drawer');
  mobileBtn?.addEventListener('click', () => {
    const open = !mobileDrawer.classList.contains('hidden');
    mobileDrawer.classList.toggle('hidden', open);
    mobileBtn.setAttribute('aria-expanded', String(!open));
  });
}

export function setHeaderHealth(ok, label = 'Online') {
  const wrap = document.getElementById('header-health-dot');
  if (!wrap) return;
  const circle = wrap.querySelector('[data-health-circle]');
  const text = wrap.querySelector('[data-health-text]');
  if (circle) {
    circle.className = `w-2 h-2 rounded-full inline-block ${ok ? 'bg-emerald-600' : 'bg-examred'}`;
  }
  if (text) {
    text.textContent = label;
  }
}

export function renderFooter() {
  const host = document.getElementById('app-footer');
  if (!host) return;
  host.innerHTML = `
    <footer class="border-t-2 border-ink/15 dark:border-dark-border mt-12 py-6 px-4 text-center font-mono text-xs text-pencil dark:text-dark-muted">
      <div class="max-w-6xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2">
        <span>Pi-QBP &middot; Local-First Question Bank Purifier</span>
        <span>Export-only staging &middot; Human review required before release</span>
      </div>
    </footer>
  `;
}

export function showToast(message, variant = 'info') {
  let root = document.getElementById('pi-toast-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'pi-toast-root';
    root.className = 'fixed bottom-4 left-1/2 -translate-x-1/2 sm:left-auto sm:right-5 sm:translate-x-0 z-50 flex flex-col gap-2 w-[calc(100%-2rem)] sm:w-auto sm:max-w-sm pointer-events-none';
    document.body.appendChild(root);
  }

  const borderAccent =
    variant === 'error'
      ? 'border-l-4 border-l-examred'
      : variant === 'success'
      ? 'border-l-4 border-l-emerald-600'
      : 'border-l-4 border-l-jeeblue';

  const toast = document.createElement('div');
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.className = `pointer-events-auto bg-white dark:bg-dark-card border-2 border-ink dark:border-dark-border ${borderAccent} px-4 py-3 font-mono text-xs text-ink dark:text-dark-text flex items-start justify-between gap-3`;
  toast.innerHTML = `
    <span class="leading-relaxed">${escapeHtml(message)}</span>
    <button type="button" class="text-pencil hover:text-ink dark:text-dark-muted dark:hover:text-dark-text font-bold shrink-0 px-1" aria-label="Dismiss notification">&times;</button>
  `;

  const remove = () => {
    toast.remove();
  };
  toast.querySelector('button')?.addEventListener('click', remove);
  root.appendChild(toast);
  setTimeout(remove, 4200);
}

let activeModalCleanup = null;

export function closeModal() {
  const existing = document.getElementById('pi-modal-backdrop');
  if (existing) existing.remove();
  if (activeModalCleanup) {
    activeModalCleanup();
    activeModalCleanup = null;
  }
}

export function showModal({ title, bodyHtml, actions = [] }) {
  closeModal();
  const previousFocus = document.activeElement;

  const backdrop = document.createElement('div');
  backdrop.id = 'pi-modal-backdrop';
  backdrop.className = 'fixed inset-0 z-50 bg-ink/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'pi-modal-title');

  const actionsHtml = actions
    .map(
      (a, idx) =>
        `<button type="button" data-modal-action="${idx}" class="${
          a.variant === 'danger' ? 'btn-danger' : a.variant === 'secondary' ? 'btn-secondary' : 'btn-primary'
        }">${escapeHtml(a.label)}</button>`
    )
    .join('');

  backdrop.innerHTML = `
    <div class="w-full max-w-2xl bg-white dark:bg-dark-card border-2 border-ink dark:border-dark-border p-5 sm:p-6 max-h-[90vh] overflow-y-auto">
      <div class="flex items-start justify-between gap-4 pb-3 border-b-2 border-gridline dark:border-dark-border">
        <h2 id="pi-modal-title" class="font-display font-bold text-xl text-ink dark:text-dark-text">${escapeHtml(title)}</h2>
        <button type="button" data-modal-close class="min-h-[44px] min-w-[44px] inline-flex items-center justify-center border-2 border-ink dark:border-dark-border font-mono text-sm text-ink dark:text-dark-text hover:bg-ink hover:text-paper" aria-label="Close modal">&times;</button>
      </div>
      <div class="py-4 text-sm text-graphite dark:text-dark-text">${bodyHtml}</div>
      ${
        actions.length
          ? `<div class="pt-4 border-t border-gridline dark:border-dark-border flex flex-wrap justify-end gap-3">${actionsHtml}</div>`
          : ''
      }
    </div>
  `;

  document.body.appendChild(backdrop);

  backdrop.querySelector('[data-modal-close]')?.addEventListener('click', closeModal);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });

  actions.forEach((a, idx) => {
    const btn = backdrop.querySelector(`[data-modal-action="${idx}"]`);
    btn?.addEventListener('click', () => {
      if (a.onClick) a.onClick(closeModal);
      else closeModal();
    });
  });

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      closeModal();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  const closeBtn = backdrop.querySelector('[data-modal-close]');
  closeBtn?.focus();

  activeModalCleanup = () => {
    document.removeEventListener('keydown', onKeyDown);
    if (previousFocus && typeof previousFocus.focus === 'function') {
      previousFocus.focus();
    }
  };
}

export function renderStepper(container, steps, currentIndex, statusText = '', errorText = '', onRetry = null) {
  if (!container) return;
  const itemsHtml = steps
    .map((label, idx) => {
      const done = idx < currentIndex;
      const current = idx === currentIndex && !errorText;
      const failed = idx === currentIndex && Boolean(errorText);

      let markerClass = 'border-pencil text-pencil dark:border-dark-muted dark:text-dark-muted';
      let labelClass = 'text-pencil dark:text-dark-muted';
      let markerInner = `${idx + 1}`;

      if (done) {
        markerClass = 'border-emerald-600 bg-emerald-600 text-white';
        labelClass = 'text-emerald-700 dark:text-emerald-400 font-semibold';
        markerInner = '&#10003;';
      } else if (failed) {
        markerClass = 'border-examred bg-examred text-white';
        labelClass = 'text-examred font-semibold';
        markerInner = '!';
      } else if (current) {
        markerClass = 'border-ink bg-ink text-paper dark:border-dark-text dark:bg-dark-text dark:text-dark-bg';
        labelClass = 'text-ink dark:text-dark-text font-semibold';
      }

      return `
        <div class="flex items-center gap-2 min-w-0">
          <span class="w-6 h-6 shrink-0 border-2 flex items-center justify-center font-mono text-xs ${markerClass}" aria-hidden="true">${markerInner}</span>
          <span class="font-mono text-xs uppercase tracking-wider truncate ${labelClass}">${escapeHtml(label)}</span>
        </div>
      `;
    })
    .join('<div class="hidden sm:block flex-1 h-[2px] bg-gridline dark:bg-dark-border mx-2"></div>');

  container.innerHTML = `
    <div class="paper-card p-4 sm:p-5 space-y-3">
      <div class="grid grid-cols-2 sm:flex sm:items-center gap-3 sm:gap-2">
        ${itemsHtml}
      </div>
      ${
        statusText
          ? `<p class="font-mono text-xs text-pencil dark:text-dark-muted">${escapeHtml(statusText)}</p>`
          : ''
      }
      ${
        errorText
          ? `<div class="border-l-2 border-examred pl-4 py-1 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <span class="font-mono text-xs text-examred">${escapeHtml(errorText)}</span>
              ${onRetry ? '<button type="button" data-stepper-retry class="btn-secondary">Try again</button>' : ''}
            </div>`
          : ''
      }
    </div>
  `;

  if (errorText && onRetry) {
    container.querySelector('[data-stepper-retry]')?.addEventListener('click', onRetry);
  }
}

export function statusChip(rawStatus) {
  const val = String(rawStatus || 'UNKNOWN').toUpperCase();
  let cls = 'text-pencil border-gridline dark:text-dark-muted dark:border-dark-border';
  let icon = '&bull;';

  if (
    val.includes('APPROVED') ||
    val === 'PASS' ||
    val === 'VERIFIED' ||
    val === 'UNIQUE' ||
    val === 'LICENSED' ||
    val === 'ORIGINAL' ||
    val === 'PUBLIC_DOMAIN' ||
    val === 'VALID'
  ) {
    cls = 'text-emerald-700 border-emerald-600 bg-emerald-50 dark:text-emerald-300 dark:border-emerald-500 dark:bg-emerald-950/40';
    icon = '&#10003;';
  } else if (
    val.includes('REVIEW') ||
    val === 'WARN' ||
    val === 'WARNING' ||
    val === 'PENDING' ||
    val === 'NEAR_DUPLICATE' ||
    val === 'VARIANT'
  ) {
    cls = 'text-jeeblue border-jeeblue bg-jeeblue/5 dark:text-blue-300 dark:border-blue-400 dark:bg-blue-950/40';
    icon = '&#9873;';
  } else if (
    val.includes('REJECT') ||
    val === 'FAIL' ||
    val === 'FAILED' ||
    val === 'BLOCKED' ||
    val === 'EXACT_DUPLICATE' ||
    val === 'COPYRIGHT_UNKNOWN' ||
    val === 'INVALID'
  ) {
    cls = 'text-examred border-examred bg-examred/5 dark:text-red-300 dark:border-red-400 dark:bg-red-950/40';
    icon = '&#10005;';
  }

  return `<span class="paper-chip ${cls}"><span aria-hidden="true">${icon}</span><span>${escapeHtml(val)}</span></span>`;
}

export function examChip(exam) {
  const val = String(exam || 'other').toLowerCase();
  let cls = 'text-pencil border-gridline dark:text-dark-muted dark:border-dark-border';
  if (val.includes('jee')) {
    cls = 'text-jeeblue border-jeeblue bg-jeeblue/5 dark:text-blue-300 dark:border-blue-400 dark:bg-blue-950/40';
  } else if (val.includes('neet')) {
    cls = 'text-examred border-examred bg-examred/5 dark:text-red-300 dark:border-red-400 dark:bg-red-950/40';
  } else if (val.includes('cet') || val.includes('cbse')) {
    cls = 'text-emerald-700 border-emerald-600 bg-emerald-50 dark:text-emerald-300 dark:border-emerald-500 dark:bg-emerald-950/40';
  }
  return `<span class="paper-chip ${cls}">${escapeHtml(exam || 'other')}</span>`;
}

export function renderMath(rootElement) {
  if (!rootElement) return;
  if (window.MathJax && typeof window.MathJax.typesetPromise === 'function') {
    window.MathJax.typesetPromise([rootElement]).catch(() => {});
  }
}
