'use client'

/** JSON call to our own routes. Throws an Error with a message fit to show. */
export async function call<T>(path: string, init?: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown }): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      method: init?.method ?? 'GET',
      headers: init?.body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      cache: 'no-store',
    })
  } catch {
    throw new ApiError('Connection lost, try again', 0)
  }
  let json: unknown = null
  try { json = await res.json() } catch { /* a proxy's HTML error page */ }
  if (!res.ok || json === null) {
    const error = (json as { error?: unknown } | null)?.error
    throw new ApiError(
      typeof error === 'string' ? error
        : res.status === 429 || res.status === 503 ? 'Busy right now, try again in a moment'
        : 'Something went wrong, try again',
      res.status, json)
  }
  return json as T
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly body: unknown = null) {
    super(message)
    this.name = 'ApiError'
  }
}
