/**
 * The 16 bytes in front of a program's store notes: which addresses its atomic instructions ask the host about, which of the
 * reserved rooms its threads have for an exchange, and where its other rooms begin, see `Rooms`. The program reads only the
 * addresses. One that breaks the rest spoils only its own mappings.
 */
import { StoreNotes } from "../exchange/contract.ts"

const HALF = 32n
const LOW_HALF = 0xffff_ffffn
const NOTHING_MAPPED = 0n
/** All reserved rooms are free, and there are no others. */
const NO_ROOMS = 0n
/**
 * The first long has the lowest mapped address and the highest one. The second has a bit for each reserved room that somebody
 * has, and above those the number of the first other room.
 */
enum Long {
  Bounds,
  Rooms,
  COUNT,
}
const OTHERS_AT = BigInt(StoreNotes.rooms)
const RESERVED = (1n << OTHERS_AT) - 1n
/** No room lies at the beginning of a memory. */
export const NO_ROOM = 0

export class NoteHeader {
  /** Shared memory never moves, so the view stays right when the program grows. */
  private readonly longs: BigUint64Array

  constructor(
    { buffer }: WebAssembly.Memory,
    readonly notes: number,
  ) {
    this.longs = new BigUint64Array(buffer, notes - StoreNotes.header, Long.COUNT)
  }

  /** Both ends, and nothing between two mappings is left out. Undefined when nothing was mapped yet. */
  get mapped(): { readonly from: number; readonly bytes: number } | undefined {
    const bounds = Atomics.load(this.longs, Long.Bounds)
    if (bounds === NOTHING_MAPPED) return undefined
    const from = Number(bounds & LOW_HALF)
    return { from, bytes: Number(bounds >> HALF) - from + 1 }
  }

  /** Before the program can use a mapping there. A mapping that goes leaves them: then an instruction only asks in vain. */
  widen(from: number, bytes: number): void {
    this.change(Long.Bounds, (bounds) => {
      const low = BigInt(from)
      const high = BigInt(from + bytes - 1)
      if (bounds === NOTHING_MAPPED) return low | (high << HALF)
      const [first, last] = [bounds & LOW_HALF, bounds >> HALF]
      return (low < first ? low : first) | ((high > last ? high : last) << HALF)
    })
  }

  /** Only while the program has no other thread, which could be mapping something. */
  clear(): void {
    Atomics.store(this.longs, Long.Bounds, NOTHING_MAPPED)
  }

  /** The address of a reserved room, or `NO_ROOM` when all are taken. */
  takeRoom(): number {
    let room: number = StoreNotes.rooms
    this.change(Long.Rooms, (taken) => {
      room = firstFree(taken)
      return room === StoreNotes.rooms ? taken : taken | (1n << BigInt(room))
    })
    return room === StoreNotes.rooms ? NO_ROOM : this.rooms + room * StoreNotes.room
  }
  /** False when the room at this address is none of those. */
  giveRoom(at: number): boolean {
    const room = (at - this.rooms) / StoreNotes.room
    if (room < 0 || room >= StoreNotes.rooms) return false
    this.change(Long.Rooms, (taken) => taken & ~(1n << BigInt(room)))
    return true
  }
  private get rooms(): number {
    return this.notes + StoreNotes.bytes
  }
  /** Whether any of these bytes is reserved for the notes and their rooms. */
  reserves(from: number, bytes: number): boolean {
    const end = this.rooms + StoreNotes.rooms * StoreNotes.room
    return from < end && from + bytes > this.notes - StoreNotes.header
  }
  /** Whether somebody has a room, or had one that isn't reserved. */
  get hasRooms(): boolean {
    return Atomics.load(this.longs, Long.Rooms) !== NO_ROOMS
  }
  /** The number of the first room that isn't reserved. */
  get others(): number {
    return Number(Atomics.load(this.longs, Long.Rooms) >> OTHERS_AT)
  }
  /** Puts `room` before the others, once `link` has written down which one was the first. */
  addOther(room: number, link: (first: number) => void): void {
    this.change(Long.Rooms, (now) => {
      link(Number(now >> OTHERS_AT))
      return (now & RESERVED) | (BigInt(room) << OTHERS_AT)
    })
  }
  /** Nobody has a reserved room any more, and the others begin with this one. Only while the program has no other thread. */
  beginWith(others: number): void {
    Atomics.store(this.longs, Long.Rooms, BigInt(others) << OTHERS_AT)
  }

  private change(at: Long, next: (now: bigint) => bigint): void {
    for (let now = Atomics.load(this.longs, at); ;) {
      const seen = Atomics.compareExchange(this.longs, at, now, next(now))
      if (seen === now) return
      now = seen
    }
  }
}

function firstFree(taken: bigint): number {
  for (let room = 0; room < StoreNotes.rooms; room++)
    if (!(taken & (1n << BigInt(room)))) return room
  return StoreNotes.rooms
}
