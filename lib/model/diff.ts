// Record-level diffing for the SSE stream: the server sends only the records
// that changed, the browser applies them. Pure, shared by both sides.

import { RECORD_KEYS, type Patch, type Records, type ViewState } from './types'

/** Serialised form of the last state sent, so a diff never re-stringifies it. */
export type Fingerprint = { meta: string; records: Map<string, string> }

export function diff(prev: Fingerprint | null, next: ViewState): { patch: Patch | null; fingerprint: Fingerprint } {
  const records = new Map<string, string>()
  const patch: Patch = { set: {}, del: {} }
  let changed = false

  for (const key of RECORD_KEYS) {
    for (const [id, value] of Object.entries(next[key])) {
      const fp = `${key}/${id}`
      const json = JSON.stringify(value)
      records.set(fp, json)
      if (prev?.records.get(fp) !== json) {
        ;((patch.set as Record<string, Record<string, unknown>>)[key] ??= {})[id] = value
        changed = true
      }
    }
  }
  for (const fp of prev?.records.keys() ?? []) {
    if (records.has(fp)) continue
    const slash = fp.indexOf('/')
    const key = fp.slice(0, slash) as keyof Records
    ;(patch.del[key] ??= []).push(fp.slice(slash + 1))
    changed = true
  }

  // serverTime moves every tick; on its own it is not a change worth sending.
  const meta = JSON.stringify({ ...next.meta, serverTime: '' })
  if (prev?.meta !== meta) {
    patch.meta = next.meta
    changed = true
  }
  return { patch: changed ? patch : null, fingerprint: { meta, records } }
}

export function applyPatch(state: ViewState, patch: Patch): ViewState {
  const next: ViewState = { ...state, meta: patch.meta ?? state.meta }
  for (const key of RECORD_KEYS) {
    const set = patch.set[key]
    const del = patch.del[key]
    if (!set && !del) continue
    const merged = { ...state[key], ...set } as Record<string, unknown>
    for (const id of del ?? []) delete merged[id]
    ;(next as unknown as Record<string, unknown>)[key] = merged
  }
  return next
}
