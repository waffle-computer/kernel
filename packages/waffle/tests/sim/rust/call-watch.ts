import { BLOCK } from "../../../kernel/abi/calls.ts"
import { DiskState, Head, isDirty, LoadField, LoadState } from "../../kernel/core.ts"
import { Ended, type Tables } from "../disk/calls.ts"

/** What a core that answers beside the disk Worker has to do besides what the volume shows. */
export const RustCheck = {
  /** It makes every call by itself. In a system TypeScript would make one that it leaves. */
  MAKES: "disk.makes-its-calls",
  /** It wakes the disk Worker when there is something to do. Here that one is called, but in a page it would sleep on. */
  WAKES: "disk.is-woken",
} as const
export type Check = (property: string, holds: boolean, cause: string, detail: string) => void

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
  /** The last save that a call has asked for. */
  private ticket: number | undefined
  constructor(
    { memory, at }: Tables,
    /** The row in which the calls ask for a page or a name. */
    private readonly question: number,
    private readonly check: Check,
  ) {
    this.words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  }

  /** Whether a call has asked for a page or a name, and has no answer yet. */
  get isAsked(): boolean {
    return Atomics.load(this.words, this.question + LoadField.STATE) === LoadState.ASKED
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
    const { words, ticket } = this
    const isComing = ticket !== undefined && Atomics.load(words, Head.SYNC_DONE) - ticket < 0
    this.check(RustCheck.WAKES, isComing, "a call waits for a save that nobody makes", name)
  }

  private whole<T>(name: string, call: () => T): T {
    try {
      const answer = call()
      this.check(RustCheck.MAKES, true, "", name)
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
