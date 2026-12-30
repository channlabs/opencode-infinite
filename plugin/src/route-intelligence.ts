/**
 * Route Intelligence — tracks per-route success/failure metrics and adaptively
 * selects the best route for rotation. Keeps a sliding window of recent results
 * so the plugin converges toward routes that actually work on this machine.
 */

const WINDOW_SIZE = 50
const DECAY_MS = 10 * 60 * 1000 // 10 minutes — old entries fade out

export type FailureKind = "timeout" | "refused" | "reset" | "http" | "unknown"

interface RouteEntry {
  route: string
  ok: boolean
  durationMs: number
  failureKind?: FailureKind
  at: number
}

export interface RouteStats {
  route: string
  total: number
  successes: number
  failures: number
  successRate: number
  avgDurationMs: number
  lastFailureKind?: FailureKind
  lastUsedAt: number
}

export class RouteIntelligence {
  private history: RouteEntry[] = []
  private cooldowns = new Map<string, number>() // route → resume-after timestamp

  /** Record a rotation attempt result. */
  record(route: string, ok: boolean, durationMs: number, failureKind?: FailureKind): void {
    this.history.push({ route, ok, durationMs, failureKind, at: Date.now() })
    if (this.history.length > WINDOW_SIZE * 3) this.prune()

    // Adaptive cooldown: back off a route that keeps failing.
    if (!ok) {
      const stats = this.statsFor(route)
      if (stats.failures >= 3 && stats.successRate < 0.3) {
        // Route is struggling — cool it down for a bit.
        const cooldownMs = Math.min(stats.failures * 5_000, 60_000)
        this.cooldowns.set(route, Date.now() + cooldownMs)
        console.log(`[infinite] route-intel: cooling down ${route} for ${cooldownMs}ms (${stats.failures} recent failures)`)
      }
    } else {
      // Success clears any cooldown.
      this.cooldowns.delete(route)
    }
  }

  /** Get stats for a single route. */
  statsFor(route: string): RouteStats {
    const cutoff = Date.now() - DECAY_MS
    const entries = this.history.filter((e) => e.route === route && e.at > cutoff)
    const successes = entries.filter((e) => e.ok).length
    const failures = entries.length - successes
    const durations = entries.filter((e) => e.ok).map((e) => e.durationMs)
    const avg = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : 0
    const lastFail = entries.filter((e) => !e.ok).pop()
    const lastUsed = entries.length ? entries[entries.length - 1].at : 0
    return {
      route,
      total: entries.length,
      successes,
      failures,
      successRate: entries.length ? successes / entries.length : 1,
      avgDurationMs: Math.round(avg),
      lastFailureKind: lastFail?.failureKind,
      lastUsedAt: lastUsed,
    }
  }

  /**
   * Return available routes sorted best-first. Routes on cooldown are pushed
   * to the end but never removed so the caller always has something to try.
   */
  rank(available: readonly string[]): string[] {
    const now = Date.now()
    const cooledOff = (r: string) => {
      const until = this.cooldowns.get(r)
      return !until || now >= until
    }

    const stats = available.map((r) => ({ ...this.statsFor(r), ready: cooledOff(r) }))

    stats.sort((a, b) => {
      // Ready routes before cooled-down ones.
      if (a.ready !== b.ready) return a.ready ? -1 : 1
      // Higher success rate first.
      if (a.successRate !== b.successRate) return b.successRate - a.successRate
      // Faster route wins ties.
      return a.avgDurationMs - b.avgDurationMs
    })

    return stats.map((s) => s.route)
  }

  /** Classify a thrown error into a FailureKind for adaptive handling. */
  static classify(error: unknown): FailureKind {
    const msg = error instanceof Error ? error.message : String(error)
    const lower = msg.toLowerCase()
    if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("abort")) return "timeout"
    if (lower.includes("econnrefused") || lower.includes("refused")) return "refused"
    if (lower.includes("econnreset") || lower.includes("socket") || lower.includes("reset")) return "reset"
    if (lower.includes("http") || lower.includes("status")) return "http"
    return "unknown"
  }

  /**
   * Suggest how long to wait before retrying based on failure kind.
   * Fast failures get short delays; timeouts get longer ones.
   */
  static retryDelay(kind: FailureKind, attempt: number): number {
    const base: Record<FailureKind, number> = {
      refused: 50,   // server not there — switch fast
      reset: 100,    // transient — brief pause
      timeout: 500,  // slow network — wait longer
      http: 200,     // server error — moderate
      unknown: 200,
    }
    const cap: Record<FailureKind, number> = {
      refused: 500,
      reset: 1_000,
      timeout: 3_000,
      http: 2_000,
      unknown: 2_000,
    }
    return Math.min(base[kind] * Math.pow(1.8, attempt), cap[kind])
  }

  /** Human-readable one-liner for the current route ranking. */
  summary(available: readonly string[]): string {
    const ranked = this.rank(available)
    return ranked
      .map((r) => {
        const s = this.statsFor(r)
        const pct = s.total ? `${Math.round(s.successRate * 100)}%` : "new"
        const cool = this.cooldowns.has(r) ? " (cooling)" : ""
        return `${r}:${pct}${cool}`
      })
      .join("  ")
  }

  private prune(): void {
    const cutoff = Date.now() - DECAY_MS
    this.history = this.history.filter((e) => e.at > cutoff).slice(-WINDOW_SIZE)
    for (const [route, until] of this.cooldowns) {
      if (Date.now() >= until) this.cooldowns.delete(route)
    }
  }
}
