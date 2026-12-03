import path from 'node:path'
import type { NextConfig } from 'next'

const root = path.resolve(import.meta.dirname ?? process.cwd())

const config: NextConfig = {
  output: 'standalone',
  // Pin the project root, so Next never adopts a lockfile in a parent folder.
  outputFileTracingRoot: root,
  turbopack: { root },
  // The fixture is read from disk by the replay engine at runtime.
  outputFileTracingIncludes: { '/api/**': ['./fixtures/**', './config/**'] },
  poweredByHeader: false,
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
