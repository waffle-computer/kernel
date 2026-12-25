/** The terminals that the page has made in its kernel. Only the first need of one loads this file. */
import {
  Access,
  FD_CLOEXEC,
  FILE_ACCESS,
  G,
  type Kernel,
  Lflag,
  Master,
  Oflag,
  type PageCore,
  T,
  TerminalRow,
  TermiosWord,
  type Terminals,
  TerminalsInRust,
  type UnderLock,
  USER,
} from "../../core.ts"
import { addedTo } from "../../core-install.ts"
import { CONSOLE_TERMINAL } from "../../devices/number.ts"
import { type Screen, Screens } from "../../terminals/screen.ts"
import type { Input } from "../../terminals/typed.ts"
import { KernelError } from "./kernel-error.ts"
import { LOCK_LIMIT_MS } from "./lock-limit.ts"
import type { Notices } from "./notices.ts"

export interface Size {
  readonly rows: number
  readonly cols: number
}
/** What this needs of the page's process. */
export interface Owner {
  readonly kernel: Kernel
  readonly slot: number
  readonly notices: Notices
  /** Nothing in a system whose core is in TypeScript. */
  readonly core: PageCore | undefined
  /**
   * `work` makes one change of the kernel's tables that takes the lock by itself. It is made again until the lock is free, and this
   * throws when it isn't after `limitMs`.
   */
  readonly call: <R>(work: UnderLock<R>, limitMs?: number) => Promise<R>
}
/** A terminal that no person sees has the usual size. */
const UNSEEN: Size = { rows: 24, cols: 80 }
const READ_AND_WRITE = (Access.Read | Access.Write) << FILE_ACCESS
const PIECE_BYTES = 32_768
/** Nobody types. The kernel itself tells programs that their input is over. */
const NO_KEYS: Input = { isEmpty: true, pour: () => false }

export class PageTerminals {
  private readonly terminals: Terminals
  private readonly inRust: TerminalsInRust | undefined
  private readonly screens: Screens

  constructor(private readonly owner: Owner) {
    const { core, kernel, notices } = owner
    this.terminals = addedTo(kernel).terminals
    this.inRust = core && new TerminalsInRust(core, this.terminals)
    this.screens = new Screens(this.inRust ?? this.terminals, notices)
  }
  /** One for a person, who types `input`. */
  async open({ rows, cols }: Size, input: Input): Promise<Screen> {
    const { inRust } = this
    const terminal = await this.make(
      () => inRust?.make(rows, cols, USER, false),
      () => this.create(rows, cols),
    )
    return this.screens.attach(terminal, input)
  }
  /** In a booted system, the number of the console stays free after that was closed, or `/dev/console` would lead here. */
  private create(rows: number, cols: number): number {
    const { terminals } = this
    const made = terminals.create(Master.PAGE, rows, cols, USER)
    if (made !== CONSOLE_TERMINAL || this.owner.kernel.words[G.First] === 0) return made
    const next = terminals.create(Master.PAGE, rows, cols, USER)
    terminals.hangUp(made)
    return next
  }
  /**
   * One that shows a program's output just as it was written, until the last program has closed it. Its input is over from
   * the start.
   */
  async openUnseen(): Promise<Screen> {
    const { inRust } = this
    const terminal = await this.make(
      () => inRust?.make(UNSEEN.rows, UNSEEN.cols, USER, true),
      () => this.createUnseen(),
    )
    return this.screens.attach(terminal, NO_KEYS, true)
  }
  private createUnseen(): number {
    const { terminals } = this
    const made = terminals.create(Master.PAGE, UNSEEN.rows, UNSEEN.cols, USER)
    if (made < 0) return made
    this.turnOff(made, TermiosWord.OFLAG, Oflag.OPOST)
    this.turnOff(made, TermiosWord.LFLAG, Lflag.ECHO)
    terminals.put(made, TerminalRow.InputOver, 1)
    return made
  }
  private turnOff(terminal: number, word: TermiosWord, flag: number): void {
    const at = T.Termios + word
    this.terminals.put(terminal, at, this.terminals.get(terminal, at) & ~flag)
  }
  /**
   * A descriptor of the page for the side that programs have. `mustGoOn` throws when the screen was closed. It is asked in the
   * same step, because the number may be that of another terminal right afterwards.
   */
  programSide({ terminal }: Screen, mustGoOn = (): void => {}): Promise<number> {
    const { slot } = this.owner
    return this.make(
      () => {
        mustGoOn()
        return this.inRust?.open(slot, terminal)
      },
      () => this.terminals.open(slot, terminal, READ_AND_WRITE, FD_CLOEXEC, false),
    )
  }
  /**
   * Takes all that programs have printed, and hangs up in the same step, so nothing can come after it. Whoever waits for output
   * gets none any more. The end of a system waits for this, so it throws when somebody keeps the lock.
   */
  async drain(screen: Screen): Promise<readonly Uint8Array<ArrayBuffer>[]> {
    const { screens } = this
    const pieces: Uint8Array<ArrayBuffer>[] = []
    /** Whether the screen is closed because of this. From then on nobody else takes its output. */
    let hasLeft = false
    try {
      await this.owner.call(() => {
        if (!hasLeft && screen.isClosed) return
        this.takeRest(screen.terminal, pieces, () => (hasLeft ||= screen.leave()))
      }, LOCK_LIMIT_MS)
    } catch (error) {
      if (hasLeft) screens.terminals.askEnd(screen.terminal)
      throw error
    }
    // Without any screen the page needs no news of them.
    screens.look()
    return pieces.filter((piece) => piece.length > 0)
  }
  /** Calls `leave` once the first piece is taken, in the same step. */
  private takeRest(terminal: number, pieces: Uint8Array<ArrayBuffer>[], leave: () => void): void {
    const { inRust, owner, terminals } = this
    if (inRust?.drain(owner.slot, terminal, pieces, leave)) return
    owner.kernel.update(() => {
      leave()
      pieces.push(...this.rest(terminal))
      terminals.hangUp(terminal)
    })
  }
  private rest(terminal: number): Uint8Array<ArrayBuffer>[] {
    const line = this.terminals.line(terminal)
    const piece = new Uint8Array(PIECE_BYTES)
    const pieces: Uint8Array<ArrayBuffer>[] = []
    for (let count = line.takeOutput(piece); count > 0; count = line.takeOutput(piece))
      pieces.push(piece.slice(0, count))
    return pieces
  }
  /** `inRust` answers nothing when it is for TypeScript. */
  private async make(
    inRust: () => number | undefined,
    inTypeScript: () => number,
  ): Promise<number> {
    const { call, kernel } = this.owner
    const made = await call(() => inRust() ?? kernel.update(inTypeScript))
    if (made < 0) throw new KernelError(-made, "no terminal")
    return made
  }
}
