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

/** Wall time by each clock, which have to agree. */
export function clocks(): readonly [date: number, sinceBirth: number] {
  return [Date.now(), performance.timeOrigin + performance.now()]
}

export function pathOf(url: string): string {
  const parsed = new URL(url)
  return parsed instanceof URL ? parsed.pathname : "not a URL"
}

export function objectUrl(): string {
  return URL.createObjectURL(new Blob(["text"]))
}

export function revoke(url: string): void {
  URL.revokeObjectURL(url)
}

export function entropy(): readonly unknown[] {
  return [Math.random(), crypto.randomUUID(), crypto.getRandomValues(new Uint8Array(4))]
}

/** The stack of an error that `act` ends with. */
export function stackAfter(act: () => unknown): string | undefined {
  try {
    act()
    return undefined
  } catch (error) {
    return (error as Error).stack
  }
}

export function ownError(): never {
  throw new RangeError("too far")
}

export function engineError(): unknown {
  return (undefined as unknown as { readonly field: unknown }).field
}

let kept: unknown

/** Keep the error that `act` ends with, and nothing of the function that has called it. */
export function keepError(act: () => unknown): void {
  const calls = [() => act()]
  try {
    calls[0]!()
  } catch (error) {
    kept = error
  }
}

export const stackOfKept = (): string | undefined => (kept as Error).stack

/** Resolves when it has arrived. */
export function sendStackOfKept(): Promise<void> {
  const { port1, port2 } = new MessageChannel()
  port1.postMessage(stackOfKept())
  return new Promise((resolve) => {
    port2.onmessage = () => resolve()
  })
}

export function logError(): void {
  console.error("Not sent:", new TypeError("no name"))
}

export function readGlobal(name: string): unknown {
  return (globalThis as unknown as Record<string, unknown>)[name]
}

const mark = Symbol.for("simulator.test.mark")

/** Whether this program left its mark on `globalThis` before. It has one from now on. */
export function markGlobal(): boolean {
  const marked = globalThis as { [mark]?: true }
  const before = marked[mark] === true
  marked[mark] = true
  return before
}

export function unmarkGlobal(): void {
  delete (globalThis as { [mark]?: true })[mark]
}
