/** The terminals that the page has made in its kernel. Only the first need of one loads this file. */
import {
  Access,
  FD_CLOEXEC,
  FILE_ACCESS,
  type Kernel,
  Lflag,
  Master,
  Oflag,
  T,
  TerminalRow,
  TermiosWord,
  type Terminals,
  type UnderLock,
  USER,
} from "../../core.ts"
import { addedTo } from "../../core-install.ts"
import { type Screen, Screens } from "../../terminals/screen.ts"
import type { Input } from "../../terminals/typed.ts"
import { KernelError } from "./kernel-error.ts"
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
  /** Makes one change of the kernel's tables as soon as the lock is free. */
  readonly change: <R>(work: UnderLock<R>) => Promise<R>
}
/** A terminal that no person sees has the usual size. */
const UNSEEN: Size = { rows: 24, cols: 80 }
const READ_AND_WRITE = (Access.Read | Access.Write) << FILE_ACCESS
/** Nobody types. The kernel itself tells programs that their input is over. */
const NO_KEYS: Input = { isEmpty: true, pour: () => false }

export class PageTerminals {
  private readonly terminals: Terminals
  private readonly screens: Screens

  constructor(private readonly owner: Owner) {
    this.terminals = addedTo(owner.kernel).terminals
    this.screens = new Screens(this.terminals, owner.notices)
  }
  /** One for a person, who types `input`. */
  async open({ rows, cols }: Size, input: Input): Promise<Screen> {
    const terminal = await this.make(() => this.terminals.create(Master.PAGE, rows, cols, USER))
    return this.screens.attach(terminal, input)
  }
  /**
   * One that shows a program's output just as it was written, until the last program has closed it. Its input is over from
   * the start.
   */
  async openUnseen(): Promise<Screen> {
    const { terminals } = this
    const terminal = await this.make(() => {
      const made = terminals.create(Master.PAGE, UNSEEN.rows, UNSEEN.cols, USER)
      if (made < 0) return made
      this.turnOff(made, TermiosWord.OFLAG, Oflag.OPOST)
      this.turnOff(made, TermiosWord.LFLAG, Lflag.ECHO)
      terminals.put(made, TerminalRow.InputOver, 1)
      return made
    })
    return this.screens.attach(terminal, NO_KEYS, true)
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
    return this.make(() => {
      mustGoOn()
      return this.terminals.open(slot, terminal, READ_AND_WRITE, FD_CLOEXEC, false)
    })
  }
  private async make(work: () => number): Promise<number> {
    const made = await this.owner.change(work)
    if (made < 0) throw new KernelError(-made, "no terminal")
    return made
  }
}
