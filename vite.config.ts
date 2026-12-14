/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // MapLibre loads its web worker via `new URL(..., import.meta.url)`; keep it
  // out of dependency pre-bundling so that URL resolves to the real file.
  optimizeDeps: { exclude: ['maplibre-gl'] },
  server: { port: 5173 },
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
});
