import { BLOCK, type Calls, GONE } from "./calls.ts"
import { LEAVE } from "./trap.ts"

/** What to do with a call that a handled signal interrupted, as docs/host-abi.md names them. */
export enum Restart {
  /** Repeat it if the first handler had SA_RESTART. */
  SYS = 1,
  /** Never repeat it once a handler has run. */
  NOHAND = 2,
  /** Always go on: a loop checkpoint. */
  NOINTR = 3,
}
/** What `__waffle_signal_dispatch` returns. */
const RAN = 1
const SA_RESTART = 2
const NO_RESTART = 4

/** One running image. The kernel changes `proc` when another process borrows the image. */
export interface Seat<P> {
  proc: P
  /** `__waffle_signal_dispatch`, called the way the placement needs. Undefined when the guest has none. */
  dispatch: (() => number | Promise<number>) | undefined
  /** What the call that is waiting has done so far. A new call finds the initial values. */
  progress: number
  deadline: number
}
export const NO_DEADLINE = -1

export type SystemCall = (a: number, b: number, c: number, d: number) => number

export interface BlockingImport {
  /** Never blocks. It answers `BLOCK`, and is made again with the same arguments after the wait. */
  readonly call: SystemCall
  /** The result when a handler ended the wait. */
  readonly interrupted: SystemCall
  readonly restart: Restart
}
/** How a program waits. */
export interface Placement<P> {
  blocking(seat: Seat<P>, spec: BlockingImport): WebAssembly.ImportValue
}

interface JspiNamespace {
  readonly Suspending: new (fn: (...args: number[]) => number | Promise<number>) => WebAssembly.ImportValue
  promising(fn: unknown): (...args: number[]) => Promise<number>
}
export const Jspi = WebAssembly as unknown as JspiNamespace

/** Whether the interrupted call is repeated, from the first handler's flags. Zero: none ran. */
function repeats(restart: Restart, ran: number): boolean {
  if (ran === 0 || restart === Restart.NOINTR) return true
  return restart === Restart.SYS && (ran & (SA_RESTART | NO_RESTART)) === SA_RESTART
}
function join(first: number, flags: number): number {
  if (flags & NO_RESTART) return RAN | NO_RESTART
  return first === 0 ? flags : first
}

/**
 * Suspend the guest's stack with JSPI. A call that is done at once returns a number and creates no
 * promise.
 */
export function jspiPlacement<P>(calls: Calls<P>, wait: (p: P) => Promise<void>): Placement<P> {
  /** A handler makes calls of its own on this seat, so the waiting call's progress is put aside. */
  async function handlers(seat: Seat<P>): Promise<number> {
    const { progress, deadline } = seat
    let first = 0
    while (seat.dispatch && calls.deliverable(seat.proc)) {
      seat.progress = 0
      seat.deadline = NO_DEADLINE
      const flags = await seat.dispatch()
      if (!(flags & RAN)) break
      first = join(first, flags)
    }
    seat.progress = progress
    seat.deadline = deadline
    return first
  }
  async function finish(
    seat: Seat<P>, spec: BlockingImport, first: number, a: number, b: number, c: number, d: number,
  ): Promise<number> {
    let result = first
    while (result === BLOCK) {
      await wait(seat.proc)
      if (calls.gone(seat.proc)) throw LEAVE
      if (calls.deliverable(seat.proc) && !repeats(spec.restart, await handlers(seat)))
        result = spec.interrupted(a, b, c, d)
      else result = spec.call(a, b, c, d)
    }
    if (result === GONE) throw LEAVE
    await handlers(seat)
    return result
  }
  return {
    blocking(seat, spec) {
      const { call } = spec
      return new Jspi.Suspending((a, b, c, d) => {
        const result = call(a!, b!, c!, d!)
        if (result !== BLOCK && result !== GONE && !calls.deliverable(seat.proc)) return result
        return finish(seat, spec, result, a!, b!, c!, d!)
      })
    },
  }
}

/**
 * Stop the whole Worker while the guest waits, for a kernel whose state is shared memory. `park`
 * returns when the wait may be over. Handlers run on the guest's own stack.
 */
export function parkPlacement<P>(calls: Calls<P>, park: (p: P) => void): Placement<P> {
  function handlers(seat: Seat<P>): number {
    const { progress, deadline } = seat
    let first = 0
    while (seat.dispatch && calls.deliverable(seat.proc)) {
      seat.progress = 0
      seat.deadline = NO_DEADLINE
      const flags = seat.dispatch() as number
      if (!(flags & RAN)) break
      first = join(first, flags)
    }
    seat.progress = progress
    seat.deadline = deadline
    return first
  }
  function finish(seat: Seat<P>, spec: BlockingImport, first: number, a: number, b: number, c: number, d: number): number {
    let result = first
    while (result === BLOCK) {
      park(seat.proc)
      if (calls.gone(seat.proc)) throw LEAVE
      if (calls.deliverable(seat.proc) && !repeats(spec.restart, handlers(seat)))
        result = spec.interrupted(a, b, c, d)
      else result = spec.call(a, b, c, d)
    }
    if (result === GONE) throw LEAVE
    handlers(seat)
    return result
  }
  return {
    blocking(seat, spec) {
      const { call } = spec
      return (a: number, b: number, c: number, d: number) => {
        const result = call(a, b, c, d)
        if (result !== BLOCK && result !== GONE && !calls.deliverable(seat.proc)) return result
        return finish(seat, spec, result, a, b, c, d)
      }
    },
  }
}
