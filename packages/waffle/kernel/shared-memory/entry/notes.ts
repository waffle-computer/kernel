/**
 * The 16 bytes in front of a program's store notes: which addresses its atomic instructions ask the host about, and which
 * rooms its threads have for an exchange. A program that breaks them spoils only its own mappings.
 */
import { StoreNotes } from "../exchange/contract.ts"

const HALF = 32n
const LOW_HALF = 0xffff_ffffn
const NOTHING_MAPPED = 0n
const NO_ROOM_TAKEN = 0n
/** The first long has the lowest mapped address and the highest one, the second a bit for each room that somebody has. */
enum Long {
  Bounds,
  Rooms,
  COUNT,
}
export const NO_ROOM = -1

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

  /** `isAlone`: the rooms that others seem to have are from the program that this one is a copy of. */
  takeRoom(isAlone: boolean): number {
    if (isAlone) Atomics.store(this.longs, Long.Rooms, NO_ROOM_TAKEN)
    let room = NO_ROOM
    this.change(Long.Rooms, (taken) => {
      room = firstFree(taken)
      return room === NO_ROOM ? taken : taken | (1n << BigInt(room))
    })
    return room
  }
  giveRoom(room: number): void {
    this.change(Long.Rooms, (taken) => taken & ~(1n << BigInt(room)))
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
  for (let room = 0; room < StoreNotes.threads; room++)
    if (!(taken & (1n << BigInt(room)))) return room
  return NO_ROOM
}
