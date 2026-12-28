// Shared Tailwind CSS CDN configuration for Pi-QBP (Paper AI Design System)
window.tailwind = window.tailwind || {};
window.tailwind.config = {
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        ink: '#0B1D33',
        paper: '#F7F4EC',
        graphite: '#2B2B2B',
        pencil: '#5B6472',
        gridline: '#DCE6F0',
        examred: '#B23327',
        jeeblue: '#1E4C8A',
        'dark-bg': '#0B131E',
        'dark-card': '#121E2D',
        'dark-border': '#1E2D40',
        'dark-text': '#E2E8F0',
        'dark-muted': '#94A3B8',
      },
      fontFamily: {
        display: ['"Space Grotesk"', 'system-ui', 'sans-serif'],
        serif: ['"Source Serif 4"', 'Georgia', 'serif'],
        mono: ['"IBM Plex Mono"', 'ui-monospace', 'monospace'],
      },
      borderRadius: {
        none: '0px',
        DEFAULT: '0px',
      },
    },
  },
};
