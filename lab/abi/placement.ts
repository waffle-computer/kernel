import { BLOCK, type Calls, type ExecRequest, GONE } from "./calls.ts"
import { entrance, gate, meter, narrow, SLOW } from "./gate.ts"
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
  /** What `exec` or `spawn` copied out of the program when it was first made. */
  request: ExecRequest | undefined
  /** What the plain half of a gated call answered, for the half that waits. */
  first: number
}
export const NO_DEADLINE = -1
/** So many calls before a placement that does not count them has to count anew. */
const ENDLESS = 0x7fffffff

/** Forget a call that was cut off. Do this whenever a program has left the seat. */
export function clearSeat<P>(seat: Seat<P>): void {
  seat.progress = 0
  seat.deadline = NO_DEADLINE
  seat.request = undefined
}

export type SystemCall = (a: number, b: number, c: number, d: number) => number

export interface BlockingImport {
  /** Never blocks. It answers `BLOCK`, and is made again with the same arguments after the wait. */
  readonly call: SystemCall
  /** Answers like `call` where that is all there is to it: no handler is due and the program goes on. Otherwise it does nothing and answers `SLOW`. */
  readonly quick?: SystemCall
  /** The result when a handler ended the wait. */
  readonly interrupted: SystemCall
  readonly restart: Restart
  /** How many i32 arguments the import has. */
  readonly arity: number
  /** The kernel reaches it too, through exports that it calls itself. Nothing can be suspended there. */
  readonly fromHost?: boolean
}
/** What becomes of a call that seldom waits when a handler has run meanwhile. */
export interface SeldomWaits {
  readonly restart: Restart
  /** The result when it is not made again. */
  readonly interrupted: () => number
}
/** How a program waits. */
export interface Placement<P> {
  blocking(seat: Seat<P>, spec: BlockingImport): WebAssembly.ImportValue
  /**
   * Wrap an import that is done at once, or nearly always. `signature` has one letter per argument, see `gate.ts`. With
   * `waits` it may answer `BLOCK`, when it has changed nothing, and is made again with the same arguments after the wait.
   */
  plain(seat: Seat<P>, call: WebAssembly.ImportValue, signature: string, waits?: SeldomWaits): WebAssembly.ImportValue
}

interface JspiNamespace {
  readonly Suspending: new (fn: (...args: number[]) => number | Promise<number>) => WebAssembly.ImportValue
  promising(fn: unknown): (...args: number[]) => Promise<number>
}
export const Jspi = WebAssembly as unknown as JspiNamespace

/** Make functions that run a guest's exports on a stack that can be suspended. */
export interface Entrance {
  start(run: unknown): () => Promise<number>
  dispatch(run: unknown): () => Promise<number>
}
export function jspiEntrance(once = true): Entrance {
  if (!once) return { start: (run) => Jspi.promising(run), dispatch: (run) => Jspi.promising(run) }
  const { slot, start, dispatch } = entrance()
  const through = (enter: () => Promise<number>) => (run: unknown) => () => {
    slot.set(0, run)
    return enter()
  }
  return { start: through(Jspi.promising(start)), dispatch: through(Jspi.promising(dispatch)) }
}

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
 * promise. `gated` puts a plain import in front of the suspending one.
 */
export function jspiPlacement<P>(calls: Calls<P>, wait: (p: P) => Promise<void>, gated = true, meteredCalls = 0): Placement<P> {
  const budget = new WebAssembly.Global({ value: "i32", mutable: true }, meteredCalls || ENDLESS)
  async function rest(p: P): Promise<void> {
    await wait(p)
    if (calls.gone(p)) throw LEAVE
  }
  /** A handler makes calls of its own on this seat, so the waiting call's progress is put aside. */
  async function handlers(seat: Seat<P>): Promise<number> {
    const { progress, deadline, request } = seat
    let first = 0
    while (seat.dispatch && calls.deliverable(seat.proc)) {
      clearSeat(seat)
      const flags = await seat.dispatch()
      if (!(flags & RAN)) break
      first = join(first, flags)
    }
    seat.progress = progress
    seat.deadline = deadline
    seat.request = request
    return first
  }
  async function finish(
    seat: Seat<P>, spec: BlockingImport, first: number, a: number, b: number, c: number, d: number,
  ): Promise<number> {
    let result = first
    while (result === BLOCK) {
      // The signal that ended it may have come before the call could note that it waits.
      if (calls.gone(seat.proc)) throw LEAVE
      if (!calls.deliverable(seat.proc)) await wait(seat.proc)
      if (calls.gone(seat.proc)) throw LEAVE
      if (calls.deliverable(seat.proc) && !repeats(spec.restart, await handlers(seat)))
        result = spec.interrupted(a, b, c, d)
      else result = spec.call(a, b, c, d)
    }
    if (result === GONE) throw LEAVE
    await handlers(seat)
    if (calls.spent(seat.proc)) await rest(seat.proc)
    return result
  }
  /** Wait for a call that seldom does. `BLOCK` to make it again, or its result. */
  async function again(seat: Seat<P>, { restart, interrupted }: SeldomWaits): Promise<number> {
    const { proc } = seat
    if (calls.gone(proc)) throw LEAVE
    if (!calls.deliverable(proc)) await wait(proc)
    if (calls.gone(proc)) throw LEAVE
    const isCut = calls.deliverable(proc) && !repeats(restart, await handlers(seat))
    return isCut ? interrupted() : BLOCK
  }
  /** One for all calls of a seat that have the same `waits`, since Firefox takes its time to make one. */
  const rests = new WeakMap<Seat<P>, Map<SeldomWaits | undefined, WebAssembly.ImportValue>>()
  function restOf(seat: Seat<P>, waits: SeldomWaits | undefined): WebAssembly.ImportValue {
    let known = rests.get(seat)
    if (!known) rests.set(seat, (known = new Map()))
    let made = known.get(waits)
    if (!made) known.set(waits, (made = new Jspi.Suspending((result) => leave(seat, waits, result!))))
    return made
  }
  function leave(seat: Seat<P>, waits: SeldomWaits | undefined, result: number): number | Promise<number> {
    if (waits && result === BLOCK) return again(seat, waits)
    budget.value = meteredCalls || ENDLESS
    return calls.tick(seat.proc) === BLOCK ? rest(seat.proc).then(() => result) : result
  }
  return {
    plain(seat, call, signature, waits) {
      if (meteredCalls === 0 && !waits) return narrow(signature, call)
      return meter(signature, call, restOf(seat, waits), budget)
    },
    blocking(seat, spec) {
      const { call, quick } = spec
      const whole = (a: number, b: number, c: number, d: number): number | Promise<number> => {
        const result = call(a, b, c, d)
        if (result === GONE) throw LEAVE
        if (result !== BLOCK && !calls.deliverable(seat.proc)) return result
        return finish(seat, spec, result, a, b, c, d)
      }
      if (gated && quick) return gate(spec.arity, quick, new Jspi.Suspending((a, b, c, d) => whole(a!, b!, c!, d!)))
      if (gated || spec.fromHost) {
        const plain = (a: number, b: number, c: number, d: number): number => {
          const result = call(a, b, c, d)
          if (result === GONE) throw LEAVE
          if (result !== BLOCK && !calls.deliverable(seat.proc) && !calls.spent(seat.proc)) return result
          seat.first = result
          return SLOW
        }
        return gate(spec.arity, plain, new Jspi.Suspending((a, b, c, d) => finish(seat, spec, seat.first, a!, b!, c!, d!)))
      }
      return new Jspi.Suspending((a, b, c, d) => whole(a!, b!, c!, d!))
    },
  }
}

/**
 * Stop the whole Worker while the guest waits, for a kernel whose state is shared memory. `park`
 * returns when the wait may be over. Handlers run on the guest's own stack.
 */
export function parkPlacement<P>(calls: Calls<P>, park: (p: P) => void): Placement<P> {
  function handlers(seat: Seat<P>): number {
    const { progress, deadline, request } = seat
    let first = 0
    while (seat.dispatch && calls.deliverable(seat.proc)) {
      clearSeat(seat)
      const flags = seat.dispatch() as number
      if (!(flags & RAN)) break
      first = join(first, flags)
    }
    seat.progress = progress
    seat.deadline = deadline
    seat.request = request
    return first
  }
  function finish(seat: Seat<P>, spec: BlockingImport, first: number, a: number, b: number, c: number, d: number): number {
    let result = first
    while (result === BLOCK) {
      // The signal that ended it may have come before the call could note that it waits.
      if (calls.gone(seat.proc)) throw LEAVE
      if (!calls.deliverable(seat.proc)) park(seat.proc)
      if (calls.gone(seat.proc)) throw LEAVE
      if (calls.deliverable(seat.proc) && !repeats(spec.restart, handlers(seat)))
        result = spec.interrupted(a, b, c, d)
      else result = spec.call(a, b, c, d)
    }
    if (result === GONE) throw LEAVE
    handlers(seat)
    return result
  }
  /** As with JSPI: `BLOCK` to make the call again, or its result. */
  function again(seat: Seat<P>, { restart, interrupted }: SeldomWaits): number {
    const { proc } = seat
    if (calls.gone(proc)) throw LEAVE
    if (!calls.deliverable(proc)) park(proc)
    if (calls.gone(proc)) throw LEAVE
    const isCut = calls.deliverable(proc) && !repeats(restart, handlers(seat))
    return isCut ? interrupted() : BLOCK
  }
  const budget = new WebAssembly.Global({ value: "i32", mutable: true }, ENDLESS)
  return {
    plain(seat, call, signature, waits) {
      if (!waits) return narrow(signature, call)
      const rest = (result: number): number => {
        if (result === BLOCK) return again(seat, waits)
        budget.value = ENDLESS
        return result
      }
      return meter(signature, call, rest, budget)
    },
    blocking(seat, spec) {
      const { call, quick } = spec
      return (a: number, b: number, c: number, d: number) => {
        const first = quick ? quick(a, b, c, d) : SLOW
        if (first !== SLOW) return first
        const result = call(a, b, c, d)
        if (result === GONE) throw LEAVE
        if (result !== BLOCK && !calls.deliverable(seat.proc)) return result
        return finish(seat, spec, result, a, b, c, d)
      }
    },
  }
}
