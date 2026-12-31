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
  private turn: Promise<void> | undefined
  constructor(
    private readonly steps: Steps<T, PartWait>,
    private readonly request: Driver["request"],
  ) {}

  /**
   * As far as it comes without a wait. `undefined` when it isn't through. One that only lets others run goes on with the next call, so
   * of many the first ones are done first, and don't share what there is with all others.
   */
  go(): T | undefined {
    while (!this.waits) {
      const state = this.steps.next()
      if (state.done) return state.value
      if ("turn" in state.value) return this.letOthersRun()
      const isOver = (): void => void (this.waits = undefined)
      this.waits = settled(state.value, this.request).then(isOver, isOver)
    }
    return undefined
  }

  /** Their turn begins now, so it can be over by the end of what the caller does before the next call. */
  private letOthersRun(): undefined {
    this.turn = pause(0)
  }

  /** Until it can go on. In any case messages have a turn. */
  settle(): Promise<void> {
    const { turn } = this
    // Each one counts once, or whoever settles again would never let messages run.
    this.turn = undefined
    return this.waits ?? turn ?? pause(0)
  }
}

/** Steps for many parts, each on its own. One that waits lets the next ones have their turn. */
export class PartRuns {
  private readonly runs = new Map<number, Run<number>>()
  constructor(
    private readonly begin: (part: number) => Run<number>,
    private readonly over: (part: number, errno: number) => void,
  ) {}

  get isEmpty(): boolean {
    return this.runs.size === 0
  }
  /** One that has begun goes on. */
  add(parts: readonly number[]): void {
    for (const part of parts) if (!this.runs.has(part)) this.runs.set(part, this.begin(part))
  }
  /** Drops all others. */
  keep(parts: readonly number[]): void {
    for (const part of this.runs.keys()) if (!parts.includes(part)) this.runs.delete(part)
  }

  /** Each as far as it comes without a wait. */
  go(): void {
    for (const [part, run] of this.runs) {
      const errno = this.step(part, run)
      if (errno === undefined) continue
      this.runs.delete(part)
      this.over(part, errno)
    }
  }
  /** Steps that have thrown are over, so nobody may find them again. */
  private step(part: number, run: Run<number>): number | undefined {
    try {
      return run.go()
    } catch (error) {
      this.runs.delete(part)
      throw error
    }
  }

  /** The same with their waits, until it is enough or for so long. */
  async within(limitMs: number, isEnough: () => boolean): Promise<void> {
    const until = performance.now() + limitMs
    for (;;) {
      this.go()
      const left = until - performance.now()
      if (isEnough() || left <= 0) return
      await this.settle(left)
    }
  }

  /** Until one of them can go on, or so long. In any case messages have a turn. */
  async settle(limitMs: number): Promise<void> {
    const waits = Array.from(this.runs.values(), (run) => run.settle())
    await Promise.race(limitMs === Infinity ? waits : waits.concat(pause(limitMs)))
  }
}

/** Nobody has to be woken for Busy: its holder never sleeps, so it is free again before the next look. */
async function settled(wait: PartWait, request: Driver["request"]): Promise<void> {
  if ("settles" in wait) await wait.settles.catch(() => {})
  else if ("turn" in wait) await pause(0)
  else if ("holder" in wait) await pause()
  else await request(wait.part)
}
