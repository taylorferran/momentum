// Every number the UI prints. Client-safe.

export function usd(n: number | null | undefined, opts: { sign?: boolean } = {}): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '-'
  const cents = Math.round(Math.abs(n) * 100)
  const body = `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  if (cents === 0) return body
  if (n < 0) return `-${body}`
  return opts.sign ? `+${body}` : body
}

/** Price of one contract, 0..1, in cents. */
export function cents(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return '-'
  const c = p * 100
  if (c > 0 && c < 1) return '<1¢'
  if (c > 99 && c < 100) return '>99¢'
  return `${Math.round(c)}¢`
}

export function count(n: number): string {
  if (n >= 1000) return compact(n)
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

export function compact(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '-'
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${trim(n / 1000)}K`
  if (n < 1_000_000_000) return `${trim(n / 1_000_000)}M`
  return `${trim(n / 1_000_000_000)}B`
}

const trim = (n: number) => (n >= 100 ? String(Math.round(n)) : n.toFixed(1).replace(/\.0$/, ''))

export function pct(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return ''
  const r = Math.round(n * 100)
  return r > 0 ? `+${r}%` : `${r}%`
}

export function shortWallet(w: string): string {
  return w.length > 10 ? `${w.slice(0, 4)}…${w.slice(-4)}` : w
}

/** "celtics" -> "Celtics"; a word with any capital is left as authored. Display only. */
export function displayWord(word: string): string {
  if (word !== word.toLowerCase()) return word
  return word.replace(/^(["'“‘(]*)(\p{Ll})/u, (_m, lead: string, first: string) => lead + first.toUpperCase())
}

export function msToClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

export function ago(iso: string): string {
  const m = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  if (m < 48 * 60) return `${Math.floor(m / 60)}h ago`
  return `${Math.floor(m / 1440)}d ago`
}
