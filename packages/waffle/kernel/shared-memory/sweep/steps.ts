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

/** Nobody has to be woken for Busy: its holder never sleeps, so it is free again before the next look. */
async function settled(wait: PartWait, request: Driver["request"]): Promise<void> {
  if ("settles" in wait) await wait.settles.catch(() => {})
  else if ("turn" in wait) await pause(0)
  else if ("holder" in wait) await pause()
  else await request(wait.part)
}
