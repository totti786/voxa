import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/** The script other apps load, added to the build of Voxa itself. */
export default defineConfig({
  publicDir: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  resolve: { alias: { '@capacitor/core': fileURLToPath(new URL('./src/embed/no-capacitor.ts', import.meta.url)) } },
  build: {
    outDir: 'dist/embed/v1',
    emptyOutDir: true,
    lib: { entry: 'src/embed/voxa.ts', name: 'Voxa', formats: ['iife'], fileName: () => 'voxa.js' },
  },
});
