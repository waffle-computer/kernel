/// <reference lib="webworker" />
/** A Worker for one program that runs JavaScript in its realm. It has a lane and nothing else of the kernel. */
import { LEAVE } from "../../abi/trap.ts"
import { Guest } from "../../abi/wire.ts"
import { ADAPTERS } from "./adapters.ts"
import { Caller, type CallerOptions } from "./caller.ts"
import type { RunnerStart } from "./lane-host.ts"
import type { LaneBuffers } from "./layout.ts"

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

function run(caller: Caller, guest: Guest, { name, module, argv, environ }: RunnerStart): void {
  try {
    const wanted = WebAssembly.Module.imports(module)
    caller.fdstat = wanted.findIndex(({ name }) => name === "fd_fdstat_get")
    const adapter = ADAPTERS[name]?.(guest)
    const { exports } = new WebAssembly.Instance(module, { ...caller.imports(wanted, argv, environ), ...adapter?.imports })
    const { memory, _start, __waffle_signal_dispatch } = exports as unknown as Exports
    guest.bind(memory)
    caller.dispatch = __waffle_signal_dispatch
    adapter?.start(exports)
    _start()
    caller.end(0, 0)
  } catch (error) {
    if (error === LEAVE) return
    console.error(`${name}: ${String(error)}`)
    const overflow = error instanceof RangeError || (error as Error)?.name === "InternalError"
    leave(() => caller.end(overflow ? SIGSEGV : 0, FAULT))
  }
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
  port.onmessage = ({ data }: MessageEvent<RunnerStart>) => run(caller, guest, data)
}
