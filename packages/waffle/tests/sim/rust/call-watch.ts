import { BLOCK } from "../../../kernel/abi/calls.ts"
import { DiskState, Head, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import { isDirty } from "../../../kernel/tables/disk.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { pagesPerWrite } from "../disk/sizes.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { Ended, type Tables } from "../disk/calls.ts"

/** What the core has to do beside the disk Worker, besides what the volume shows. */
export const RustCheck = {
  /** It makes every call by itself. */
  MAKES: "disk.makes-its-calls",
  /** It wakes the disk Worker when there is something to do. Here that one is called, but in a page it would sleep on. */
  WAKES: "disk.is-woken",
  /** What it says of a file is the same to a program and to the page, and is what the tables have. */
  TELLS: "disk.tells-one-thing",
} as const
export type Check = (property: string, holds: boolean, cause: string, detail: string) => void

/** Only the disk Worker's side here puts a call off. The core says what the call waits for. */
const PUT_OFF: ReadonlySet<unknown> = new Set([-Errno.AGAIN, BigInt(-Errno.AGAIN)])

/** A step of a write has so many pages more, for the map of its file. */
const MAPS_OF_STEP = 3
/** A write that comes into another part of the map asks for so many of them at once, and stops when one is missing. */
const MAPS_AT_ONCE = 2
/**
 * With fewer free pages than these, the core may leave a long write: it keeps some for what comes from the disk, for programs that
 * need few, and for a step of a write into memory, and has to have a step of its own beside them. `pages_of_step` in the core has
 * the same sum, but for the last part.
 */
const pagesForLongWrite = (at: KernelLayout): number =>
  Math.max(4, at.pages >> 6) +
  (at.pages >> 4) +
  2 * (pagesPerWrite(at) + MAPS_OF_STEP) +
  MAPS_AT_ONCE

/** What the tables say that a call can change. */
interface Seen {
  readonly wakes: number
  readonly saves: number
  readonly isAsked: boolean
  readonly isDirty: boolean
  readonly isIdle: boolean
}

/** Looks at each call that the core in Rust makes. */
export class CallWatch {
  private readonly words: Int32Array
  private readonly pagesForLongWrite: number
  /** The last save that a call has asked for. */
  private ticket: number | undefined
  constructor(
    { memory, at }: Tables,
    /** The row in which the calls ask for a page or a name. */
    readonly question: number,
    private readonly check: Check,
  ) {
    this.words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    this.pagesForLongWrite = pagesForLongWrite(at)
  }

  /** Whether a call has asked for a page or a name, and has no answer yet. */
  get isAsked(): boolean {
    return Atomics.load(this.words, this.question + LoadField.STATE) === LoadState.ASKED
  }
  /** Whether the save that a call has asked for last is over, however it ended. */
  get isSaveOver(): boolean {
    const { words, ticket } = this
    return ticket === undefined || Atomics.load(words, Head.SYNC_DONE) - ticket >= 0
  }
  /** Makes a call. An error is noted here, because the disk Worker can take it for one of its file, which a fault of the disk excuses. */
  made<T>(name: string, call: () => T): T {
    const before = this.look()
    const answer = this.whole(name, call)
    this.isWoken(name, before)
    if (answer === BLOCK && !this.isAsked) this.waitsForSave(name)
    return answer
  }
  /** It waits until the disk Worker has saved everything. */
  waitsForSave(name: string): void {
    this.check(RustCheck.WAKES, !this.isSaveOver, "a call waits for a save that nobody makes", name)
  }
  /** Nothing has changed since the call told a program of a file, and `differences` is what else the page or the tables say of it. */
  tellsOneThing(path: string, differences: readonly string[]): void {
    const cause = "a program hears something else of a file than the page, or than the tables have"
    this.check(
      RustCheck.TELLS,
      differences.length === 0,
      cause,
      `${path}: ${differences.join(", ")}`,
    )
  }
  /** The core has not made a long write. It says the same without a reason as when there is no room for one. */
  leftLongWrite(): void {
    const { words } = this
    const free = Atomics.load(words, Head.PAGES_LEFT)
    const hasRoom = free >= this.pagesForLongWrite && Atomics.load(words, Head.FULL) === 0
    const cause = "the core in Rust leaves a long write for which there is room"
    this.check(RustCheck.MAKES, !hasRoom, cause, `${free} pages are free`)
  }
  /** Nobody waits for the answer, and it can push out what the next call needs. */
  leftQuestion(name: string): void {
    this.check(RustCheck.MAKES, false, "a call is over and has a question open", name)
  }

  private whole<T>(name: string, call: () => T): T {
    try {
      const answer = call()
      const cause = "the core in Rust puts a call off and asks for nothing"
      this.check(RustCheck.MAKES, !PUT_OFF.has(answer), cause, name)
      return answer
    } catch (error) {
      if (error instanceof Ended) throw error
      const cause = "the core in Rust doesn't make a call of a program"
      this.check(RustCheck.MAKES, false, cause, `${name}: ${String(error)}`)
      throw error
    }
  }
  private look(): Seen {
    const { words } = this
    return {
      wakes: Atomics.load(words, Head.DISK_WAKE),
      saves: Atomics.load(words, Head.SYNC_WANT),
      isAsked: this.isAsked,
      isDirty: isDirty(words),
      isIdle: Atomics.load(words, Head.DISK_IDLE) === DiskState.IDLE,
    }
  }
  /** With one thread there is no other time at which it could be woken. */
  private isWoken(name: string, before: Seen): void {
    const now = this.look()
    const wantsSave = now.saves !== before.saves
    if (wantsSave) this.ticket = now.saves
    const hasAsked = now.isAsked && !before.isAsked
    const hasChanged = before.isIdle && now.isDirty && !before.isDirty
    if (!wantsSave && !hasAsked && !hasChanged) return
    const isWoken = now.wakes !== before.wakes
    this.check(RustCheck.WAKES, isWoken, "the disk Worker isn't woken for what a call needs", name)
  }
}
