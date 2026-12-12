import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  plugins: [
    svelte(),
    VitePWA({
      registerType: 'autoUpdate',
      // When served behind a login proxy, send the session cookie when fetching the manifest.
      useCredentials: true,
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        // Never answer API requests with the cached app shell. /signin must reach the network so an
        // expired proxy login can redirect to its login page; a cached reload never would.
        navigateFallbackDenylist: [/^\/api\//, /^\/signin$/],
      },
      manifest: {
        name: 'Physio Playlist',
        short_name: 'Physio',
        theme_color: '#2f7d5b',
        background_color: '#f6f7f4',
        display: 'standalone',
        icons: [{ src: 'favicon.svg', sizes: 'any', type: 'image/svg+xml' }],
      },
    }),
  ],
  // `npm run dev:api` serves the API; dev and preview forward /api to it like Traefik does in production.
  server: { proxy: { '/api': 'http://localhost:3000' } },
})
