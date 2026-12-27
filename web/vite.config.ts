import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  root: '.',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  plugins: [
    VitePWA({
      // A new version waits to be asked, so it can never cut off a call.
      registerType: 'prompt',
      manifest: false,
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        // Font files for alphabets most people never see load when needed.
        globIgnores: ['**/*-vietnamese-*', '**/*-latin-ext-*'],
        navigateFallbackDenylist: [/^\/api\//, /^\/ws/, /^\/embed\//],
      },
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      '/ws': {
        target: 'ws://localhost:7880',
        ws: true,
      },
      '/api': {
        target: 'http://localhost:7880',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
  },
});
