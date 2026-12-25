/** Listings of a folder that are larger than the window. */
import type { GuestMemory } from "../abi/wire.ts"
import { PIECE_BYTES } from "./layout.ts"

type Call = (fd: number, to: number, room: number, cookie: bigint, used: number) => number
/** An entry begins with this many bytes, and its name follows. */
const HEAD_BYTES = 24
const NAME_LENGTH_AT = 16
const COUNT_BYTES = 4

/** Listings as `call` gives them, and in as many pieces as a larger buffer needs: one that isn't full means the end of the folder. */
export function folderInPieces(guest: GuestMemory, call: Call): Call {
  return (fd, to, room, cookie, used) => {
    to >>>= 0
    room >>>= 0
    // The kernel says what is wrong with a buffer that is not in memory.
    if (room <= PIECE_BYTES || !guest.holds(to, room)) return call(fd, to, room, cookie, used)
    let done = 0
    for (;;) {
      const bytes = Math.min(room - done, PIECE_BYTES)
      const errno = call(fd, to + done, bytes, cookie, used)
      if (errno !== 0) return errno
      const got = guest.take(used >>> 0, COUNT_BYTES)!.getUint32(0, true)
      if (got < bytes || done + bytes === room) {
        guest.view.setUint32(used >>> 0, done + got, true)
        return 0
      }
      const { length, next } = wholeOnes(guest.take(to + done, got)!, cookie)
      done += length
      cookie = next
    }
  }
}
/** How many bytes the entries take that are there to the end, and where the folder goes on after them. The last one can be cut off. */
function wholeOnes(entries: DataView, next: bigint): { length: number; next: bigint } {
  let length = 0
  while (length + HEAD_BYTES <= entries.byteLength) {
    const end = length + HEAD_BYTES + entries.getUint32(length + NAME_LENGTH_AT, true)
    if (end > entries.byteLength) break
    next = entries.getBigUint64(length, true)
    length = end
  }
  return { length, next }
}
