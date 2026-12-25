/** What the page does in Rust with the terminals that it holds. It types and looks without the lock, and may not wait for it. */
import type { Kernel } from "../core-ts/combined/kernel/kernel.ts"
import { PtyFlag } from "../core-ts/terminals/kernel/termios.ts"
import type { Terminals } from "../core-ts/terminals/kernel/tty.ts"
import { BYTES_AT_ONCE, type PageCore } from "./page.ts"
import type { RustCore } from "./core.ts"

/** These the page can ask at any time. */
export type PageSide = Pick<
  Terminals,
  "askEnd" | "askSize" | "isLeft" | "look" | "serveNotes" | "type"
>

export class TerminalsInRust implements PageSide {
  /** `inTypeScript` makes a call while the page has the lock itself, or when there is no instance. */
  constructor(
    private readonly core: PageCore,
    private readonly inTypeScript: Terminals,
  ) {}
  get kernel(): Kernel {
    return this.inTypeScript.kernel
  }

  type(terminal: number, bytes: Uint8Array): number {
    const { inTypeScript } = this
    return this.noting(
      (rust) => rust.typeKeys(terminal, bytes),
      () => inTypeScript.type(terminal, bytes),
    )
  }
  look(terminal: number, into: Uint8Array): number {
    const { inTypeScript } = this
    return this.noting(
      (rust) => rust.lookAt(terminal, into),
      () => inTypeScript.look(terminal, into),
    )
  }
  askSize(terminal: number, rows: number, columns: number): void {
    const { inTypeScript } = this
    this.noting(
      (rust) => rust.askSize(terminal, rows, columns),
      () => inTypeScript.askSize(terminal, rows, columns),
    )
  }
  askEnd(terminal: number): void {
    const { inTypeScript } = this
    this.noting(
      (rust) => rust.askEnd(terminal),
      () => inTypeScript.askEnd(terminal),
    )
  }
  isLeft(terminal: number): boolean {
    const rust = this.core.ready
    return rust ? rust.hasLeft(terminal) : this.inTypeScript.isLeft(terminal)
  }
  /** Somebody may have left a note that nobody looked after. */
  serveNotes(): void {
    this.noting(
      () => undefined,
      () => this.inTypeScript.serveNotes(),
    )
  }

  // These are changes, so they throw `LockTaken` when somebody else has the lock. `undefined` says that TypeScript has to make one.

  /** A terminal for a person, or one that is `unseen` by any and whose input is over. Its number or a negative errno. */
  make(rows: number, columns: number, owner: number, unseen: boolean): number | undefined {
    return this.core.ready?.makeTerminal(rows, columns, owner, unseen)
  }
  /** A descriptor of `slot` for the side that programs have, closed when it starts one. Or a negative errno. */
  open(slot: number, terminal: number): number | undefined {
    return this.core.ready?.openSide(slot, terminal, PtyFlag.NOCTTY | PtyFlag.CLOEXEC)
  }
  /**
   * Adds what was printed and not seen to `pieces`, and hangs up in the same step. When it throws, it goes on the next time behind
   * the pieces that are there, and nobody but `slot` prints until then. False when the rest is for TypeScript. `begun` is called with
   * each piece.
   */
  drain(
    slot: number,
    terminal: number,
    pieces: Uint8Array<ArrayBuffer>[],
    begun: () => void,
  ): boolean {
    for (;;) {
      const piece = this.core.ready?.takeRest(slot, terminal)
      if (!piece) return false
      pieces.push(piece)
      begun()
      if (piece.length < BYTES_AT_ONCE) return true
    }
  }

  /** What the page has done may matter to somebody else. If the lock is taken, whoever has it finds the note. */
  private noting<R>(inRust: (rust: RustCore) => R, inTypeScript: () => R): R {
    const rust = this.core.ready
    if (!rust) return inTypeScript()
    const result = inRust(rust)
    rust.lookAfter()
    return result
  }
}
