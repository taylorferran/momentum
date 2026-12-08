import path from 'node:path'
import type { NextConfig } from 'next'

const root = path.resolve(import.meta.dirname ?? process.cwd())

// Two hosts, one build. SITE_HOST names the landing site's host(s), comma
// separated (e.g. "momentum.xyz,www.momentum.xyz"): there / is the landing page
// and the app's own paths go to NEXT_PUBLIC_APP_URL (e.g. https://app.momentum.xyz).
// Unset, as locally, / is the app and the landing page is at /landing.
const siteHosts = (process.env.SITE_HOST ?? '').split(',').map((h) => h.trim()).filter(Boolean)
const onSite = siteHosts.length ? [{ type: 'host' as const, value: `^(${siteHosts.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$` }] : null
const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/$/, '')

const config: NextConfig = {
  output: 'standalone',
  // Pin the project root, so Next never adopts a lockfile in a parent folder.
  outputFileTracingRoot: root,
  turbopack: { root },
  // The fixture is read from disk by the replay engine at runtime.
  outputFileTracingIncludes: { '/api/**': ['./fixtures/**', './config/**'] },
  poweredByHeader: false,
  async rewrites() {
    return onSite ? { beforeFiles: [{ source: '/', has: onSite, destination: '/landing' }], afterFiles: [], fallback: [] } : []
  },
  async redirects() {
    if (!onSite || !/^https?:\/\//.test(appUrl)) return []
    return ['/game/:path*', '/positions', '/demo-market'].map((source) => ({ source, has: onSite, destination: `${appUrl}${source}`, permanent: false }))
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
