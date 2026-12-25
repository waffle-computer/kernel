/**
 * The folder and the files that programs have open in it, as one thread or the page uses them. Every use says so in the table first, so
 * that nobody closes a descriptor of the computer while somebody else is in a call with it, and no thread is ended in the middle.
 */
import { ENFILE } from "../../abi/wire.ts"
import { type Computer, computer as ownComputer } from "./computer.ts"
import { Rights } from "./rights.ts"
import { type MountedAs, type Table, TOP } from "./table.ts"
import type { Turn } from "./turn.ts"
import type { Entry, Folder } from "./walk.ts"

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
  /** Rows of files that programs have closed while the kernel's lock was held. */
  private readonly closing: number[] = []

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
  inFolder<Result>(work: (mounted: Mounted) => Result): Result | undefined {
    const { table } = this.shared
    return this.using(table.ticketOf(TOP), () => work(this.lookAtMount()))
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
      return work({ file, seen, isShut: table.isShut(row) }, this.lookAtMount())
    })
  }
  /**
   * Does something at the position of an open file, and nobody else does meanwhile. `work` answers the new position, or a negative
   * errno. Undefined when programs have closed it.
   */
  move(ticket: number, work: (file: number, position: number) => number): number | undefined {
    const { table, thread } = this.shared
    return this.using(ticket, (row) =>
      table.move(row, thread, (position) => work(table.fileOf(row), position)),
    )
  }
  /** Does something with only the descriptor of an open file. */
  using<Result>(ticket: number, work: (row: number) => Result): Result | undefined {
    const { table, turn } = this.shared
    return turn.during(() => {
      const row = table.enter(ticket)
      if (row === NONE) return undefined
      turn.countedIn(row)
      try {
        return work(row)
      } finally {
        this.leave(row)
      }
    })
  }
  fileOf(row: number): number {
    return this.shared.table.fileOf(row)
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
    this.closeFile(table.leave(row))
  }
  private closeFile(file: number): void {
    if (file !== NONE) this.computer.close(file)
  }
  private lookAtMount(): Mounted {
    const { table } = this.shared
    const ticket = table.ticketOf(TOP)
    if (this.mounted && this.ticket === ticket) return this.mounted
    const as = table.mountedAs
    const top = table.fileOf(TOP)
    const seen = this.computer.look(top)
    if (typeof seen === "number") throw new Error(`the mounted folder can't be looked at: ${seen}`)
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
   * what `to` does, or a negative errno.
   */
  open(from: () => number, isShut: boolean, to: (ticket: number) => number): number {
    return this.begin(from, isShut, (ticket, row) => {
      this.shared.table.give(row)
      return to(ticket)
    })
  }
  /** The same for a file that no program gets. It is open until `close`, or until this thread ends. Answers its ticket. */
  openOwn(from: () => number): number {
    return this.begin(from, false, (ticket) => ticket)
  }
  private begin(
    from: () => number,
    isShut: boolean,
    use: (ticket: number, row: number) => number,
  ): number {
    const { table, turn, thread } = this.shared
    return turn.during(() => {
      const row = table.take(thread)
      if (row === NONE) return -ENFILE
      turn.countedIn(row)
      const ticket = table.ticketOf(row)
      let result = -ENFILE
      try {
        const file = from()
        if (file >= 0) table.set(row, file, isShut)
        result = file < 0 ? file : use(ticket, row)
        return result
      } finally {
        // Whoever is counted in is the last one out, and closes it.
        if (result < 0) table.drop(ticket)
        this.leave(row)
      }
    })
  }
  /** Whoever has it from `openOwn` doesn't need it any more. */
  close(ticket: number): void {
    this.closeLater(ticket)
    this.closeNow()
  }
  /** The last descriptor that programs had of it is gone. The kernel's lock is held, and the computer may take long to close a file. */
  closeLater(ticket: number): void {
    const { table, thread } = this.shared
    const row = table.dropFor(ticket, thread)
    if (row !== NONE) this.closing.push(row)
  }
  /** After the lock was given back. */
  closeNow(): void {
    const { closing } = this
    if (closing.length === 0) return
    const { table, turn } = this.shared
    turn.duringIfAllowed(() => {
      while (closing.length > 0) this.closeFile(table.leaveDropped(closing.pop()!))
    })
  }
}
