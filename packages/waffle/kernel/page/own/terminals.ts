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
  TermiosWord,
  type Terminals,
  type UnderLock,
  USER,
} from "../../core.ts"
import { addedTo } from "../../core-install.ts"
import { type Screen, Screens } from "../../terminals/screen.ts"
import type { Input, Take } from "../../terminals/typed.ts"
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
/** At the start of a line it says that the input ends there. */
const CTRL_D = 0x04
const ENDS = new Uint8Array(1024).fill(CTRL_D)

/** Input that has ended. Every read finds its end anew, so there is always another one. */
const OVER: Input = {
  isEmpty: true,
  pour(take: Take) {
    let isAny = false
    while (take(ENDS) === ENDS.length) isAny = true
    return isAny
  },
}

export class PageTerminals {
  private readonly terminals: Terminals
  private readonly screens: Screens

  constructor(private readonly owner: Owner) {
    this.terminals = addedTo(owner.kernel).terminals
    this.screens = new Screens(this.terminals, owner.notices)
  }
  /** One for a person, who types `input`. */
  async open({ rows, cols }: Size, input: Input): Promise<Screen> {
    const terminal = await this.make(() =>
      this.terminals.create(Master.PAGE, rows, cols, USER),
    )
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
      return made
    })
    return this.screens.attach(terminal, OVER, true)
  }
  private turnOff(terminal: number, word: TermiosWord, flag: number): void {
    const at = T.Termios + word
    this.terminals.put(terminal, at, this.terminals.get(terminal, at) & ~flag)
  }
  /** A descriptor of the page for the side that programs have. */
  programSide({ terminal }: Screen): Promise<number> {
    const { slot } = this.owner
    return this.make(() =>
      this.terminals.open(slot, terminal, READ_AND_WRITE, FD_CLOEXEC, false),
    )
  }
  private async make(work: () => number): Promise<number> {
    const made = await this.owner.change(work)
    if (made < 0) throw new KernelError(-made, "no terminal")
    return made
  }
}
