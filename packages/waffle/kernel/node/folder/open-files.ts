/**
 * The folder and the files that programs have open in it, as one thread or the page uses them. Every use says so in the table first, so
 * that nobody closes a descriptor of the computer while somebody else is in a call with it, and no thread is ended in the middle.
 */
import { ENFILE } from "../../abi/wire.ts"
import { type Computer, computer as ownComputer, type Seen } from "./computer.ts"
import { Rights } from "./rights.ts"
import { type MountedAs, type Opened, type Table, TOP } from "./table.ts"
import type { Turn } from "./turn.ts"
import type { Entry, Folder } from "./walk.ts"

/** How a program gets a file, see `openFor`. */
export interface Giving {
  /** Hands the ticket to the kernel. Answers the program's descriptor, or a negative errno. */
  readonly give: (ticket: number) => number
  readonly open: () => Opened | number
  /** The file is open now, and has this number. */
  readonly isOpen: (ticket: number, number: number) => void
  /** Nothing was opened after all, so the kernel has to forget the ticket behind this descriptor. */
  readonly takeBack: (fd: number, ticket: number) => void
}

/** What all threads share, and which of them this one is. */
export interface Shared {
  readonly table: Table
  readonly turn: Turn
  /** The number of its turn. */
  readonly thread: number
}
export interface Mounted {
  readonly folder: Folder
  readonly as: MountedAs
  readonly rights: Rights
}
const NONE = -1

export class OpenFiles {
  private known: Shared | undefined
  private mounted: Mounted | undefined
  /** Which mount that is. */
  private ticket = NONE
  /** Tickets of files that programs have closed while the kernel's lock was held. */
  private readonly dropped: number[] = []
  /** What the computer has said about the files that the present call closes: 0, or a negative errno. */
  private errno = 0

  constructor(
    /** Only asked when nobody has said it with `share`, and there is a folder. */
    private readonly find: () => Shared,
    readonly computer: Computer = ownComputer,
  ) {}
  share(shared: Shared): void {
    this.known = shared
  }
  private get shared(): Shared {
    return (this.known ??= this.find())
  }

  /** Does something in the folder, which stays mounted meanwhile. Undefined when it is not mounted any more. */
  inFolder<Result>(work: (mounted: Mounted) => Result): Result | number | undefined {
    const { table } = this.shared
    return this.using(table.ticketOf(TOP), () => {
      const mounted = this.lookAtMount()
      return typeof mounted === "number" ? mounted : work(mounted)
    })
  }
  /** Does something with an open file, which stays open meanwhile. Undefined when programs have closed it. */
  withFile<Result>(
    ticket: number,
    work: (file: Entry, mounted: Mounted) => Result,
  ): Result | number | undefined {
    const { table } = this.shared
    return this.using(ticket, (row) => {
      const file = table.fileOf(row)
      const seen = this.computer.look(file)
      if (typeof seen === "number") return seen
      const mounted = this.lookAtMount()
      if (typeof mounted === "number") return mounted
      return work({ file, seen, isShut: table.isShut(row) }, mounted)
    })
  }
  /**
   * Does something at the position of an open file, and nobody else does meanwhile. `work` answers the new position, or a negative
   * errno. Undefined when programs have closed it.
   */
  move(ticket: number, work: (row: number, position: number) => number): number | undefined {
    const { table, thread } = this.shared
    return this.using(ticket, (row) => table.move(row, thread, (position) => work(row, position)))
  }
  /** The same with only its row, for `fileOf` and `fileFor`. */
  using<Result>(ticket: number, work: (row: number) => Result): Result | undefined {
    const { table, turn } = this.shared
    return turn.during(() => {
      const row = table.enter(ticket)
      if (row === NONE) return undefined
      turn.countedIn(row)
      try {
        // A program can guess a descriptor that another thread's `open` is about to answer.
        if (table.fileOf(row) === NONE) return undefined
        return work(row)
      } finally {
        this.leave(row)
      }
    })
  }
  fileOf(row: number): number {
    return this.shared.table.fileOf(row)
  }
  /** The descriptor for writing at the end, or for writing at a position. -1 when nobody has asked for it with `makeFor`. */
  fileFor(row: number, isAppending: boolean): number {
    return this.shared.table.fileFor(row, isAppending)
  }
  /** Sees to it that there is such a descriptor. No host can change that for one that is open. `flags` are those of `For`. */
  makeFor(row: number, isAppending: boolean, flags: number): number {
    const { table } = this.shared
    if (table.fileFor(row, isAppending) !== NONE) return 0
    const other = this.computer.openData(table.fileOf(row), flags)
    if (other < 0) return other
    if (!table.setOther(row, other)) this.computer.close(other)
    return 0
  }
  /** Notes a number with an open file, for whoever uses it later, also in another thread. */
  mark(row: number, mark: number): void {
    this.shared.table.mark(row, mark)
  }
  /** That number. 0 when nobody has noted one. */
  markOf(row: number): number {
    return this.shared.table.markOf(row)
  }
  private leave(row: number): void {
    const { table, turn } = this.shared
    turn.countedOut()
    this.closeFiles(table.leave(row))
  }
  private closeFiles(files: readonly number[]): number {
    return this.shared.turn.closes(files, (file) => this.computer.close(file))
  }
  private lookAtMount(): Mounted | number {
    const { table } = this.shared
    const ticket = table.ticketOf(TOP)
    if (this.mounted && this.ticket === ticket) return this.mounted
    const as = table.mountedAs
    const top = table.fileOf(TOP)
    const seen = this.computer.look(top)
    if (typeof seen === "number") return seen
    const { mount, crossMounts } = as
    this.ticket = ticket
    return (this.mounted = {
      folder: { top, seen, mount, crossMounts },
      as,
      rights: new Rights(as.owner),
    })
  }

  /**
   * Opens a file with `from` and hands its ticket to `to`, which gives it to the kernel. When either fails, nothing stays open. Answers
   * what `to` does, or a negative errno. No descriptor leads to such a file, so nobody can lock it, and it gets no number.
   */
  open(from: () => number, seen: Seen, to: (ticket: number) => number, isShut = false): number {
    return this.begin((ticket, row) => {
      const file = from()
      if (file < 0) return file
      const { table, thread } = this.shared
      table.set(row, { file, seen, isShut })
      const result = to(ticket)
      // Not before the kernel has it. Until then only this thread knows of it, and whoever ends the thread gives it back.
      if (result >= 0) table.give(row, thread)
      return result
    })
  }
  /** The same for a file that no program gets. It is open until `close`, or until this thread ends. Answers its ticket. */
  openOwn(from: () => number, seen: Seen): number {
    return this.begin((ticket, row) => {
      const file = from()
      if (file < 0) return file
      this.shared.table.set(row, { file, seen, isShut: false })
      return ticket
    })
  }
  /**
   * Opens a file for a program, the other way round: the kernel has the ticket before the file is opened. So a program that can have no
   * more descriptors makes no new file and empties none. Answers the descriptor, or a negative errno.
   */
  openFor({ give, open, isOpen, takeBack }: Giving): number {
    return this.begin((ticket, row) => {
      const fd = give(ticket)
      if (fd < 0) return fd
      const { table, thread } = this.shared
      const opened = open()
      if (typeof opened === "number") {
        takeBack(fd, ticket)
        return opened
      }
      table.set(row, opened)
      table.giveNumber(row, opened.seen, thread)
      table.give(row, thread)
      isOpen(ticket, table.numberOf(row))
      return fd
    })
  }
  private begin(open: (ticket: number, row: number) => number): number {
    const { table, turn, thread } = this.shared
    return turn.during(() => {
      const row = table.take(thread)
      if (row === NONE) return -ENFILE
      turn.countedIn(row)
      const ticket = table.ticketOf(row)
      let result = -ENFILE
      try {
        result = open(ticket, row)
        return result
      } finally {
        // Whoever is counted in is the last one out, and closes it.
        if (result < 0) table.drop(ticket)
        this.leave(row)
      }
    })
  }
  /**
   * Nobody needs this file any more. Answers 0, or a negative errno when the computer has lost something of it. Nobody hears that when
   * another thread is still in a call with the file, and closes it after that.
   */
  close(ticket: number): number {
    return this.closing(() => {
      this.closeLater(ticket)
      this.closeNow()
      return 0
    })
  }
  /** The same for a file that `work` closes. Answers what `work` does, unless that is 0. */
  closing(work: () => number): number {
    this.errno = 0
    return work() || this.errno
  }
  /**
   * The last descriptor that programs had of it is gone. With the core in TypeScript the kernel's lock is held here, and the computer may
   * take long to close a file.
   */
  closeLater(ticket: number): void {
    const { table, thread } = this.shared
    if (table.dropLater(ticket, thread)) this.dropped.push(ticket)
  }
  /** After the lock was given back. */
  closeNow(): void {
    if (this.dropped.length === 0) return
    this.shared.turn.duringIfAllowed(() => {
      while (this.dropped.length > 0)
        this.errno = this.closeFiles(this.shared.table.drop(this.dropped.pop()!)) || this.errno
    })
  }
}
