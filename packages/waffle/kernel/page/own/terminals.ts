/** The terminals that the page has made in its kernel. Only the first need of one loads this file. */
import { USER } from "../../tables/layout.ts"
import type { PageInRust, TerminalsInRust } from "../../core.ts"
import type { UnderLock } from "../../tables/lock.ts"
import { type Screen, Screens } from "../../terminals/screen.ts"
import type { Input } from "../../terminals/typed.ts"
import { KernelError } from "../../tables/kernel-error.ts"
import { LOCK_LIMIT_MS } from "./lock-limit.ts"
import type { Notices } from "./notices.ts"

export interface Size {
  readonly rows: number
  readonly cols: number
}
/** What this needs of the page's process. */
export interface Owner {
  readonly core: PageInRust
  readonly slot: number
  readonly notices: Notices
  /**
   * `work` makes one change of the kernel's tables that takes the lock by itself. It is made again until the lock is free, and this
   * throws when it isn't after `limitMs`.
   */
  readonly call: <R>(work: UnderLock<R>, limitMs?: number) => Promise<R>
}
/** A terminal that no person sees has the usual size. */
const UNSEEN: Size = { rows: 24, cols: 80 }
/** Nobody types. The kernel itself tells programs that their input is over. */
const NO_KEYS: Input = { isEmpty: true, pour: () => false }

export class PageTerminals {
  private readonly inRust: TerminalsInRust
  private readonly screens: Screens

  constructor(private readonly owner: Owner) {
    const { core, notices } = owner
    this.inRust = core.terminals
    this.screens = new Screens(this.inRust, notices)
  }
  /** One for a person, who types `input`. */
  async open(size: Size, input: Input): Promise<Screen> {
    return this.screens.attach(await this.makeOne(size, false), input)
  }
  /**
   * One that shows a program's output just as it was written, until the last program has closed it. Its input is over from
   * the start.
   */
  async openUnseen(): Promise<Screen> {
    return this.screens.attach(await this.makeOne(UNSEEN, true), NO_KEYS, true)
  }
  private makeOne({ rows, cols }: Size, isUnseen: boolean): Promise<number> {
    return this.make((rust) => rust.make(rows, cols, USER, isUnseen))
  }
  /**
   * A descriptor of the page for the side that programs have. `mustGoOn` throws when the screen was closed. It is asked in the
   * same step, because the number may be that of another terminal right afterwards.
   */
  programSide({ terminal }: Screen, mustGoOn = (): void => {}): Promise<number> {
    const { slot } = this.owner
    return this.make((rust) => rust.open(slot, terminal), mustGoOn)
  }
  /**
   * Takes all that programs have printed, and hangs up in the same step, so nothing can come after it. Whoever waits for output
   * gets none any more. The end of a system waits for this, so it throws when somebody keeps the lock.
   */
  async drain(screen: Screen): Promise<readonly Uint8Array<ArrayBuffer>[]> {
    const { inRust, owner, screens } = this
    const pieces: Uint8Array<ArrayBuffer>[] = []
    /** Whether the screen is closed because of this. From then on nobody else takes its output. */
    let hasLeft = false
    try {
      await owner.call(() => {
        if (!hasLeft && screen.isClosed) return
        // The screen is left once the first piece is taken, in the same step.
        inRust.drain(owner.slot, screen.terminal, pieces, () => (hasLeft ||= screen.leave()))
      }, LOCK_LIMIT_MS)
    } catch (error) {
      if (hasLeft) screens.terminals.askEnd(screen.terminal)
      throw error
    }
    // Without any screen the page needs no news of them.
    screens.look()
    return pieces.filter((piece) => piece.length > 0)
  }
  private async make(
    make: (rust: TerminalsInRust) => number,
    mustGoOn?: () => void,
  ): Promise<number> {
    const made = await this.owner.call(() => {
      mustGoOn?.()
      return make(this.inRust)
    })
    if (made < 0) throw new KernelError(-made, "no terminal")
    return made
  }
}
