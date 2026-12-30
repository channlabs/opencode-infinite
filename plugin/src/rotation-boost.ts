/**
 * Rotation Boost — parallel route probing, post-rotation IP validation and
 * rotation throttling.  All helpers are stateless / lightweight so they can
 * live beside the main rotation loop in index.ts without touching the sidecar
 * class itself.
 */

/** Minimum gap between two rotation attempts to avoid hammering the sidecar. */
const MIN_ROTATION_GAP_MS = 2_000

/** How long to wait for an IP-check response after a successful rotation. */
const IP_CHECK_TIMEOUT_MS = 4_000

// ---------------------------------------------------------------------------
// Rotation throttle
// ---------------------------------------------------------------------------

let lastRotationAt = 0

/**
 * Wait just long enough so rotations never fire faster than MIN_ROTATION_GAP_MS.
 * Returns immediately when enough time has already passed.
 */
export async function throttleRotation(): Promise<void> {
  const elapsed = Date.now() - lastRotationAt
  if (elapsed < MIN_ROTATION_GAP_MS) {
    await new Promise<void>((r) => setTimeout(r, MIN_ROTATION_GAP_MS - elapsed))
  }
  lastRotationAt = Date.now()
}

/** Mark that a rotation just finished (called after sidecar.rotate()). */
export function markRotationDone(): void {
  lastRotationAt = Date.now()
}

// ---------------------------------------------------------------------------
// Post-rotation IP validation
// ---------------------------------------------------------------------------

/**
 * Quick sanity check: ask the sidecar for the current exit IP and compare it
 * with the IP the rotation claimed.  Returns `true` when the IP matches or
 * when verification is not possible (timeout, sidecar error) — a failed check
 * should not block the rotation flow.
 */
export async function validateRotationIp(
  checkIp: () => Promise<{ ok: boolean; ip?: string }>,
  expectedIp: string | undefined,
): Promise<{ valid: boolean; actualIp?: string }> {
  if (!expectedIp) return { valid: true }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const res = await Promise.race([
      checkIp(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("ip-check timeout")), IP_CHECK_TIMEOUT_MS)
      }),
    ])
    if (!res.ok || !res.ip) return { valid: true } // can't tell — assume ok
    const match = res.ip === expectedIp
    if (!match) {
      console.warn(
        `[infinite] rotation-boost: IP mismatch after rotation — expected ${expectedIp}, got ${res.ip}`,
      )
    }
    return { valid: match, actualIp: res.ip }
  } catch {
    // Validation failure must never block rotation.
    return { valid: true }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// Parallel probe helpers
// ---------------------------------------------------------------------------

export type ProbeResult = {
  route: string
  ok: boolean
  ip?: string
  durationMs: number
  error?: string
}

/**
 * Probe multiple routes by calling `tryRoute` for each one and racing them.
 * Returns the first route that succeeds, or `null` when every probe fails.
 *
 * The caller supplies the actual rotation function (`tryRoute`) so this module
 * stays decoupled from the sidecar.  The function should switch to the given
 * mode, do one rotate attempt and return the result.
 *
 * `signal` lets the caller cancel all in-flight probes (e.g. on stop).
 */
export async function probeRoutes(
  routes: readonly string[],
  tryRoute: (route: string, signal: AbortSignal) => Promise<ProbeResult>,
  signal?: AbortSignal,
): Promise<ProbeResult | null> {
  if (routes.length === 0) return null
  if (routes.length === 1) {
    try {
      const r = await tryRoute(routes[0], signal ?? new AbortController().signal)
      return r.ok ? r : null
    } catch {
      return null
    }
  }

  // Fire all probes.  The first successful one wins; the rest are aborted.
  const probeCtrl = new AbortController()
  if (signal) signal.addEventListener("abort", () => probeCtrl.abort(), { once: true })

  const promises = routes.map(async (route): Promise<ProbeResult | null> => {
    if (probeCtrl.signal.aborted) return null
    try {
      const res = await tryRoute(route, probeCtrl.signal)
      if (res.ok) {
        probeCtrl.abort() // cancel the rest
        return res
      }
      return null
    } catch {
      return null
    }
  })

  const results = await Promise.allSettled(promises)
  for (const r of results) {
    if (r.status === "fulfilled" && r.value?.ok) return r.value
  }
  return null
}

// ---------------------------------------------------------------------------
// Staggered probe (sequential-fast with early exit)
// ---------------------------------------------------------------------------

/**
 * Like `probeRoutes` but fires probes one at a time in priority order, with a
 * short overlap window so the next probe starts before the current one times
 * out.  This is gentler on the sidecar while still being much faster than pure
 * sequential retries.
 *
 * `staggerMs` is how long to wait after starting a probe before launching the
 * next one.  A value of 0 makes it fully parallel (same as `probeRoutes`).
 */
export async function staggeredProbe(
  routes: readonly string[],
  tryRoute: (route: string, signal: AbortSignal) => Promise<ProbeResult>,
  staggerMs = 800,
  signal?: AbortSignal,
): Promise<ProbeResult | null> {
  if (routes.length === 0) return null
  if (staggerMs <= 0) return probeRoutes(routes, tryRoute, signal)

  const probeCtrl = new AbortController()
  if (signal) signal.addEventListener("abort", () => probeCtrl.abort(), { once: true })

  let winner: ProbeResult | null = null

  const run = async (route: string): Promise<ProbeResult | null> => {
    if (probeCtrl.signal.aborted) return null
    try {
      const res = await tryRoute(route, probeCtrl.signal)
      if (res.ok && !winner) {
        winner = res
        probeCtrl.abort()
        return res
      }
      return null
    } catch {
      return null
    }
  }

  // Launch probes with stagger delay between each.
  const inflight: Promise<ProbeResult | null>[] = []
  for (const route of routes) {
    if (probeCtrl.signal.aborted || winner) break
    inflight.push(run(route))
    if (routes.indexOf(route) < routes.length - 1 && !winner) {
      await new Promise<void>((r) => {
        const done = () => { clearTimeout(t); probeCtrl.signal.removeEventListener("abort", done); r() }
        const t = setTimeout(done, staggerMs)
        probeCtrl.signal.addEventListener("abort", done, { once: true })
      })
    }
  }

  await Promise.allSettled(inflight)
  return winner
}
