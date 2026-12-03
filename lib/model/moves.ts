// When a price change is worth saying out loud. Pure.

export interface Move { from: number; to: number; since: number }

const STEP = 0.04
const BIG = 0.1
const QUIET_S = 90

/** Remembers the price last reported per market and speaks up on a real change from it. */
export class MoveDetector {
  private anchor = new Map<string, { p: number; t: number }>()

  /** `t` in unix seconds. */
  see(id: string, p: number, t: number): Move | null {
    const a = this.anchor.get(id)
    if (!a) {
      this.anchor.set(id, { p, t })
      return null
    }
    const d = Math.abs(p - a.p)
    // Rounding makes 0.44 -> 0.48 come out a hair under 0.04.
    const eps = 1e-6
    if (d + eps < STEP || (d + eps < BIG && t - a.t < QUIET_S)) return null
    this.anchor.set(id, { p, t })
    return { from: a.p, to: p, since: a.t }
  }
}
