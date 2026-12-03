// SERVER-ONLY. JSON fetch with a timeout, plus a rate gate per upstream.

import type { z } from 'zod'

export class UpstreamError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs = 0) {
    super(message)
    this.name = 'UpstreamError'
  }
}

export interface GetOptions {
  headers?: Record<string, string>
  timeoutMs?: number
  method?: 'GET' | 'POST'
  body?: unknown
}

/** Fetch + validate. A response that doesn't fit the schema is an error, not partial data. */
export async function getJson<T>(url: string, schema: z.ZodType<T>, opts: GetOptions = {}): Promise<T> {
  const host = new URL(url).host
  let res: Response
  try {
    res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers: {
        accept: 'application/json',
        ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...opts.headers,
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      cache: 'no-store',
    })
  } catch (e) {
    throw new UpstreamError(`${host} unreachable (${(e as Error).name})`, 0)
  }
  if (!res.ok) {
    const reset = Number(res.headers.get('x-ratelimit-reset'))
    const after = Number(res.headers.get('retry-after'))
    const wait = after > 0 ? after * 1000 : reset > 0 ? reset * 1000 - Date.now() : 0
    throw new UpstreamError(`${host} answered ${res.status}`, res.status, Math.min(Math.max(wait, 0), 60_000))
  }
  let json: unknown
  try {
    json = await res.json()
  } catch {
    throw new UpstreamError(`${host} returned a non-JSON body`, res.status)
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) {
    const i = parsed.error.issues[0]
    throw new UpstreamError(`${host} changed shape at ${i?.path.join('.') ?? '?'}: ${i?.message ?? ''}`, res.status)
  }
  return parsed.data
}

/** One request at a time, at least `minGapMs` apart, backing off on 429. */
export class RateGate {
  private tail: Promise<unknown> = Promise.resolve()
  private nextAt = 0
  private waiting = 0

  constructor(private readonly minGapMs: number, private readonly maxQueue = 40) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.waiting >= this.maxQueue) return Promise.reject(new UpstreamError('Too many requests queued', 429))
    this.waiting++
    const job = this.tail.then(async () => {
      const wait = this.nextAt - Date.now()
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      this.nextAt = Date.now() + this.minGapMs
      try {
        return await fn()
      } catch (e) {
        if (e instanceof UpstreamError && e.status === 429) this.nextAt = Date.now() + Math.max(e.retryAfterMs, 5_000)
        throw e
      } finally {
        this.waiting--
      }
    })
    this.tail = job.catch(() => undefined)
    return job
  }
}
