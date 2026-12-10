/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';
import { VitePWA } from 'vite-plugin-pwa';

// GitHub Pages hosts this project under /flashcards/. Keep local development
// and non-GitHub-Actions builds rooted at /.
const isGitHubActions = Reflect.get(globalThis, 'process')?.env?.GITHUB_ACTIONS === 'true';

export default defineConfig({
  base: isGitHubActions ? '/flashcards/' : '/',
  plugins: [
    preact(),
    VitePWA({
      registerType: 'prompt',
      includeAssets: ['icon.svg', 'apple-touch-icon.png', 'icon-1024.png'],
      manifest: {
        id: './',
        scope: './',
        name: 'Anki Flashcards Web',
        short_name: 'Flashcards',
        description: 'Spaced repetition flashcards (FSRS / SM-2) that run entirely in your browser.',
        categories: ['education', 'productivity'],
        theme_color: '#f6f7f9',
        background_color: '#f2f2f7',
        display: 'standalone',
        start_url: './',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: 'icon-1024.png', sizes: '1024x1024', type: 'image/png' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,wasm}'],
        navigateFallback: 'index.html',
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
      },
    }),
  ],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
