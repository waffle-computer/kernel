/** `fd_pread` and `fd_pwrite`: the pieces of a list, from a place in the file on. Long ones let others have their turn. */
import { BLOCK, GONE } from "../abi/calls.ts"
import { MOST_AT_ONCE } from "../abi/imports.ts"
import { type BlockingImport, Restart, type Seat } from "../abi/placement.ts"
import { EFAULT, EINVAL, type Guest, MOST_PIECES } from "../abi/wire.ts"
import type { CombinedCalls } from "./calls.ts"
import { pread, pwrite } from "./more-calls.ts"
import type { Task } from "./task.ts"

const IOVEC_BYTES = 8
type Move = typeof pread
/** The file ends here. */
const ENDED = 1

export function movesAtPlace(seat: Seat<Task>, guest: Guest, calls: CombinedCalls): { readonly read: BlockingImport; readonly write: BlockingImport } {
  /** What was moved so far is on the seat. */
  function pieces(move: Move, fd: number, iovs: number, count: number, position: number, out: number): number {
    // All of it is written, and only the disk has not said so.
    if (seat.proc.ticket !== 0) return end(move, fd, out, 0)
    if (position < 0 || count >>> 0 > MOST_PIECES) return EINVAL
    if (!guest.holds(out >>> 0, 4)) return EFAULT
    let skip = seat.progress
    for (let i = 0; i < count; i++) {
      const at = (iovs >>> 0) + i * IOVEC_BYTES
      if (!guest.holds(at, IOVEC_BYTES)) return end(move, fd, out, EFAULT)
      const ptr = guest.view.getUint32(at, true)
      const length = guest.view.getUint32(at + 4, true)
      if (skip > 0 && skip >= length) {
        skip -= length
        continue
      }
      if (!guest.holds(ptr, length)) return end(move, fd, out, EFAULT)
      const result = piece(move, fd, ptr + skip, length - skip, position)
      skip = 0
      if (result === BLOCK || result === GONE) return result
      if (result < 0) return end(move, fd, out, -result)
      if (result === ENDED) break
    }
    return end(move, fd, out, 0)
  }
  function piece(move: Move, fd: number, ptr: number, length: number, position: number): number {
    for (;;) {
      const step = Math.min(length, MOST_AT_ONCE)
      const n = move(calls, seat.proc, fd, guest.bytes.subarray(ptr, ptr + step), position + seat.progress)
      if (n < 0) return n
      seat.progress += n
      // A read is short only at the end. A write may stop after each of its steps.
      if (n === 0 || (n < step && move === pread)) return ENDED
      if (n === length) return 0
      ptr += n
      length -= n
      const turn = calls.tick(seat.proc)
      if (turn !== 0) return turn
    }
  }
  function end(move: Move, fd: number, out: number, errno: number): number {
    const moved = seat.progress
    const saved = moved === 0 || move === pread ? 0 : calls.saveWritten(seat.proc, fd)
    if (saved === BLOCK) return BLOCK
    seat.progress = 0
    if (saved < 0) return -saved
    if (errno !== 0 && moved === 0) return errno
    guest.view.setUint32(out >>> 0, moved, true)
    return 0
  }
  const spec = (move: Move): BlockingImport => {
    const call = (fd: number, iovs: number, count: number, position: number, out: number): number => pieces(move, fd, iovs, count, position, out)
    // A file never waits for long, so a signal does not cut the call short.
    return { arity: 5, signature: "iiifi", call, interrupted: call, restart: Restart.NOINTR }
  }
  return { read: spec(pread), write: spec(pwrite) }
}
