/** The import code of one checkout on a small kernel of its own, for `call-costs-page.ts`. A copy of this file goes to the older one. */
import "../terminals/install.ts"
import { narrow } from "../abi/gate.ts"
import type { Placement } from "../abi/placement.ts"
import { Guest, writeByteString } from "../abi/wire.ts"
import { makeWorld } from "../combined/core/world.ts"
import { makeGuestImports } from "../combined/imports.ts"
import type { Task } from "../combined/task.ts"

const WASI = "wasi_snapshot_preview1"
const FS = "runtime_fs"
export interface Wanted { readonly module: string; readonly name: string }
/** The descriptors of `/dev/null`, of a file and of a pipe, and the one that the next `open` gets. */
export interface Descriptors { readonly nothing: number; readonly file: number; readonly from: number; readonly to: number; readonly next: number }
export interface Side { readonly imports: WebAssembly.Imports; readonly memory: ArrayBufferLike; readonly descriptors: Descriptors }

/** The same on both sides: no waits, no counting of calls. */
const direct: Placement<Task> = {
  plain: (_seat, call, signature) => narrow(signature, call),
  blocking: (_seat, { call, arity, signature = "i".repeat(arity) }) => narrow(signature, call as unknown as WebAssembly.ImportValue),
  charge() {},
  pause: () => 0 as never,
}
/** `isShared`: as for a program with threads. */
export function makeSide(wanted: readonly Wanted[], isShared: boolean): Side {
  const { seat, calls } = makeWorld()
  // The older side does not know it.
  Object.assign(seat.proc, { isWatched: isShared })
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 4, maximum: 4, shared: isShared }))
  const imports = makeGuestImports(wanted.concat([{ module: FS, name: "path_open_mode" }, { module: "runtime_proc", name: "pipe2" }, { module: WASI, name: "fd_close" }]), seat, guest, calls, direct)
  const out = new Int32Array(guest.memory.buffer, 128, 2)
  const done = (errno: number): void => {
    if (errno !== 0) throw new Error(`errno ${errno}`)
  }
  const open = (path: string): number => {
    writeByteString(path, guest.bytes, 0)
    done((imports[FS]!.path_open_mode as unknown as (...args: (number | bigint)[]) => number)(-2, 1, 0, path.length, 0, 0x42n, 0n, 0, 0, out.byteOffset))
    return out[0]!
  }
  const [nothing, file] = [open("/dev/null"), open("/open/a")]
  done((imports.runtime_proc!.pipe2 as unknown as (out: number, flags: number) => number)(out.byteOffset, 0))
  const [from, to] = Array.from(out) as [number, number]
  const next = open("/open/a")
  done((imports[WASI]!.fd_close as unknown as (fd: number) => number)(next))
  return { imports, memory: guest.memory.buffer, descriptors: { nothing, file, from, to, next } }
}
