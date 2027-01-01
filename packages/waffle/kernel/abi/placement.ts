import { BLOCK, type Calls, type ExecRequest, GONE } from "./calls.ts"
import {
  type Broken,
  entrance,
  follow,
  gate,
  meter,
  newBroken,
  SLOW,
  suspended,
  wide,
  wrapped,
} from "./gate.ts"
import { LEAVE } from "./trap.ts"

/** What to do with a call that a handled signal interrupted, as docs/host-abi.md names them. */
export enum Restart {
  /** Repeat it if the first handler had SA_RESTART. */
  SYS = 1,
  /** Never repeat it once a handler has run. */
  NOHAND = 2,
  /** Always go on: a loop checkpoint. */
  NOINTR = 3,
  /** Go on, unless a handler without SA_RESTART took a signal that asks the program to end: it waits for a download, which can take long. See `ruleNow`. */
  DOWNLOAD = 4,
  /**
   * No handler runs in this wait, as in one of Linux for the disk. It runs when the call is over. A call in several steps counts on
   * that: a handler could give its descriptor to another file, and the next step would go on in that one.
   */
  DISK = 5,
}
/** What `__waffle_signal_dispatch` returns. */
const RAN = 1
const SA_RESTART = 2
export const NO_RESTART = 4
/** In place of that, for a program without a dispatcher. Its calls end for a signal, which stays until the program asks for it. */
const NOBODY = 8
/** The kernel adds this when the handler had no SA_RESTART and its signal asked the program to end. */
const ENDS = 16
const signatureOf = ({ arity, signature }: BlockingImport): string => signature ?? "i".repeat(arity)

/** One running image. The kernel changes `proc` when another process borrows the image. */
export interface Seat<P> {
  proc: P
  /**
   * `__waffle_signal_dispatch`, called the way the placement needs. Undefined when the guest has none. It gets the result of the
   * call when that is over, for a program that isn't told by the call itself, see `promisedWaits`.
   */
  dispatch: ((result?: number) => number | Promise<number>) | undefined
  /** What the call that is waiting has done so far. A new call finds the initial values. */
  progress: number
  deadline: number
  /** The program has just left a signal that is due where it is. The call goes on as if there were none, and its time limit counts. */
  isLeft: boolean
  /** What `exec` or `spawn` copied out of the program when it was first made. */
  request: ExecRequest | undefined
  /** What else calls note for themselves while they wait. */
  readonly notes: Note[]
  /** Why its program is over, when one of its calls broke down. */
  readonly broken: Broken
}
/** Whatever a call has noted for itself ends with that call, or the next one would take it for its own. */
export interface Note {
  /** Before handlers run, because their calls make notes of their own. Answers what brings this one back. */
  putAside(): () => void
  /** A call that had to wait is over, whatever ended it. */
  forget(): void
  /** After `forget`, when an exception of the program has left the call. Whoever made the call had no chance to tidy up. */
  leave?(): void
}
export const NO_DEADLINE = -1
export const newSeat = <P>(proc: P): Seat<P> => ({
  proc,
  dispatch: undefined,
  progress: 0,
  deadline: NO_DEADLINE,
  isLeft: false,
  request: undefined,
  notes: [],
  broken: newBroken(),
})
/** Why the program of this seat came back with `error`. That is a mere trap when a call broke down, see `gate.ts`. */
export function causeOf({ broken }: Pick<Seat<unknown>, "broken">, error: unknown): unknown {
  const cause: unknown = broken.value
  broken.value = undefined
  return cause ?? error
}
/** In place of a call's first answer: it has not been made, and handlers run before it. */
const NOT_MADE = -0x10003
/**
 * How often a call looks for handlers without one that runs. After a stop it looks again, because the next one may come before
 * they run. Not for ever, since a program can leave a signal where it is. The C library does while it has a lock of its own.
 */
const LOOKS = 3
/** So many calls before a placement that does not count them has to count anew. */
export const ENDLESS = 0x7fffffff

/** Forget a call that was cut off. Do this whenever a program has left the seat. */
export function clearSeat<P>(seat: Seat<P>): void {
  seat.progress = 0
  seat.deadline = NO_DEADLINE
  seat.isLeft = false
  seat.request = undefined
}
/** The one end of all calls that had to wait. Of a program that has left, nothing is used again. */
function endCall<P>(seat: Seat<P>): void {
  clearSeat(seat)
  for (const note of seat.notes) note.forget()
}
/**
 * An exception that leaves a signal handler, such as that of `siglongjmp`, ends the call that ran the handler. The program can
 * catch it and go on, and its next call must not find what this one had noted. Nothing catches `LEAVE`.
 */
export function endLeft<P>(seat: Seat<P>): void {
  endCall(seat)
  for (const note of seat.notes) note.leave?.()
}
function endThrown<P>(seat: Seat<P>, error: unknown): never {
  if (error !== LEAVE) endLeft(seat)
  throw error
}
/** A call that seldom waits ends in its wait. */
function endSeldom<P>(seat: Seat<P>, { interrupted }: SeldomWaits): number {
  endCall(seat)
  return interrupted()
}

export type SystemCall = (a: number, b: number, c: number, d: number, e: number) => number

export interface BlockingImport {
  /** Never blocks. It answers `BLOCK`, and is made again with the same arguments after the wait. */
  readonly call: SystemCall
  /**
   * Takes the place of `call` where a program's stack can be put aside. That always happens then, and the call runs on a stack of
   * its own, so a program whose stack is nearly full can't cut it off in the middle.
   */
  readonly apart?: (a: number) => Promise<number>
  /**
   * Whether the handlers that are due run before the call is made, because it would hold their signals back. Elsewhere a
   * signal interrupts a program, so one that has come is handled before the next call. Nothing interrupts a Worker. A
   * program that is stopped goes on first.
   */
  readonly holdsBack?: (a: number, b: number, c: number, d: number, e: number) => boolean
  /** The result when a handler ended the wait. */
  readonly interrupted: SystemCall
  readonly restart: Restart
  /** A handler can decline a restart without cancelling the thread. Only cancellation prevents the next wait. */
  readonly settled?: (
    result: number,
    restarts: boolean,
    a: number,
    b: number,
    cancelled: boolean,
  ) => number
  /** Defer handlers at this check. The answer can change between a wait and the end of the call. */
  readonly isQuiet?: (a: number) => boolean
  /**
   * The program goes on with the answer at once, also when its turn is over or it is stopped. Its next call makes up for that.
   * For an answer that is only true until others run.
   */
  readonly keepsTurn?: boolean
  /** How many i32 arguments the import has. */
  readonly arity: number
  /** Its arguments when they are not all i32, see `gate.ts`. */
  readonly signature?: string
  /** The import has no result. */
  readonly isVoid?: boolean
  /** It only runs the handlers that are due in the middle of another call, which isn't over with it. */
  readonly isInside?: boolean
  /** The kernel reaches it too, through exports that it calls itself. Nothing can be suspended there. */
  readonly fromHost?: boolean
  /** All its arguments, one letter each as in `gate.ts`, and who gets them before the call is made, when `call` takes too few. */
  readonly wide?: { readonly signature: string; keep(...args: never[]): void }
}
export function blockingImport<P>(
  placement: Placement<P>,
  seat: Seat<P>,
  spec: BlockingImport,
): WebAssembly.ImportValue {
  const call = placement.blocking(seat, spec)
  return spec.wide ? wide(spec.wide.signature, spec.wide.keep, call, spec.arity, seat.broken) : call
}
/** What becomes of a call that seldom waits when a handler has run meanwhile. */
export interface SeldomWaits {
  readonly restart: Restart
  /** The result when it is not made again. */
  readonly interrupted: () => number
  /** As `isLeft` of a seat, for calls that say themselves when another one begins. Nothing here sees the end of one that waited. */
  readonly left?: { isLeft: boolean }
}
/** How a program waits. */
export interface Placement<P> {
  blocking(seat: Seat<P>, spec: BlockingImport): WebAssembly.ImportValue
  /**
   * Wrap an import that is done at once, or nearly always. `signature` has one letter per argument, see `gate.ts`. With
   * `waits` it may answer `BLOCK`, when it has changed nothing, and is made again with the same arguments after the wait.
   */
  plain(
    seat: Seat<P>,
    call: WebAssembly.ImportValue,
    signature: string,
    waits?: SeldomWaits,
  ): WebAssembly.ImportValue
  /** Count what an import has just done as so many calls. */
  charge(units: number): void
  /** Refill an exhausted budget. The caller already owns the wait if this returns BLOCK. */
  renew(seat: Seat<P>): number
  /** How many calls the programs of this Worker may still make before the next look at the clock. For calls that need no JavaScript. */
  readonly budget: WebAssembly.Global
  /** A Wasm function for a program that is in the middle of a long instruction. It gets the bytes that were moved since the last time. */
  pause(seat: Seat<P>): WebAssembly.ImportValue
}
/** Moving this many bytes counts as one call. */
export const BYTES_PER_CALL = 16384

interface JspiNamespace {
  readonly Suspending: new (fn: (...args: number[]) => unknown) => WebAssembly.ImportValue
  promising(fn: unknown): (...args: number[]) => Promise<number>
}
export const Jspi = WebAssembly as unknown as JspiNamespace

/** Make functions that run a guest's exports on a stack that can be suspended. */
export interface Entrance {
  start(run: unknown): () => Promise<number>
  dispatch(run: unknown): () => Promise<number>
  /** `args` are the thread's number and its argument, and in front of them where its stack is saved if it goes on after a fork. */
  thread(run: unknown, ...args: readonly number[]): () => Promise<number>
}
export function jspiEntrance(once = true): Entrance {
  if (!once)
    return {
      start: (run) => Jspi.promising(run),
      dispatch: (run) => Jspi.promising(run),
      thread:
        (run, ...args) =>
        () =>
          Jspi.promising(run)(...args),
    }
  const { slot, start, dispatch, thread, again } = entrance()
  /** The program is entered first thing. Its function would keep an ended program's memory if it stayed in the slot until the next one. */
  const through =
    (enter: (...args: number[]) => Promise<number>) =>
    (run: unknown, ...args: readonly number[]) =>
    () => {
      slot.set(0, run)
      try {
        return enter(...args)
      } finally {
        slot.set(0, null)
      }
    }
  const begin = through(Jspi.promising(thread))
  const goOn = through(Jspi.promising(again))
  return {
    start: through(Jspi.promising(start)),
    dispatch: through(Jspi.promising(dispatch)),
    thread: (run, ...args) => (args.length === 2 ? begin : goOn)(run, ...args),
  }
}

type TurnCalls<P> = Pick<
  Calls<P>,
  | "deliverable"
  | "takeAskedPage"
  | "isAskedToEnd"
  | "cutShort"
  | "gone"
  | "stops"
  | "isStopped"
  | "tick"
  | "handling"
  | "spent"
>

/** Whether a handler has to run now, while the call waits or before it returns. */
const isDue = <P>(
  calls: TurnCalls<P>,
  { proc }: Seat<P>,
  { isQuiet, restart }: BlockingImport,
  a: number,
): boolean => restart !== Restart.DISK && calls.deliverable(proc) && !isQuiet?.(a)

/** What a signal does to the wait that a call has just asked for. While the page brings a file, it is the same for all calls. */
const ruleNow = <P>(
  calls: TurnCalls<P>,
  { proc }: Seat<P>,
  { restart }: SeldomWaits | BlockingImport,
): Restart => (calls.takeAskedPage?.(proc) ? Restart.DOWNLOAD : restart)

/** Whether no signal ends the call. */
const goesOn = (restart: Restart): boolean => restart === Restart.NOINTR || restart === Restart.DISK

/** Whether the interrupted call is repeated, from the first handler's flags. Zero: none ran, and `NOBODY`: there is none. */
function repeats(restart: Restart, ran: number): boolean {
  if (ran === 0 || restart === Restart.NOINTR) return true
  if (restart === Restart.DOWNLOAD) return (ran & (ENDS | NO_RESTART)) === 0
  return restart === Restart.SYS && (ran & (SA_RESTART | NO_RESTART)) === SA_RESTART
}
/** Make a call after handlers that ran before it. The C library says no when its thread is to be cancelled, which ends a wait. */
function madeAfter(
  ran: number,
  { call, interrupted, restart }: BlockingImport,
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
): number {
  const mayBegin = restart === Restart.NOINTR || (ran & NO_RESTART) === 0
  return mayBegin ? call(a, b, c, d, e) : interrupted(a, b, c, d, e)
}
/**
 * Whether the call ends for a signal that the C library has put off. It tells the library so, which lets the signal in and
 * makes the call again. In a program without a dispatcher no handler can end a download, so there the signal itself does.
 */
function isCut<P>(calls: TurnCalls<P>, { proc, dispatch }: Seat<P>, restart: Restart): boolean {
  if (restart === Restart.DOWNLOAD) return !dispatch && calls.isAskedToEnd?.(proc) === true
  return !goesOn(restart) && calls.cutShort?.(proc, restart === Restart.SYS) === true
}
/** The same, before each wait. A signal that has ended the program may have come before the call could note that it waits. */
function endsNow<P>(calls: TurnCalls<P>, seat: Seat<P>, restart: Restart): boolean {
  if (calls.gone(seat.proc)) throw LEAVE
  return isCut(calls, seat, restart)
}
/** Whether a signal changes nothing for a call that waits and isn't cut: nobody takes it, and the call goes on for every one. */
const isFutile = <P>({ dispatch }: Seat<P>, restart: Restart): boolean =>
  restart === Restart.DISK ||
  (!dispatch && (restart === Restart.NOINTR || restart === Restart.DOWNLOAD))
/** Notes whether the program has left the signals that are due, after its handlers `ran`. Then the call looks once more and waits. */
function noteLeft<P>(
  calls: TurnCalls<P>,
  { proc }: Seat<P>,
  { left }: SeldomWaits,
  ran: number,
): void {
  if (left) left.isLeft = !(ran & RAN) && calls.deliverable(proc)
}
/** In the place of a number of stops: it is stopped now. */
const IS_STOPPED = -1
/**
 * What `wasStopped` compares after a sleep. To be asked before `deliverable`: it may go on between the two looks, and then its handlers
 * are due at once. The number comes first, or a stop between the two would count as an old one.
 */
function stopsBefore<P>(calls: TurnCalls<P>, { proc }: Seat<P>): number {
  const stops = calls.stops?.(proc) ?? 0
  return calls.isStopped?.(proc) ? IS_STOPPED : stops
}
/** Whether a sleep began or went on while the program was stopped. */
const wasStopped = <P>(calls: TurnCalls<P>, proc: P, before: number): boolean =>
  (calls.stops?.(proc) ?? 0) !== before
/** Whether a call that waits sleeps now, or runs its handlers first. Signals that the program has left alone wait until after a sleep. */
function hasToSleep<P>(seat: Seat<P>, isHandlerDue: boolean): boolean {
  const { isLeft } = seat
  seat.isLeft = false
  return isLeft || !isHandlerDue
}
/** Of several handlers the first one decides, but any of them can end a download, and a cancel ends everything. */
function join(first: number, flags: number): number {
  if (flags & NO_RESTART) return RAN | NO_RESTART
  return first === 0 ? flags : first | (flags & ENDS)
}
/** What a handler answered, and whether it ends a download. */
const withEnd = (flags: number, isAsked: boolean): number =>
  isAsked && (flags & (RAN | SA_RESTART)) === RAN ? flags | ENDS : flags
/** Puts aside what a call has noted, for the time of its handlers. Answers what brings it all back. */
function putAside<P>(seat: Seat<P>): () => void {
  const { progress, deadline, request } = seat
  const restores = seat.notes.map((note) => note.putAside())
  return () => {
    seat.progress = progress
    seat.deadline = deadline
    seat.request = request
    for (const restore of restores) restore()
  }
}

/** What `promisedWaits` offers. */
export interface Waits<P> {
  /** Wait, and leave when the process has ended meanwhile. */
  rest(p: P): Promise<void>
  /** What is left of a call whose first try answered `first`: its waits, and the signal handlers that are due. */
  finish(
    seat: Seat<P>,
    spec: BlockingImport,
    first: number,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ): Promise<number>
  /** The call from its first try on. A number unless it has to wait or handlers are due. */
  whole(
    seat: Seat<P>,
    spec: BlockingImport,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ): number | Promise<number>
  /** Wait for a call that seldom does. `BLOCK` to make it again, or its result. */
  again(seat: Seat<P>, waits: SeldomWaits): Promise<number>
}
/** Calls that wait without stopping their Worker, whatever carries the promise to the program. */
export function promisedWaits<P>(calls: TurnCalls<P>, wait: (p: P) => Promise<void>): Waits<P> {
  async function rest(p: P): Promise<void> {
    await wait(p)
    if (calls.gone(p)) throw LEAVE
  }
  /**
   * Waits for a call. As on Linux, one that was woken looks again before any handler runs, so it gets what it was woken for.
   * One that was stopped, before or meanwhile, runs its handlers first. Answers whether it was.
   */
  async function sleep(p: P, stops: number): Promise<boolean> {
    await rest(p)
    return wasStopped(calls, p, stops)
  }
  /**
   * A handler makes calls of its own on this seat, so the waiting call's progress is put aside. A program can leave the
   * signal where it is, whatever it says, so it is asked each time whether its turn is over. `result` is that of a call that is over.
   */
  async function handlers(seat: Seat<P>, result?: number): Promise<number> {
    const bringBack = putAside(seat)
    let first = 0
    try {
      for (let left = LOOKS; left > 0 && seat.dispatch && calls.deliverable(seat.proc);) {
        clearSeat(seat)
        const { dispatch } = seat
        const flags = await handled(seat.proc, () => dispatch(result))
        if (flags & RAN) first = join(first, flags)
        else left--
        const turn = calls.tick(seat.proc)
        if (turn === GONE) throw LEAVE
        if (turn === BLOCK) await rest(seat.proc)
      }
    } catch (error) {
      // A handler that jumps out ends this call and none that is further out.
      if (error !== LEAVE) bringBack()
      throw error
    }
    bringBack()
    return first === 0 && !seat.dispatch ? NOBODY : first
  }
  async function handled(proc: P, dispatch: () => number | Promise<number>): Promise<number> {
    const isAsked = calls.handling?.(proc)
    let hasAsked = false
    let flags = 0
    try {
      flags = await dispatch()
    } finally {
      hasAsked = isAsked?.() === true
    }
    return withEnd(flags, hasAsked)
  }
  /** The first try of a call that would hold signals back, see `holdsBack`. */
  async function afterHandlers(
    seat: Seat<P>,
    spec: BlockingImport,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ): Promise<number> {
    let ran = 0
    for (let left = LOOKS; left > 0 && spec.holdsBack!(a, b, c, d, e); left--) {
      if (calls.spent(seat.proc)) await rest(seat.proc)
      ran = join(ran, await handlers(seat))
    }
    return madeAfter(ran, spec, a, b, c, d, e)
  }
  async function finish(
    seat: Seat<P>,
    spec: BlockingImport,
    first: number,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ): Promise<number> {
    try {
      let result = first === NOT_MADE ? await afterHandlers(seat, spec, a, b, c, d, e) : first
      // It holds until the call is made again, also when a program that was stopped goes on.
      let rule = ruleNow(calls, seat, spec)
      while (result === BLOCK) {
        if (endsNow(calls, seat, rule)) {
          result = spec.interrupted(a, b, c, d, e)
          break
        }
        const stops = stopsBefore(calls, seat)
        const sleeps = hasToSleep(seat, isDue(calls, seat, spec, a))
        if (sleeps && (await sleep(seat.proc, stops)) && isDue(calls, seat, spec, a)) continue
        const ran = sleeps ? 0 : await handlers(seat)
        seat.isLeft = !sleeps && !(ran & RAN) && calls.deliverable(seat.proc)
        // Made again before it waits, because what it waits for may have come meanwhile.
        result = repeats(rule, ran) ? spec.call(a, b, c, d, e) : spec.interrupted(a, b, c, d, e)
        rule = ruleNow(calls, seat, spec)
      }
      if (result === GONE) throw LEAVE
      endCall(seat)
      // One that is stopped runs its handlers when it goes on.
      if (!spec.keepsTurn && calls.spent(seat.proc)) await rest(seat.proc)
      let ran = 0
      // Others run between the end of `handlers` and here, and may have sent more. A thread that leaves would take that with it.
      while (isDue(calls, seat, spec, a)) {
        const flags = await handlers(seat, spec.isInside ? undefined : result)
        if (!(flags & RAN)) break
        ran = join(ran, flags)
      }
      return spec.settled
        ? spec.settled(result, repeats(Restart.SYS, ran), a, b, (ran & NO_RESTART) !== 0)
        : result
    } catch (error) {
      return endThrown(seat, error)
    }
  }
  function whole(
    seat: Seat<P>,
    spec: BlockingImport,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ): number | Promise<number> {
    if (spec.holdsBack?.(a, b, c, d, e)) return finish(seat, spec, NOT_MADE, a, b, c, d, e)
    const result = spec.call(a, b, c, d, e)
    if (result === GONE) throw LEAVE
    const goesOn = result !== BLOCK && !isDue(calls, seat, spec, a)
    if (goesOn && (spec.keepsTurn || !calls.spent(seat.proc))) return result
    return finish(seat, spec, result, a, b, c, d, e)
  }
  async function again(seat: Seat<P>, waits: SeldomWaits): Promise<number> {
    const { proc } = seat
    const rule = ruleNow(calls, seat, waits)
    if (endsNow(calls, seat, rule)) return endSeldom(seat, waits)
    const stops = stopsBefore(calls, seat)
    if (waits.left?.isLeft || isFutile(seat, rule) || !calls.deliverable(proc)) {
      const hasStopped = await sleep(proc, stops)
      // After every sleep, also when handlers run first now: with this mark the call would sleep over the next signal.
      if (waits.left) waits.left.isLeft = false
      if (!hasStopped || rule === Restart.DISK || !calls.deliverable(proc)) return BLOCK
    }
    try {
      const ran = await handlers(seat)
      noteLeft(calls, seat, waits, ran)
      return repeats(rule, ran) ? BLOCK : endSeldom(seat, waits)
    } catch (error) {
      return endThrown(seat, error)
    }
  }
  return { rest, finish, whole, again }
}

type Work = () => number | Promise<number>
interface Waiter {
  /** A Wasm function without arguments. It does what was handed over last, and may suspend the program meanwhile. */
  readonly wait: WebAssembly.ImportValue
  /** Leaves the rest of a call to `wait`, which has to be called next. */
  handOver(work: Work): void
}
/**
 * The one suspending function of a Worker. Firefox takes 0.1 to 0.2 ms for each instance that imports one, also when it is
 * the same again. The Wasm function around this one costs its importers nothing.
 */
function newWaiter(): Waiter {
  const nothing = (): never => {
    throw new Error("nothing was handed over to wait for")
  }
  let handed: Work = nothing
  const suspending = new Jspi.Suspending(() => {
    const work = handed
    handed = nothing
    return work()
  })
  const handOver = (work: Work): void => {
    handed = work
  }
  return { wait: suspended(suspending), handOver }
}

/** The meter and a transfer inside an existing promise use the same turn boundary. */
function renewBudget<P>(calls: TurnCalls<P>, budget: WebAssembly.Global, units: number) {
  return (seat: Seat<P>): number => {
    budget.value = units
    const turn = calls.tick(seat.proc)
    if (turn === GONE) throw LEAVE
    return turn
  }
}

/**
 * Suspend the guest's stack with JSPI. Each import tries its call as a plain one first, and only what is left of it goes to
 * the Worker's suspending function. So a call that is done at once creates no promise, and a loop check may run where the
 * engine allows no suspension, such as an export that the kernel calls directly.
 */
export function jspiPlacement<P>(
  calls: TurnCalls<P>,
  wait: (p: P) => Promise<void>,
  meteredCalls = 0,
): Placement<P> {
  const budget = new WebAssembly.Global({ value: "i32", mutable: true }, meteredCalls || ENDLESS)
  const { rest, finish, again } = promisedWaits(calls, wait)
  const waiter = newWaiter()
  /** One for all calls of a seat that have the same `waits`. */
  const rests = new WeakMap<Seat<P>, Map<SeldomWaits | undefined, WebAssembly.ImportValue>>()
  function restOf(seat: Seat<P>, waits: SeldomWaits | undefined): WebAssembly.ImportValue {
    let known = rests.get(seat)
    if (!known) rests.set(seat, (known = new Map()))
    let made = known.get(waits)
    if (!made) known.set(waits, (made = newRest(seat, waits)))
    return made
  }
  function newRest(seat: Seat<P>, waits: SeldomWaits | undefined): WebAssembly.ImportValue {
    const first = (result: number): number => {
      waiter.handOver(() => leave(seat, waits, result))
      return SLOW
    }
    return follow("i", first, waiter.wait, seat.broken)
  }
  function leave(seat: Seat<P>, waits: SeldomWaits | undefined, result: number): Promise<number> {
    if (waits && result === BLOCK) return again(seat, waits)
    return rest(seat.proc).then(() => result)
  }
  const renew = renewBudget(calls, budget, meteredCalls || ENDLESS)
  /** All of a call that runs `apart`. Its end is that of every other call. */
  async function aside(
    seat: Seat<P>,
    spec: BlockingImport,
    apart: (a: number) => Promise<number>,
    a: number,
  ): Promise<number> {
    // From here on this isn't the program's stack.
    await undefined
    const result = await apart(a).catch((error: unknown) => endThrown(seat, error))
    return finish(seat, spec, result, a, 0, 0, 0, 0)
  }
  function metered(
    seat: Seat<P>,
    call: WebAssembly.ImportValue,
    signature: string,
    waits?: SeldomWaits,
  ): WebAssembly.ImportValue {
    const isOver = (): number => renew(seat)
    return meter(signature, call, isOver, restOf(seat, waits), budget, seat.broken)
  }
  const charge = (units: number): void => void (budget.value -= units)
  const isMetered = meteredCalls > 0
  return {
    plain: (seat, call, signature, waits) =>
      isMetered || waits
        ? metered(seat, call, signature, waits)
        : wrapped(signature, call, seat.broken),
    charge: isMetered ? charge : () => {},
    renew,
    budget,
    pause: (seat) =>
      metered(
        seat,
        ((bytes: number) => {
          charge((bytes >>> 0) / BYTES_PER_CALL)
          return 0
        }) as WebAssembly.ImportValue,
        "i",
      ),
    blocking(seat, spec) {
      const { call, holdsBack, keepsTurn, apart } = spec
      const signature = signatureOf(spec)
      if (apart) {
        const handOver = (a: number): void => waiter.handOver(() => aside(seat, spec, apart, a))
        return gate(signature, () => SLOW, handOver, waiter.wait, seat.broken, spec.isVoid)
      }
      // Nothing else runs in this Worker before what is left of the call takes it.
      let first = 0
      const once: SystemCall = (a, b, c, d, e) => {
        if (holdsBack?.(a, b, c, d, e)) {
          first = NOT_MADE
          return SLOW
        }
        const result = call(a, b, c, d, e)
        if (result === GONE) throw LEAVE
        const goesOn = result !== BLOCK && !isDue(calls, seat, spec, a)
        if (goesOn && (keepsTurn || !calls.spent(seat.proc))) return result
        first = result
        return SLOW
      }
      const keep = (a: number, b: number, c: number, d: number, e: number): void => {
        const result = first
        waiter.handOver(() => finish(seat, spec, result, a, b, c, d, e))
      }
      return gate(signature, once, keep, waiter.wait, seat.broken, spec.isVoid)
    },
  }
}

/**
 * Stop the whole Worker while the guest waits, for a kernel whose state is shared memory. `park`
 * returns when the wait may be over. Handlers run on the guest's own stack.
 */
export function parkPlacement<P>(calls: TurnCalls<P>, park: (p: P) => void): Placement<P> {
  /** Waits for a call, and answers whether the program was stopped, as above. */
  function sleep(p: P, stops: number): boolean {
    park(p)
    if (calls.gone(p)) throw LEAVE
    return wasStopped(calls, p, stops)
  }
  /** A program that is stopped, by this call or by another program, sleeps in `spent` until it goes on. */
  function rest(p: P): void {
    calls.spent(p)
    if (calls.gone(p)) throw LEAVE
  }
  function handlers(seat: Seat<P>): number {
    const bringBack = putAside(seat)
    let first = 0
    try {
      for (let left = LOOKS; left > 0 && seat.dispatch && calls.deliverable(seat.proc);) {
        clearSeat(seat)
        const flags = handled(seat.proc, seat.dispatch)
        if (flags & RAN) first = join(first, flags)
        else left--
        const turn = calls.tick(seat.proc)
        if (turn === GONE) throw LEAVE
        if (turn === BLOCK) park(seat.proc)
      }
    } catch (error) {
      // As above.
      if (error !== LEAVE) bringBack()
      throw error
    }
    bringBack()
    return first === 0 && !seat.dispatch ? NOBODY : first
  }
  function handled(proc: P, dispatch: () => number | Promise<number>): number {
    const isAsked = calls.handling?.(proc)
    let hasAsked = false
    let flags = 0
    try {
      flags = dispatch() as number
    } finally {
      hasAsked = isAsked?.() === true
    }
    return withEnd(flags, hasAsked)
  }
  /** As above. */
  function afterHandlers(
    seat: Seat<P>,
    spec: BlockingImport,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ): number {
    let ran = 0
    for (let left = LOOKS; left > 0 && spec.holdsBack!(a, b, c, d, e); left--) {
      rest(seat.proc)
      ran = join(ran, handlers(seat))
    }
    return madeAfter(ran, spec, a, b, c, d, e)
  }
  function finish(
    seat: Seat<P>,
    spec: BlockingImport,
    first: number,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ): number {
    try {
      let result = first === NOT_MADE ? afterHandlers(seat, spec, a, b, c, d, e) : first
      let rule = ruleNow(calls, seat, spec)
      while (result === BLOCK) {
        // All as above.
        if (endsNow(calls, seat, rule)) {
          result = spec.interrupted(a, b, c, d, e)
          break
        }
        const stops = stopsBefore(calls, seat)
        const sleeps = hasToSleep(seat, isDue(calls, seat, spec, a))
        if (sleeps && sleep(seat.proc, stops) && isDue(calls, seat, spec, a)) continue
        const ran = sleeps ? 0 : handlers(seat)
        seat.isLeft = !sleeps && !(ran & RAN) && calls.deliverable(seat.proc)
        result = repeats(rule, ran) ? spec.call(a, b, c, d, e) : spec.interrupted(a, b, c, d, e)
        rule = ruleNow(calls, seat, spec)
      }
      if (result === GONE) throw LEAVE
      endCall(seat)
      if (!spec.keepsTurn) rest(seat.proc)
      const ran = isDue(calls, seat, spec, a) ? handlers(seat) : 0
      return spec.settled
        ? spec.settled(
            result,
            !(ran & RAN) || repeats(Restart.SYS, ran),
            a,
            b,
            (ran & NO_RESTART) !== 0,
          )
        : result
    } catch (error) {
      return endThrown(seat, error)
    }
  }
  /** As with JSPI: `BLOCK` to make the call again, or its result. */
  function again(seat: Seat<P>, waits: SeldomWaits): number {
    const { proc } = seat
    const rule = ruleNow(calls, seat, waits)
    if (endsNow(calls, seat, rule)) return endSeldom(seat, waits)
    const stops = stopsBefore(calls, seat)
    if (waits.left?.isLeft || isFutile(seat, rule) || !calls.deliverable(proc)) {
      const hasStopped = sleep(proc, stops)
      // After every sleep, also when handlers run first now: with this mark the call would sleep over the next signal.
      if (waits.left) waits.left.isLeft = false
      if (!hasStopped || rule === Restart.DISK || !calls.deliverable(proc)) return BLOCK
    }
    try {
      const ran = handlers(seat)
      noteLeft(calls, seat, waits, ran)
      return repeats(rule, ran) ? BLOCK : endSeldom(seat, waits)
    } catch (error) {
      return endThrown(seat, error)
    }
  }
  const budget = new WebAssembly.Global({ value: "i32", mutable: true }, ENDLESS)
  const renew = renewBudget(calls, budget, ENDLESS)
  return {
    plain(seat, call, signature, waits) {
      if (!waits) return wrapped(signature, call, seat.broken)
      const rest = (result: number): number => {
        if (result === BLOCK) return again(seat, waits)
        budget.value = ENDLESS
        return result
      }
      return meter(signature, call, () => 0, rest, budget, seat.broken)
    },
    charge() {},
    renew,
    budget,
    pause: (seat) =>
      wrapped(
        "i",
        (() => {
          if (renew(seat) === BLOCK) park(seat.proc)
          return 0
        }) as WebAssembly.ImportValue,
        seat.broken,
      ),
    blocking(seat, spec) {
      const { call, holdsBack, keepsTurn } = spec
      const whole: SystemCall = (a, b, c, d, e) => {
        if (holdsBack?.(a, b, c, d, e)) return finish(seat, spec, NOT_MADE, a, b, c, d, e)
        const result = call(a, b, c, d, e)
        if (result === GONE) throw LEAVE
        if (result !== BLOCK && !keepsTurn) rest(seat.proc)
        if (result !== BLOCK && !isDue(calls, seat, spec, a)) return result
        return finish(seat, spec, result, a, b, c, d, e)
      }
      return wrapped(signatureOf(spec), whole as WebAssembly.ImportValue, seat.broken, spec.isVoid)
    },
  }
}
