// Whole-word matching shared by the transcript highlights and the headline match. Pure.

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Matches any of the terms as a whole word. Unicode edges: \b would miss "Mbappé". */
export function wordRegex(words: string[]): RegExp | null {
  const terms = words.filter((w) => w.trim()).sort((a, b) => b.length - a.length).map((w) => esc(w.trim()))
  return terms.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.join('|')})(?![\\p{L}\\p{N}])`, 'giu') : null
}

export function mentions(text: string, word: string): boolean {
  return wordRegex([word])?.test(text.replace(/[’‘]/g, "'")) ?? false
}
