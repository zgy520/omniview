import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const pkg = JSON.parse(
  readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf-8'),
) as { version?: string };

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version ?? '0.0.0'),
  },
  clearScreen: false,
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          const localeMatch = /\/locales\/([^/]+)\/common\.json$/.exec(norm);
          if (localeMatch?.[1]) {
            return `locale-${localeMatch[1]}`;
          }
          if (!norm.includes('/node_modules/')) {
            return undefined;
          }
          if (
            norm.includes('/node_modules/react/') ||
            norm.includes('/node_modules/react-dom/') ||
            norm.includes('/node_modules/scheduler/') ||
            norm.includes('/node_modules/zustand/')
          ) {
            return 'vendor-react';
          }
          if (
            norm.includes('/node_modules/i18next') ||
            norm.includes('/node_modules/react-i18next') ||
            norm.includes('/node_modules/intl-messageformat') ||
            norm.includes('/node_modules/@formatjs/')
          ) {
            return 'vendor-i18n';
          }
          if (norm.includes('/node_modules/@tauri-apps/')) {
            return 'vendor-tauri';
          }
          if (norm.includes('/node_modules/@codemirror/lang-markdown/') || norm.includes('/node_modules/@lezer/markdown/')) {
            return 'cm-lang-markdown';
          }
          if (norm.includes('/node_modules/@codemirror/lang-json/') || norm.includes('/node_modules/@lezer/json/')) {
            return 'cm-lang-json';
          }
          if (norm.includes('/node_modules/@codemirror/lang-yaml/') || norm.includes('/node_modules/@lezer/yaml/')) {
            return 'cm-lang-yaml';
          }
          if (norm.includes('/node_modules/@codemirror/lang-xml/') || norm.includes('/node_modules/@lezer/xml/')) {
            return 'cm-lang-xml';
          }
          if (norm.includes('/node_modules/@codemirror/lang-javascript/') || norm.includes('/node_modules/@lezer/javascript/')) {
            return 'cm-lang-javascript';
          }
          if (norm.includes('/node_modules/@codemirror/lang-html/') || norm.includes('/node_modules/@lezer/html/')) {
            return 'cm-lang-html';
          }
          if (norm.includes('/node_modules/@codemirror/lang-css/') || norm.includes('/node_modules/@lezer/css/')) {
            return 'cm-lang-css';
          }
          if (norm.includes('/node_modules/@codemirror/lang-rust/') || norm.includes('/node_modules/@lezer/rust/')) {
            return 'cm-lang-rust';
          }
          if (norm.includes('/node_modules/@codemirror/lang-python/') || norm.includes('/node_modules/@lezer/python/')) {
            return 'cm-lang-python';
          }
          if (norm.includes('/node_modules/@codemirror/lang-sql/')) {
            return 'cm-lang-sql';
          }
          // Used by both editors: in the file of either it would load that editor for the other.
          if (norm.includes('/node_modules/w3c-keyname/')) {
            return 'vendor-keyname';
          }
          if (/\/node_modules\/(?:prosemirror-|orderedmap\/|rope-sequence\/)/.test(norm)) {
            return 'vendor-prosemirror';
          }
          if (
            norm.includes('/node_modules/@codemirror/') ||
            norm.includes('/node_modules/@lezer/') ||
            norm.includes('/node_modules/style-mod/') ||
            norm.includes('/node_modules/crelt/')
          ) {
            return 'vendor-codemirror';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    fs: {
      allow: ['../..'],
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/testSetup.ts'],
    // A single async wait may take up to 5 s (`asyncUtilTimeout` in testSetup.ts), so the
    // per-test limit has to sit well above Vitest's 5 s default.
    testTimeout: 20_000,
    // Every test ends with the global layout audit (testSetup.ts); on documents with thousands
    // of elements it takes about a second, several on a busy machine. The budget only bounds a
    // hang, it never changes what is asserted.
    hookTimeout: 30_000,
    env: {
      // testSetup.ts runs the layout guard before cleaning up the rendered DOM itself.
      RTL_SKIP_AUTO_CLEANUP: 'true',
    },
    css: {
      // Vitest blanks every CSS import by default. Raw stylesheet text is let through: the layout
      // guard reads the hand-written project classes from `index.css?raw`, and EPUB book frames
      // are written with the raw theme and reader stylesheets (`styles/*.css?raw`, ADR-006).
      include: [/index\.css\?raw$/, /styles[\\/][\w-]+\.css\?raw$/],
    },
  },
});
