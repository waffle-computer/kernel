/** The program of `lane-whole-writes.ts`, in a Worker of its own behind a lane: it makes one `write`, and tells what that has answered. */
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { Guest } from "../../../kernel/abi/wire.ts"
import { Caller } from "../../../kernel/lane/caller.ts"
import type { LaneBuffers } from "../../../kernel/lane/layout.ts"

const WASM_PAGE = 65536
const [IOVEC, OUT, BYTES] = [64, 96, WASM_PAGE]
const WASI = "wasi_snapshot_preview1"
/** The imports of the program, in the order that its lane knows them by. */
export const WANTED = ["fd_write", "fd_fdstat_get"].map((name) => ({ module: WASI, name }))
export interface Writing {
  readonly lane: LaneBuffers
  readonly fd: number
  readonly byte: number
  readonly bytes: number
}
/** The errno, and how many bytes were written. */
export type Written = readonly [errno: number, bytes: number]

if (!Bun.isMainThread)
  self.onmessage = ({ data: { lane, fd, byte, bytes } }: MessageEvent<Writing>) => {
    const guest = new Guest()
    guest.bind(new WebAssembly.Memory({ initial: Math.ceil((BYTES + bytes) / WASM_PAGE) }))
    const imports = new Caller(lane, guest).imports(WANTED, NO_STRINGS, NO_STRINGS)
    guest.bytes.fill(byte, BYTES, BYTES + bytes)
    guest.view.setUint32(IOVEC, BYTES, true)
    guest.view.setUint32(IOVEC + 4, bytes, true)
    const write = imports[WASI]!["fd_write"] as unknown as (...args: number[]) => number
    const errno = write(fd, IOVEC, 1, OUT)
    postMessage([errno, guest.view.getUint32(OUT, true)] satisfies Written)
  }
