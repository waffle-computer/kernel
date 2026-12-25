/// <reference lib="webworker" />
/** A Worker for one program that runs JavaScript in its realm. It has a lane and nothing else of the kernel. */
import { holdLock, isTaken } from "../../store/disk/web-locks.ts"
import { newBroken, wrapped } from "../abi/gate.ts"
import type { GuestImport } from "../abi/imports.ts"
import { LEAVE } from "../abi/trap.ts"
import { Guest } from "../abi/wire.ts"
import { Ask } from "../worker/first-memory.ts"
import { takePageClock } from "../worker/page-clock.ts"
import { type Adapter, adapterOf, textOf } from "./adapters.ts"
import { Caller } from "./caller.ts"
import type { RunnerStart } from "./lane-host.ts"
import { Handled } from "./layout.ts"
import type { RunnerLives, RunnerSetup } from "./messages.ts"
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

async function run(
  caller: Caller,
  guest: Guest,
  { name, module, outside, adapter: url, argv, environ }: RunnerStart,
): Promise<void> {
  const broken = newBroken()
  try {
    const adapter = (await adapterOf(name, url))?.(guest, caller)
    const imports = joined(
      caller.imports(
        (WebAssembly.Module.imports(module) as readonly GuestImport[]).concat(ALWAYS),
        argv,
        environ,
      ),
      adapter?.imports,
    )
    closeRealm()
    const env = outside && { ...imports.env, memory: new WebAssembly.Memory(outside) }
    const instance = new WebAssembly.Instance(module, env ? { ...imports, env } : imports)
    const { memory, _start, __waffle_signal_dispatch, __waffle_ask } =
      instance.exports as unknown as Exports
    guest.bind(memory)
    // Nobody else waits for this Worker.
    __waffle_ask.set(
      Ask.PAUSE,
      wrapped("i", () => 0, broken),
    )
    __waffle_ask.set(
      Ask.GROW,
      wrapped(
        "i",
        ((missing: number) => larger(memory, missing)) as WebAssembly.ImportValue,
        broken,
      ),
    )
    caller.dispatch =
      adapter?.dispatch ?? __waffle_signal_dispatch ?? ((): number => Handled.NOBODY)
    adapter?.start?.(instance.exports)
    _start()
    const exit = imports.wasi_snapshot_preview1!.proc_exit as (status: number) => never
    exit((await adapter?.after?.(instance)) ?? 0)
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
/** No program begins before the page can see that this Worker lives, for the program could end it. */
async function begin({ lockName, pageLock }: RunnerSetup): Promise<boolean> {
  const [seesPage] = await Promise.all([
    isTaken(navigator.locks, pageLock),
    holdLock(navigator.locks, lockName),
  ])
  postMessage((seesPage ? { lives: true } : { otherLocks: true }) satisfies RunnerLives)
  return seesPage
}
onmessage = ({ data: setup }: MessageEvent<RunnerSetup>) => {
  const { lane, port, spins } = setup
  const lives = begin(setup)
  takePageClock((question) => postMessage(question))
  const guest = new Guest()
  const caller = new Caller(lane, guest, { spins })
  port.onmessage = async ({ data }: MessageEvent<RunnerStart>) => {
    if (await lives) await run(caller, guest, data)
  }
}
