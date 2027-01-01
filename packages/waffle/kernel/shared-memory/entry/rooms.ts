/**
 * The rooms in which the threads of a program with notes make their exchanges.
 *
 * Whoever finds all the reserved ones taken gets one in a page that the program grows by. A page has two. The program keeps it, and
 * the next thread without a reserved room looks there first, so the program stops growing once it has enough of them.
 * They are in a list that only gets longer, so a thread can go through it while others take rooms, give them back and add some:
 * the header has the number of the first one, and each says which is next and whether somebody has it.
 *
 * All of this lies in the memory of the program, which can write anything there. So every number is checked before it is used, and
 * the way through the list has an end. Then two threads may get the same room, but nobody leaves the program's memory.
 */
import type { Guest } from "../../abi/guest.ts"
import { StoreNotes } from "../exchange/contract.ts"
import { NO_ROOM, type NoteHeader } from "./notes.ts"
import { newPage } from "./own-room.ts"

/** The number of a room is its address divided by its size. */
const NONE = NO_ROOM
/** In the spare part of each room that isn't reserved. */
enum Word {
  Next,
  State,
}
enum State {
  Free,
  Taken,
}

export class Rooms {
  constructor(
    private readonly guest: Guest,
    private readonly header: NoteHeader,
    private readonly grow: (pages: number) => number,
  ) {}

  /** The address of one that nobody else has. Throws a `RangeError` when that needs a page and the program can't grow. */
  take(): number {
    const reserved = this.header.takeRoom()
    if (reserved !== NO_ROOM) return reserved
    for (const room of this.others())
      if (this.changes(room, State.Free, State.Taken)) return room * StoreNotes.room
    return this.added()
  }
  give(at: number): void {
    if (!this.header.giveRoom(at)) this.set(at / StoreNotes.room, Word.State, State.Free)
  }
  /**
   * Nobody has a room. Only before the first exchange of a program without other threads. It can be a copy of one that had some, and
   * the copy may end before the last of the pages.
   */
  empty(): void {
    const { header } = this
    if (!header.hasRooms) return
    header.beginWith(this.orNone(header.others))
    for (const room of this.others()) {
      this.set(room, Word.State, State.Free)
      this.set(room, Word.Next, this.orNone(this.get(room, Word.Next)))
    }
  }

  private added(): number {
    const at = newPage(this.guest, this.grow)
    const first = at / StoreNotes.room
    const second = first + 1
    this.set(first, Word.State, State.Taken)
    this.set(first, Word.Next, second)
    this.set(second, Word.State, State.Free)
    this.header.addOther(first, (next) => this.set(second, Word.Next, next))
    return at
  }
  private *others(): Generator<number, void, void> {
    let room = this.header.others
    let left = this.guest.bytes.length / StoreNotes.room
    for (; left > 0 && this.canBe(room); left--) {
      yield room
      room = this.get(room, Word.Next)
    }
  }
  /** In the memory, and not over the notes or a reserved room. */
  private canBe(room: number): boolean {
    const at = room * StoreNotes.room
    if (room <= NONE || !this.guest.holds(at, StoreNotes.room)) return false
    return !this.header.reserves(at, StoreNotes.room)
  }
  private orNone(room: number): number {
    return this.canBe(room) ? room : NONE
  }

  private at(room: number, word: Word): number {
    return (room * StoreNotes.room + StoreNotes.spare) / Int32Array.BYTES_PER_ELEMENT + word
  }
  private get(room: number, word: Word): number {
    return Atomics.load(this.guest.words, this.at(room, word))
  }
  private set(room: number, word: Word, value: number): void {
    Atomics.store(this.guest.words, this.at(room, word), value)
  }
  private changes(room: number, from: State, to: State): boolean {
    return Atomics.compareExchange(this.guest.words, this.at(room, Word.State), from, to) === from
  }
}
