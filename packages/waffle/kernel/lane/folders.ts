/** Listings of a folder that are larger than the window. */
import type { GuestMemory } from "../abi/wire.ts"
import { PIECE_BYTES } from "./layout.ts"

type Listing = (fd: number, to: number, room: number, cookie: bigint, used: number) => number
/** `tell` runs as soon as the call is over and its results are in the program's memory, before any handler can change them. */
type Call = (args: Parameters<Listing>, tell?: (errno: number) => void) => number
/** An entry begins with this many bytes, and its name follows. */
const HEAD_BYTES = 24
const NAME_LENGTH_AT = 16
const COUNT_BYTES = 4

/** Listings as `call` gives them, and in as many pieces as a larger buffer needs: one that isn't full means the end of the folder. */
export function folderInPieces(guest: GuestMemory, call: Call): Listing {
  return (fd, to, room, cookie, used) => {
    to >>>= 0
    room >>>= 0
    // The kernel says what is wrong with a buffer that is not in memory.
    if (room <= PIECE_BYTES || !guest.holds(to, room)) return call([fd, to, room, cookie, used])
    let done = 0
    let bytes = 0
    let isOver = false
    const tell = (errno: number): void => {
      if (errno !== 0) return
      const got = guest.take(used >>> 0, COUNT_BYTES)!.getUint32(0, true)
      isOver = got < bytes || done + bytes === room
      const { length, next } = wholeOnes(guest.take(to + done, got)!, cookie)
      done += isOver ? got : length
      cookie = next
      guest.view.setUint32(used >>> 0, done, true)
    }
    for (;;) {
      bytes = Math.min(room - done, PIECE_BYTES)
      const errno = call([fd, to + done, bytes, cookie, used], tell)
      if (errno !== 0 || isOver) return errno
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
