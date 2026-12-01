/** Colors come from CSS variables holding RGB channels (see globals.css), so opacity modifiers like `/70` work. */
const token = (name) => `rgb(var(${name}) / <alpha-value>)`

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/renderer/index.html', './src/renderer/**/*.{js,ts,jsx,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        claude: {
          bg: token('--bg-canvas'),
          sidebar: token('--bg-sidebar'),
          surface: token('--bg-surface'),
          elevated: token('--bg-elevated'),
          border: token('--border-subtle'),
          borderStrong: token('--border-strong'),
          text: token('--text-primary'),
          muted: token('--text-muted'),
          faint: token('--text-faint'),
          accent: token('--accent'),
          accentHover: token('--accent-hover')
        }
      },
      // Plain `border` / `ring` / `divide` without a color use the theme instead of Tailwind's gray/blue defaults.
      borderColor: {
        DEFAULT: 'rgb(var(--border-subtle))'
      },
      ringColor: {
        DEFAULT: 'rgb(var(--border-strong))'
      },
      fontSize: {
        '2xs': ['11px', { lineHeight: '16px' }]
      },
      fontFamily: {
        sans: [
          '-apple-system',
          'BlinkMacSystemFont',
          '"SF Pro Text"',
          '"PingFang SC"',
          'Inter',
          'sans-serif'
        ],
        mono: [
          '"SF Mono"',
          '"JetBrains Mono"',
          'Menlo',
          'Monaco',
          'Consolas',
          'monospace'
        ]
      }
    }
  },
  plugins: []
}
