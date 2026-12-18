/** The steps that a test and `pipe-return-worker.ts` go through in turn. */
export enum ReturnStep {
  /** The worker may open the write end. */
  OPEN = 1,
  /** It reopened the slot as far as advancing its incarnation. */
  ADVANCED = 2,
  /** It may finish opening, write and close. */
  WRITE = 3,
  CLOSED = 4,
}

export interface ReturnRequest<Handle> {
  readonly handle: Handle
  readonly gate: Int32Array<SharedArrayBuffer>
  readonly bytes: Uint8Array
}

/** Past it the other thread is stuck, not slow. */
const HANG_MS = 20_000

/** Steps only go up: one side may allow several at once. */
export function reachStep(gate: Int32Array<SharedArrayBuffer>, step: ReturnStep): void {
  for (;;) {
    const now = Atomics.load(gate, 0)
    if (now >= step) return
    if (Atomics.compareExchange(gate, 0, now, step) === now) break
  }
  Atomics.notify(gate, 0)
}

export function awaitStep(gate: Int32Array<SharedArrayBuffer>, step: ReturnStep): void {
  for (;;) {
    const now = Atomics.load(gate, 0)
    if (now >= step) return
    if (Atomics.wait(gate, 0, now, HANG_MS) === "timed-out") throw new Error(`no step ${step}`)
  }
}
