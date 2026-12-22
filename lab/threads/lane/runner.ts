/// <reference lib="webworker" />
/** A Worker for one program that runs JavaScript in its realm. It has a lane and nothing else of the kernel. */
import type { GuestImport } from "../../abi/imports.ts"
import { LEAVE } from "../../abi/trap.ts"
import { Guest } from "../../abi/wire.ts"
import { type Adapter, adapterOf } from "./adapters.ts"
import { Caller, type CallerOptions } from "./caller.ts"
import type { RunnerStart } from "./lane-host.ts"
import type { LaneBuffers } from "./layout.ts"
import { ALWAYS } from "./shapes.ts"

const SIGSEGV = 11
const FAULT = 1

export interface RunnerInit extends CallerOptions {
  readonly lane: LaneBuffers
  readonly port: MessagePort
}
interface Exports {
  readonly memory: WebAssembly.Memory
  readonly _start: () => void
  readonly __waffle_signal_dispatch?: () => number
}

async function run(caller: Caller, guest: Guest, { name, module, argv, environ }: RunnerStart): Promise<void> {
  try {
    const adapter = (await adapterOf(name))?.(guest, caller)
    const imports = joined(caller.imports((WebAssembly.Module.imports(module) as readonly GuestImport[]).concat(ALWAYS), argv, environ), adapter?.imports)
    const instance = new WebAssembly.Instance(module, imports)
    const { memory, _start, __waffle_signal_dispatch } = instance.exports as unknown as Exports
    guest.bind(memory)
    caller.dispatch = adapter?.dispatch ?? __waffle_signal_dispatch
    adapter?.start?.(instance.exports)
    _start()
    caller.end(0, (await adapter?.after?.(instance)) ?? 0)
  } catch (error) {
    if (error === LEAVE) return
    console.error(`${name}: ${String(error)}`)
    const overflow = error instanceof RangeError || (error as Error)?.name === "InternalError"
    leave(() => caller.end(overflow ? SIGSEGV : 0, FAULT))
  }
}
function joined(lane: WebAssembly.Imports, own: Adapter["imports"] = {}): WebAssembly.Imports {
  for (const [module, imports] of Object.entries(own)) lane[module] = { ...lane[module], ...imports }
  return lane
}
function leave(end: () => never): void {
  try {
    end()
  } catch (error) {
    if (error !== LEAVE) throw error
  }
}
onmessage = ({ data: { lane, port, spins } }: MessageEvent<RunnerInit>) => {
  const guest = new Guest()
  const caller = new Caller(lane, guest, { spins })
  port.onmessage = ({ data }: MessageEvent<RunnerStart>) => void run(caller, guest, data)
}
