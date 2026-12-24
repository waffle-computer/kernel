/** What the page does in Rust with the terminals that it holds. It types and looks without the lock, and may not wait for it. */
import type { Kernel } from "../core-ts/combined/kernel/kernel.ts"
import type { Terminals } from "../core-ts/terminals/kernel/tty.ts"
import type { PageCore } from "./page.ts"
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
    const rust = this.core.rust()
    return rust ? rust.hasLeft(terminal) : this.inTypeScript.isLeft(terminal)
  }
  /** Somebody may have left a note that nobody looked after. */
  serveNotes(): void {
    this.noting(
      () => undefined,
      () => this.inTypeScript.serveNotes(),
    )
  }
  /** What the page has done may matter to somebody else. If the lock is taken, whoever has it finds the note. */
  private noting<R>(inRust: (rust: RustCore) => R, inTypeScript: () => R): R {
    const rust = this.core.rust()
    if (!rust) return inTypeScript()
    const result = inRust(rust)
    rust.lookAfter()
    return result
  }
}
