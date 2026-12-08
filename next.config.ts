import path from 'node:path'
import type { NextConfig } from 'next'

const root = path.resolve(import.meta.dirname ?? process.cwd())

// One host: the landing page is /, the app's home /markets, games, positions and the
// demo where they always were. CANONICAL_HOST (set on production only, e.g.
// www.momentummarkets.app) sends every other host that reaches this deployment there,
// path and all: the bare domain, the old vercel.app names, the deployment's own URL.
const canonical = (process.env.CANONICAL_HOST ?? '').trim()
const escape = (h: string) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const config: NextConfig = {
  output: 'standalone',
  // Pin the project root, so Next never adopts a lockfile in a parent folder.
  outputFileTracingRoot: root,
  turbopack: { root },
  // The fixture is read from disk by the replay engine at runtime.
  outputFileTracingIncludes: { '/api/**': ['./fixtures/**', './config/**'] },
  poweredByHeader: false,
  async redirects() {
    return [
      // The landing page used to be /landing, and the app's home /.
      { source: '/landing', destination: '/', permanent: false },
      ...(canonical
        ? [{ source: '/:path*', missing: [{ type: 'host' as const, value: `^${escape(canonical)}$` }], destination: `https://${canonical}/:path*`, permanent: false }]
        : []),
    ]
  },
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      ],
    }]
  },
}

export default config
