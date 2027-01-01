import type { Guest } from "../../abi/guest.ts"
import { PAGE_BYTES } from "../../../memory/wasm-pages.ts"
import { StoreNotes } from "../exchange/contract.ts"

const TAG_LONGS = 2

/** A page more for the program, which never hears of it. Answers its address. Throws a `RangeError` when the program can't grow. */
export function newPage(guest: Guest, grow: (pages: number) => number): number {
  const pages = grow(1)
  if (pages < 0) throw new RangeError("no room for the exchange in the program's memory")
  guest.follow()
  return pages * PAGE_BYTES
}

/**
 * The room for an exchange in a program without notes, which keeps none itself. Its memory grows by a page that it never hears
 * of, and the page has a tag behind the room. An instance can go from one process to another. So before the same thread or the
 * next one uses the room again, the tag says whether it is still the page that this instance has taken.
 */
export class OwnRoom {
  private readonly tag = crypto.getRandomValues(new BigUint64Array(TAG_LONGS))
  private at: number | undefined

  constructor(
    private readonly guest: Guest,
    private readonly grow: (pages: number) => number,
  ) {}

  /** Where it is. It throws a `RangeError` when the program can't grow. */
  take(): number {
    if (this.at !== undefined && this.isMine(this.at)) return this.at
    this.at = newPage(this.guest, this.grow)
    this.tagOf(this.at).set(this.tag)
    return this.at
  }
  private isMine(at: number): boolean {
    if (!this.guest.holds(at, PAGE_BYTES)) return false
    const found = this.tagOf(at)
    return this.tag.every((long, i) => long === found[i])
  }
  private tagOf(at: number): BigUint64Array {
    return new BigUint64Array(this.guest.memory.buffer, at + StoreNotes.room, TAG_LONGS)
  }
}
