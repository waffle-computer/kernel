/// <reference lib="webworker" />
/** A Worker for one program that runs JavaScript in its realm. It has a lane and nothing else of the kernel. */
import { holdLock } from "../../store/disk/web-locks.ts"
import { wrapped } from "../abi/gate.ts"
import type { GuestImport } from "../abi/imports.ts"
import { LEAVE } from "../abi/trap.ts"
import { Guest } from "../abi/wire.ts"
import { Ask } from "../worker/first-memory.ts"
import { takePageClock } from "../worker/page-clock.ts"
import { type Adapter, adapterOf } from "./adapters.ts"
import { Caller } from "./caller.ts"
import type { RunnerStart } from "./lane-host.ts"
import { FAULT, Handled } from "./layout.ts"
import type { RunnerLives, RunnerSetup } from "./messages.ts"
import { closeRealm, report } from "./realm.ts"
import { ALWAYS } from "./shapes.ts"

const SIGSEGV = 11

interface Exports {
  readonly memory: WebAssembly.Memory
  readonly _start: () => void
  readonly __waffle_signal_dispatch?: () => number
  readonly __waffle_ask: WebAssembly.Table
}

async function run(
  caller: Caller,
  guest: Guest,
  { name, module, outside, adapter: url, argv, environ }: RunnerStart,
): Promise<void> {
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
      wrapped("i", () => 0),
    )
    __waffle_ask.set(
      Ask.GROW,
      wrapped("i", ((missing: number) => larger(memory, missing)) as WebAssembly.ImportValue),
    )
    caller.dispatch =
      adapter?.dispatch ?? __waffle_signal_dispatch ?? ((): number => Handled.NOBODY)
    adapter?.start?.(instance.exports)
    _start()
    const exit = imports.wasi_snapshot_preview1!.proc_exit as (status: number) => never
    exit((await adapter?.after?.(instance)) ?? 0)
  } catch (error) {
    if (error === LEAVE) return
    report(`${name}: ${String(error)}`)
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
onmessage = ({ data: { lane, port, spins, lockName } }: MessageEvent<RunnerSetup>) => {
  // No program begins before the page can see that this Worker lives, for the program could end it.
  const lives = holdLock(navigator.locks, lockName).then(() =>
    postMessage({ lives: true } satisfies RunnerLives),
  )
  takePageClock((question) => postMessage(question))
  const guest = new Guest()
  const caller = new Caller(lane, guest, { spins })
  port.onmessage = async ({ data }: MessageEvent<RunnerStart>) => {
    await lives
    await run(caller, guest, data)
  }
}
