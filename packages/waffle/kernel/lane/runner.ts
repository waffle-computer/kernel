/// <reference lib="webworker" />
/** A Worker for one program that runs JavaScript in its realm. It has a lane and nothing else of the kernel. */
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import { holdLock, isTaken } from "../../store/disk/web-locks.ts"
import { newBroken, wrapped } from "../abi/gate.ts"
import { LEAVE } from "../abi/trap.ts"
import { Guest, type OwnSize } from "../abi/guest.ts"
import { Ask, type OutsideMemory, PAGE } from "../worker/first-memory.ts"
import { growAhead } from "../worker/grow-ahead.ts"
import { takePageClock } from "../worker/page-clock.ts"
import { wantedBy } from "../abi/wanted.ts"
import { TABLES_VERSION } from "../tables-version.ts"
import { type Adapter, type MakeAdapter, makerAt, textOf } from "./adapters.ts"
import { Caller } from "./caller.ts"
import type { RunnerStart, ToWaiting } from "./lane-host.ts"
import { FAULT, Handled } from "./layout.ts"
import type { Connection, RunnerLives, RunnerSetup, ToRunner } from "./messages.ts"
import { closeRealm, report } from "./realm.ts"
import { ALWAYS } from "./shapes.ts"

const SIGSEGV = 11

/**
 * The memory of a program with an adapter. `view` and `bytes` go over all of it, also over what was made ahead and the program
 * doesn't have yet. An adapter may keep them until the memory grows, which empties them, as if nothing were made ahead. Whoever
 * checks an address asks the program how far it goes, so a call gets EFAULT behind that.
 */
class LaneGuest extends Guest {
  private own: OwnSize = { value: 0 }

  /** `own` is the program's count of its pages. */
  lend(memory: WebAssembly.Memory, own: OwnSize): void {
    this.own = own
    this.bind(memory)
  }
  override pages(): number {
    return this.own.value
  }
  override upTo(end: number): number {
    return Math.min(end, this.own.value * PAGE)
  }
}

interface Exports {
  readonly memory: WebAssembly.Memory
  readonly _start: () => void
  readonly __waffle_signal_dispatch?: () => number
  readonly __waffle_ask: WebAssembly.Table
  readonly __waffle_pages: WebAssembly.Global<"i32">
}

/** Comes before or after the program that waits for it, and only when that has a `connect`. */
const connection = Promise.withResolvers<Connection>()
async function connect(caller: Caller): Promise<void> {
  const given = await connection.promise
  if ("failed" in given) return caller.refuse(given.failed)
  caller.port = given.port
}

/** What was loaded before the program came. Nothing when that failed. */
let ahead: Promise<MakeAdapter | undefined> | undefined
/**
 * Asks a second time only once the first has failed, which may have passed by then. When two imports fail while the page ends
 * this Worker, WebKit has no error for the second one and ends the process of the page.
 */
async function adapterAt(url: string): Promise<MakeAdapter> {
  return (await ahead) ?? makerAt(url)
}

interface Ready {
  readonly adapter: Adapter
  readonly imports: WebAssembly.Imports
  /** The kernel's own, also when the program gets another one from its adapter. */
  readonly exit: (status: number) => never
}
/** What the program needs before its first instruction. Nothing when it can't run or is gone, and the kernel's end knows that. */
async function prepare(
  caller: Caller,
  guest: Guest,
  { module, adapter: { url, connects }, argv, environ }: RunnerStart,
): Promise<Ready | undefined> {
  try {
    const [make] = await Promise.all([adapterAt(url), connects ? connect(caller) : undefined])
    const adapter = make(guest, caller)
    const own = caller.imports(wantedBy(module).concat(ALWAYS), argv, environ)
    const exit = own.wasi_snapshot_preview1!.proc_exit as Ready["exit"]
    const imports = joined(own, adapter.imports)
    closeRealm()
    return { adapter, imports, exit }
  } catch (error) {
    if (error !== LEAVE) leave(() => caller.refuse(textOf(error)))
    return undefined
  }
}
async function run(caller: Caller, guest: LaneGuest, start: RunnerStart): Promise<void> {
  const broken = newBroken()
  const ready = await prepare(caller, guest, start)
  if (!ready) return
  const { adapter, imports, exit } = ready
  const { name, module, outside } = start
  // A RangeError here can mean no memory. After the program begins it can mean a full stack.
  let instance: WebAssembly.Instance
  try {
    const env = outside && { ...imports.env, memory: new WebAssembly.Memory(outside) }
    instance = new WebAssembly.Instance(module, env ? { ...imports, env } : imports)
  } catch (error) {
    if (isFailedAllocation(error)) return leave(() => caller.noMemory(name))
    return leave(() => caller.refuse(textOf(error)))
  }
  try {
    caller.begins()
    const { memory, _start, __waffle_signal_dispatch, __waffle_ask, __waffle_pages } =
      instance.exports as unknown as Exports
    guest.lend(memory, __waffle_pages)
    // Nobody else waits for this Worker.
    __waffle_ask.set(
      Ask.PAUSE,
      wrapped("i", () => 0, broken),
    )
    __waffle_ask.set(
      Ask.GROW,
      wrapped(
        "i",
        ((missing: number) => larger(memory, outside!, missing)) as WebAssembly.ImportValue,
        broken,
      ),
    )
    caller.dispatch = adapter.dispatch ?? __waffle_signal_dispatch ?? ((): number => Handled.NOBODY)
    adapter.start?.(instance.exports)
    _start()
    exit((await adapter.after?.(instance)) ?? 0)
  } catch (thrown) {
    if (thrown === LEAVE) return
    const error: unknown = broken.value ?? thrown
    report(`${name}: ${textOf(error)}`)
    leave(() => caller.end(isOverflow(error) ? SIGSEGV : 0, FAULT))
  }
}
/** Whether the stack was full. A script can throw an object that throws again when somebody looks at it. */
function isOverflow(error: unknown): boolean {
  try {
    return error instanceof RangeError || (error as Error | undefined)?.name === "InternalError"
  } catch {
    return false
  }
}
/** 0 when there is no room. Nobody counts this memory: what limits it is its maximum and the browser. */
function larger(memory: WebAssembly.Memory, began: OutsideMemory, missing: number): number {
  const add = (pages: number): boolean => {
    try {
      memory.grow(pages)
      return true
    } catch {
      return false
    }
  }
  return growAhead(began, memory.buffer.byteLength / PAGE, missing, add) ? 1 : 0
}
function joined(lane: WebAssembly.Imports, own: Adapter["imports"] = {}): WebAssembly.Imports {
  for (const [module, imports] of Object.entries(own))
    lane[module] = { ...lane[module], ...imports }
  return lane
}
function leave(end: () => never): void {
  try {
    end()
  } catch (error) {
    if (error !== LEAVE) throw error
  }
}
let lookAgain = (): void => {}
/** Settled when the page has its lock again. When it never lost it, it ends this Worker. */
function askPage(): Promise<void> {
  postMessage({ otherLocks: true } satisfies RunnerLives)
  return new Promise((resolve) => (lookAgain = resolve))
}
/** No program begins before the page can see that this Worker lives, for the program could end it. */
async function live({ lockName, pageLock }: RunnerSetup): Promise<void> {
  const { locks } = navigator
  let [seesPage] = await Promise.all([isTaken(locks, pageLock), holdLock(locks, lockName)])
  while (!seesPage) {
    await askPage()
    seesPage = await isTaken(locks, pageLock)
  }
  postMessage({ lives: true } satisfies RunnerLives)
}
/** What the page passes on goes here, once this Worker has its lane. */
let take: ((given: ToWaiting) => Promise<void>) | undefined
function begin(setup: RunnerSetup): void {
  const { version, lane, port, spins } = setup
  // It would take the words of its lane for others.
  if (version !== TABLES_VERSION) return postMessage({ otherBuild: true } satisfies RunnerLives)
  const lives = live(setup)
  takePageClock((question) => postMessage(question))
  const guest = new LaneGuest()
  const caller = new Caller(lane, guest, { spins })
  const taken = async (given: ToWaiting): Promise<void> => {
    await lives
    if (!("ahead" in given)) return run(caller, guest, given)
    // The start tells when it fails again.
    ahead = makerAt(given.ahead).catch(() => undefined)
  }
  take = taken
  if (port) port.onmessage = ({ data }: MessageEvent<ToWaiting>) => void taken(data)
}
const isForWaiting = (data: ToRunner): data is ToWaiting => "ahead" in data || "module" in data
/**
 * This is no `onmessage`, because an adapter that is loaded ahead may set one of its own before the program comes. All that the page
 * sends is for this file, so the adapter hears nothing of it. What a script dispatches here itself is not from the page.
 */
addEventListener("message", (event: MessageEvent<ToRunner>) => {
  if (!event.isTrusted) return
  event.stopImmediatePropagation()
  const { data } = event
  if ("lane" in data) begin(data)
  else if (isForWaiting(data)) void take?.(data)
  else if ("again" in data) lookAgain()
  else connection.resolve(data)
})
