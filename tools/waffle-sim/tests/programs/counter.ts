/** Module state that a second actor must not see. */
let count = 0

export function increment(): number {
  count += 1
  return count
}

/** What the program can see of the engine around it. */
export function surroundings() {
  return {
    bun: typeof Bun,
    globalBun: typeof (globalThis as { Bun?: unknown }).Bun,
    process: typeof process,
    globalProcess: typeof (globalThis as { process?: unknown }).process,
    sameTimer: globalThis.setTimeout === setTimeout,
    now: Date.now(),
    elapsed: performance.now(),
  }
}

export function entropy(): readonly unknown[] {
  return [Math.random(), crypto.randomUUID(), crypto.getRandomValues(new Uint8Array(4))]
}

export function readGlobal(name: string): unknown {
  return (globalThis as unknown as Record<string, unknown>)[name]
}
