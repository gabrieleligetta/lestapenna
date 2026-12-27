import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// In production, Caddy serves this build under /app/* and proxies /api,
// /health, /webhooks to the bot process — same origin, so cookies just work.
// In dev, Vite runs on its own port: proxy the same paths to the bot
// (default localhost:3000) so `npm run dev` behaves the same way without CORS.
const BACKEND_URL = process.env.VITE_BACKEND_URL || 'http://localhost:3000'

export default defineConfig({
  plugins: [react()],
  build: {
    /*
     * Never inline a font.
     *
     * Vite turns any asset under its size threshold into a `data:` URI, and one
     * of Manrope's subsets is small enough to qualify — so a stylesheet that
     * otherwise loads fonts from `/app/assets` smuggled one in as data, and the
     * page's own `font-src 'self'` blocked it. Keeping fonts as files is the
     * stricter fix: the policy stays as narrow as it is, and one subset stops
     * silently falling back to a system face.
     */
    assetsInlineLimit: (filePath: string) => (/\.(woff2?|ttf|otf|eot)$/i.test(filePath) ? false : undefined),
  },
  server: {
    proxy: {
      '/api': { target: BACKEND_URL, changeOrigin: true },
      '/health': { target: BACKEND_URL, changeOrigin: true },
      '/webhooks': { target: BACKEND_URL, changeOrigin: true },
    },
  },
  base: '/app/',
})
