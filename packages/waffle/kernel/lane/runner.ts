/// <reference lib="webworker" />
/** A Worker for one program that runs JavaScript in its realm. It has a lane and nothing else of the kernel. */
import { wrapped } from "../abi/gate.ts"
import type { GuestImport } from "../abi/imports.ts"
import { holdLock, isTaken } from "../../store/disk/web-locks.ts"
import { LEAVE } from "../abi/trap.ts"
import { Guest } from "../abi/wire.ts"
import { Ask } from "../worker/first-memory.ts"
import { takePageClock } from "../worker/page-clock.ts"
import { type Adapter, makerAt, textOf } from "./adapters.ts"
import { Caller } from "./caller.ts"
import type { RunnerStart } from "./lane-host.ts"
import { Handled } from "./layout.ts"
import type { Connection, RunnerInit, RunnerLives, ToRunner } from "./messages.ts"
import { report } from "./realm.ts"
import { ALWAYS } from "./shapes.ts"

const SIGSEGV = 11
const FAULT = 1

interface Exports {
  readonly memory: WebAssembly.Memory
  readonly _start: () => void
  readonly __waffle_signal_dispatch?: () => number
  readonly __waffle_ask: WebAssembly.Table
}

/**
 * What a script could do harm with, although it cannot reach the kernel's memory. The locks of the browser tell the kernel
 * which Workers live, its files are in the origin's storage, and a Worker of its own would have all of this again.
 */
const KEPT_BACK: readonly (readonly [holder: object | undefined, names: readonly string[]])[] = [
  [navigator, ["locks", "storage", "storageBuckets", "serviceWorker"]],
  [
    globalThis,
    [
      "Worker",
      "SharedWorker",
      "indexedDB",
      "caches",
      "webkitIndexedDB",
      "BroadcastChannel",
      "LockManager",
      "StorageManager",
      "FileSystemDirectoryHandle",
      "FileSystemFileHandle",
    ],
  ],
]
function closeRealm(): void {
  for (const [holder, names] of KEPT_BACK)
    for (
      let owner = holder;
      owner && owner !== Object.prototype;
      owner = Object.getPrototypeOf(owner) as object | undefined
    )
      takeAway(owner, names)
}
function takeAway(owner: object, names: readonly string[]): void {
  for (const name of names)
    if (Object.hasOwn(owner, name) && !Reflect.deleteProperty(owner, name))
      throw new Error(`${name} stays`)
}

/** Comes before or after the program that waits for it, and only when that has a `connect`. */
const connection = Promise.withResolvers<Connection>()
/** Whoever gets something shared over the port has to be known to the page by its lock before that. */
async function connect(caller: Caller): Promise<void> {
  const given = await connection.promise
  if ("failed" in given) return caller.refuse(given.failed)
  const { lock, pageLock, port } = given
  let [seesPage] = await Promise.all([
    isTaken(navigator.locks, pageLock),
    holdLock(navigator.locks, lock),
  ])
  while (!seesPage) {
    await askPage()
    seesPage = await isTaken(navigator.locks, pageLock)
  }
  postMessage({ lives: true } satisfies RunnerLives)
  caller.port = port
}
let lookAgain = (): void => {}
/** Settled when the page has its lock again. When it never lost it, it ends this Worker. */
function askPage(): Promise<void> {
  postMessage({ otherLocks: true } satisfies RunnerLives)
  return new Promise((resolve) => (lookAgain = resolve))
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
    const [make] = await Promise.all([makerAt(url), connects ? connect(caller) : undefined])
    const adapter = make(guest, caller)
    const wanted = WebAssembly.Module.imports(module) as readonly GuestImport[]
    const own = caller.imports(wanted.concat(ALWAYS), argv, environ)
    const exit = own.wasi_snapshot_preview1!.proc_exit as Ready["exit"]
    const imports = joined(own, adapter.imports)
    closeRealm()
    caller.begins()
    return { adapter, imports, exit }
  } catch (error) {
    if (error !== LEAVE) leave(() => caller.refuse(textOf(error)))
    return undefined
  }
}
async function run(caller: Caller, guest: Guest, start: RunnerStart): Promise<void> {
  const ready = await prepare(caller, guest, start)
  if (!ready) return
  const { adapter, imports, exit } = ready
  const { name, module, outside } = start
  try {
    const env = outside && { ...imports.env, memory: new WebAssembly.Memory(outside) }
    const instance = new WebAssembly.Instance(module, env ? { ...imports, env } : imports)
    const { memory, _start, __waffle_signal_dispatch, __waffle_ask } =
      instance.exports as unknown as Exports
    guest.bind(memory)
    // Nobody else waits for this Worker.
    __waffle_ask.set(
      Ask.PAUSE,
      wrapped("i", () => 0),
    )
    __waffle_ask.set(
      Ask.GROW,
      wrapped("i", ((missing: number) => larger(memory, missing)) as WebAssembly.ImportValue),
    )
    caller.dispatch = adapter.dispatch ?? __waffle_signal_dispatch ?? ((): number => Handled.NOBODY)
    adapter.start?.(instance.exports)
    _start()
    exit((await adapter.after?.(instance)) ?? 0)
  } catch (error) {
    if (error === LEAVE) return
    report(`${name}: ${textOf(error)}`)
    const overflow = error instanceof RangeError || (error as Error)?.name === "InternalError"
    leave(() => caller.end(overflow ? SIGSEGV : 0, FAULT))
  }
}
/** 0 when there is no room. */
function larger(memory: WebAssembly.Memory, missing: number): number {
  try {
    memory.grow(missing)
    return 1
  } catch {
    return 0
  }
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
function begin({ lane, port, spins }: RunnerInit): void {
  takePageClock((question) => postMessage(question))
  const guest = new Guest()
  const caller = new Caller(lane, guest, { spins })
  port.onmessage = ({ data }: MessageEvent<RunnerStart>) => void run(caller, guest, data)
}
onmessage = ({ data }: MessageEvent<ToRunner>) => {
  if ("lane" in data) begin(data)
  else if ("again" in data) lookAgain()
  else connection.resolve(data)
}
