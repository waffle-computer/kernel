/** The page can use the rings and leave notes even while somebody holds the lock. */
import type { Kernel } from "../core-ts/combined/kernel/kernel.ts"
import { Errno } from "../core-ts/combined/kernel/layout.ts"
import { PtyFlag } from "../core-ts/terminals/kernel/termios.ts"
import { KernelError } from "../page/own/kernel-error.ts"
import { BYTES_AT_ONCE, type PageCore, retryIfHeld } from "./page.ts"
import type { RustCore } from "./core.ts"
import { Answer } from "./shared-numbers.ts"

const PIECE_BYTES = 32_768

export class TerminalsInRust {
  constructor(private readonly core: Pick<PageCore, "kernel" | "forNotes">) {}
  get kernel(): Kernel {
    return this.core.kernel
  }

  type(terminal: number, bytes: Uint8Array): number {
    return this.noting("type", (rust) => rust.typeKeys(terminal, bytes))
  }
  look(terminal: number, into: Uint8Array): number {
    return this.noting("read", (rust) => rust.lookAt(terminal, into))
  }
  askSize(terminal: number, rows: number, columns: number): void {
    this.noting("resize", (rust) => rust.askSize(terminal, rows, columns))
  }
  askEnd(terminal: number): void {
    this.noting("close", (rust) => rust.askEnd(terminal))
  }
  isLeft(terminal: number): boolean {
    return this.instance("check").hasLeft(terminal)
  }
  serveNotes(): void {
    if (this.canServe) this.instance("serve notes for").lookAfter()
  }
  /**
   * The holder sees the note when it releases the lock. Taking our own lock again would undo its change. With broken tables nobody
   * serves notes any more.
   */
  private get canServe(): boolean {
    return !this.kernel.mutex.held() && !this.kernel.broken.found()
  }
  private noting<R>(what: string, work: (rust: RustCore) => R): R {
    const rust = this.instance(what)
    const result = work(rust)
    if (this.canServe) rust.lookAfter()
    return result
  }
  private instance(what: string): RustCore {
    const rust = this.core.forNotes
    if (!rust) throw new KernelError(Errno.NOMEM, `cannot ${what} terminal`)
    return rust
  }

  /** A change takes its own lock. The page tries again after the current holder has finished. */
  private change<T>(what: string, work: (rust: RustCore) => T | undefined): T {
    this.kernel.broken.mustBeWhole()
    retryIfHeld(this.core, what)
    const answer = work(this.instance(what))
    if (answer === undefined || answer === Answer.NOT_HERE)
      throw new KernelError(Errno.IO, `cannot ${what} terminal`)
    return answer
  }
  /** A terminal for a person, or one that is unseen and whose input is over. */
  make(rows: number, columns: number, owner: number, unseen: boolean): number {
    return this.change("make", (rust) => rust.makeTerminal(rows, columns, owner, unseen))
  }
  /** A descriptor for the side that programs have, closed when the page starts one. */
  open(slot: number, terminal: number): number {
    return this.change("open", (rust) =>
      rust.openSide(slot, terminal, PtyFlag.NOCTTY | PtyFlag.CLOEXEC),
    )
  }
  /** Rust excludes other printers between pieces and hangs up while taking the last one. */
  drain(
    slot: number,
    terminal: number,
    pieces: Uint8Array<ArrayBuffer>[],
    begun: () => void,
  ): void {
    if (this.kernel.broken.found()) {
      begun()
      return this.readRest(terminal, pieces)
    }
    for (;;) {
      const piece = this.change("drain", (rust) => rust.takeRest(slot, terminal))
      pieces.push(piece)
      begun()
      if (piece.length < BYTES_AT_ONCE) return
    }
  }
  /** With broken tables the Workers are ended, so nobody prints any more. What is there needs no lock. */
  private readRest(terminal: number, pieces: Uint8Array<ArrayBuffer>[]): void {
    const rust = this.instance("read")
    const piece = new Uint8Array(PIECE_BYTES)
    for (let count = rust.lookAt(terminal, piece); count > 0; count = rust.lookAt(terminal, piece))
      pieces.push(piece.slice(0, count))
  }
}
