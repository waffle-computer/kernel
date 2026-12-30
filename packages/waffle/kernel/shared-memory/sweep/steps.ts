/** Another owner holds the part, this Worker lacks its buffer, something else has to settle first, in either way, or others may run. */
export type PartWait =
  | { readonly part: number; readonly holder: number }
  | { readonly part: number }
  | { readonly settles: Promise<unknown> }
  | { readonly turn: true }

/** Or the calling thread sleeps until its wake word is no longer `seen`. */
export type Wait = PartWait | { readonly seen: number }

/** It yields only without Busy, the kernel's lock and anything on the stage. So whoever drives it may suspend there, or drop it. */
export type Steps<T, Waits = Wait> = Generator<Waits, T, void>

const RECHECK_MS = 10

export const pause = (ms = RECHECK_MS): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export interface Driver {
  /** Asks the page for a buffer. Whether it came shows in the next step. */
  request(part: number): Promise<number>
  isOver(): boolean
}

/** Goes on until the steps are done. `undefined` when it was over before that. `first` is what they wait for already. */
export async function drive<T>(
  steps: Steps<T, PartWait>,
  { request, isOver }: Driver,
  first = steps.next(),
): Promise<T | undefined> {
  let state = first
  while (!state.done) {
    await settled(state.value, request)
    if (isOver()) return undefined
    state = steps.next()
  }
  return state.value
}

/**
 * Steps that stop where they have to wait, and go on from there with the next call. Nothing happens between two calls, so whoever has
 * one decides when it works. It may also be dropped at any time.
 */
export class Run<T> {
  private waits: Promise<void> | undefined
  constructor(
    private readonly steps: Steps<T, PartWait>,
    private readonly request: Driver["request"],
  ) {}

  /** As far as it comes without a wait. `undefined` when it isn't through. */
  go(): T | undefined {
    while (!this.waits) {
      const state = this.steps.next()
      if (state.done) return state.value
      const isOver = (): void => void (this.waits = undefined)
      this.waits = settled(state.value, this.request).then(isOver, isOver)
    }
    return undefined
  }

  /** The same with its waits, as far as it comes in that time. */
  async within(limitMs: number): Promise<T | undefined> {
    const until = performance.now() + limitMs
    for (;;) {
      const value = this.go()
      const left = until - performance.now()
      if (value !== undefined || left <= 0) return value
      await this.settle(left)
    }
  }

  /** Until it can go on, or so long. In any case messages have a turn. */
  async settle(limitMs: number): Promise<void> {
    const waits = this.waits ?? pause(0)
    await (limitMs === Infinity ? waits : Promise.race([waits, pause(limitMs)]))
  }
}

/** Nobody has to be woken for Busy: its holder never sleeps, so it is free again before the next look. */
async function settled(wait: PartWait, request: Driver["request"]): Promise<void> {
  if ("settles" in wait) await wait.settles.catch(() => {})
  else if ("turn" in wait) await pause(0)
  else if ("holder" in wait) await pause()
  else await request(wait.part)
}
