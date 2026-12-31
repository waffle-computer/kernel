/** A fixture owns its seat already. Bind the same Worker, guest imports and waits as a running program. */
import { GONE } from "../../kernel/abi/calls.ts"
import { LEAVE } from "../../kernel/abi/trap.ts"
import { causeOf, clearSeat, parkPlacement, type Seat } from "../../kernel/abi/placement.ts"
import type { Guest } from "../../kernel/abi/wire.ts"
import { makeGuestImports } from "../../kernel/calls/imports.ts"
import type { Beside } from "../../kernel/core/core.ts"
import type { RustCalls } from "../../kernel/core/host/rust-calls.ts"
import type { KernelLayout } from "../../kernel/tables/memory.ts"
import type { BellOf } from "../../kernel/tables/process.ts"
import type { Task } from "../../kernel/worker/task/task.ts"

export interface FiveCalls {
  /** `runtime_fs.path_open_mode`. The descriptor goes to `out`. `open` and `stat` answer `BLOCK` when they have to be made again after a wait. */
  open(
    dirfd: number,
    dirflags: number,
    path: number,
    length: number,
    oflags: number,
    rights: number,
    fdflags: number,
    mode: number,
    out: number,
  ): number
  /** `runtime_proc.fd_dup`. */
  dup(fd: number, target: number, flags: number): number
  /** `fd_close`. */
  close(fd: number): number
  /** `runtime_fs.path_filestat_ext`. */
  stat(
    dirfd: number,
    flags: number,
    path: number,
    length: number,
    out: number,
    size: number,
  ): number
  /** `runtime_proc.signal_mask`. `set` and `old` are addresses of 64-bit masks, or 0. It may answer `GONE`. */
  mask(how: number, set: number, old: number): number
}

/** Argument types: `i` for i32. `n` and `x` are 64 bits wide: of the rights only the low half says something, and what a directory hands on nothing. */
const SIGNATURES = {
  open: "iiiiinxiii",
  dup: "iii",
  close: "i",
  stat: "iiiiii",
  mask: "iii",
} as const satisfies Record<keyof FiveCalls, string>

export interface WorkerSeat {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  readonly worker: number
  readonly bell: BellOf | undefined
  readonly step: (() => void) | undefined
  readonly stops: Stops
}

export class Stops {
  meanwhile: (() => void) | undefined
  beforeLock(): void {
    const { meanwhile } = this
    this.meanwhile = undefined
    meanwhile?.()
  }
}

const IMPORTS = {
  open: { module: "runtime_fs", name: "path_open_mode" },
  dup: { module: "runtime_proc", name: "fd_dup" },
  close: { module: "wasi_snapshot_preview1", name: "fd_close" },
  stat: { module: "runtime_fs", name: "path_filestat_ext" },
  mask: { module: "runtime_proc", name: "signal_mask" },
} as const
type Name = keyof typeof IMPORTS
const wanted = Object.values(IMPORTS)

/** As a program passes them, with full rights and the unused inheriting rights. */
function asProgram(signature: string, args: readonly number[]): readonly (number | bigint)[] {
  let next = 0
  return Array.from(signature, (type) => {
    if (type === "x") return 0n
    const value = args[next++]!
    return type === "n" ? BigInt(value >>> 0) : value
  })
}
const never = (): never => {
  throw new Error("nothing here waits")
}

/** Only the bridge may answer these five imports. Preserve the original thrown cause. */
function throughBridge(
  calls: RustCalls,
  seat: Seat<Task>,
  beside: Beside,
  key: Name,
  call: WebAssembly.ImportValue | undefined,
) {
  const { module, name } = IMPORTS[key]
  if (typeof call !== "function") throw new Error(`no Rust import for ${module}.${name}`)
  return (...args: number[]): number => {
    beside.enter(seat.proc.slot)
    try {
      const answer: unknown = call(...asProgram(SIGNATURES[key], args))
      if (typeof answer !== "number") throw new Error(`no answer for ${name}`)
      return answer
    } catch (error) {
      const cause = causeOf(seat, error)
      // Unblocking a fatal signal ends a guest. The five-call fixture reports that exit as GONE.
      if (name !== IMPORTS.mask.name || cause !== LEAVE || !calls.gone(seat.proc)) throw cause
      clearSeat(seat)
      for (const note of seat.notes) note.forget()
      return GONE
    }
  }
}

export function fiveInRust(calls: RustCalls, seat: Seat<Task>, guest: Guest): FiveCalls {
  const { core } = calls
  const placement = parkPlacement(calls, never)
  const imports = makeGuestImports(wanted, seat, guest, calls, placement)
  const initial = new Set(wanted.map(({ module, name }) => imports[module]?.[name]))
  const beside = core.beside(
    guest.memory,
    () => guest.pages(),
    imports,
    placement.budget,
    core.waitsOf(seat, calls, placement, never),
    seat.broken,
  )
  const through = (key: Name) => {
    const { module, name } = IMPORTS[key]
    const call = imports[module]?.[name]
    return throughBridge(calls, seat, beside, key, initial.has(call) ? undefined : call)
  }
  return {
    open: through("open"),
    dup: through("dup"),
    close: through("close"),
    stat: through("stat"),
    mask: through("mask"),
  }
}
