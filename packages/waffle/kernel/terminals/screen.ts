/**
 * The page's side of terminals: it types, and takes what programs have printed. Nothing here waits for the kernel's lock.
 * Output stays in the kernel until somebody asks for it, so a program that prints faster than that has to wait.
 */
import { G } from "../tables/layout.ts"
import { nextTurn } from "../tables/sleep.ts"
import type { TerminalsInRust } from "../core.ts"
import type { Input } from "./typed.ts"

/** All that a terminal keeps for its reader. */
const PIECE_BYTES = 32_768
/** So much of one terminal comes in one turn of the page. Then others get theirs. */
const TURN_BYTES = 256 * 1024
/** The least that a piece counts, because whoever gets it takes some time too. */
const LEAST_BYTES = 8 * 1024
/** Nobody has asked the lock's next holder for anything. */
const NO_NOTES = 0

/** What this needs of the kernel. */
export interface Tables extends Pick<
  TerminalsInRust,
  "askEnd" | "askSize" | "isLeft" | "look" | "serveNotes" | "type"
> {
  readonly kernel: { readonly words: Int32Array }
}
/** What this needs of `Notices`: the page looks after all words of the kernel in one place. */
export interface Watching {
  watch(at: number, look: () => void): () => void
  sooner(): void
}

/** One terminal that the page holds. */
export class Screen {
  private left = TURN_BYTES
  /** Of the one who waits for output. */
  private goOn: (() => void) | undefined
  private closed = false
  /** What is there is all that is still wanted. */
  isLast = false

  constructor(
    private readonly screens: Screens,
    readonly terminal: number,
    private readonly input: Input,
    private readonly endsWhenLeft: boolean,
  ) {}

  get isClosed(): boolean {
    return this.closed
  }
  /** The next output, all that is there. Nothing when there won't be any, or when there is none at `last`. Only one may wait at a time. */
  async read(): Promise<Uint8Array<ArrayBuffer> | undefined> {
    if (this.left <= 0) await this.nextShare()
    while (!this.isClosed) {
      // Whoever prints, takes keys or leaves after this sets it again. So it comes before all three questions, or the last one leaves
      // unseen, or the rest of a long paste waits for ever.
      this.screens.forget(this.terminal)
      this.type()
      // The last program may print before it leaves, so this question comes first.
      const isLast =
        this.isLast || (this.endsWhenLeft && this.screens.terminals.isLeft(this.terminal))
      const bytes = this.screens.take(this.terminal)
      if (bytes) {
        this.left -= Math.max(bytes.length, LEAST_BYTES)
        return bytes
      }
      if (isLast) return undefined
      await new Promise<void>((resolve) => (this.goOn = resolve))
    }
    return undefined
  }
  private async nextShare(): Promise<void> {
    await nextTurn()
    this.left = TURN_BYTES
  }
  /** From now on `read` waits for nothing more, though some program may still print. */
  last(): void {
    this.isLast = true
    this.wake()
  }
  /** There is more input. Its echo is usually there at once. */
  typed(): void {
    this.screens.look()
    if (!this.input.isEmpty) this.screens.sooner()
  }
  resize(rows: number, columns: number): void {
    this.screens.terminals.askSize(this.terminal, rows, columns)
  }
  /** Nobody looks at it any more, and its programs are told. Another screen may have the terminal by the next call. */
  close(): void {
    if (this.isClosed) return
    this.closed = true
    this.screens.end(this)
    this.wake()
  }
  /**
   * The same for one whose terminal is hung up in this very step. False when it was closed before, and then its terminal may be
   * another one's.
   */
  leave(): boolean {
    if (this.isClosed) return false
    this.closed = true
    this.screens.forsake(this)
    this.wake()
    return true
  }

  /** Something may have changed. Output that nobody waits for stays where it is. */
  look(hasOutput: boolean): void {
    this.type()
    if (hasOutput) this.wake()
  }
  /** What there is room for. */
  private type(): void {
    const { terminals } = this.screens
    if (this.input.pour((bytes) => terminals.type(this.terminal, bytes))) this.screens.sooner()
  }
  private wake(): void {
    this.goOn?.()
    this.goOn = undefined
  }
}

/** All terminals that the page holds. They need nothing of it while there are none. */
export class Screens {
  private readonly open = new Set<Screen>()
  private readonly buffer = new Uint8Array(PIECE_BYTES)
  private readonly words: Int32Array
  private leave: (() => void) | undefined

  constructor(
    readonly terminals: Tables,
    private readonly notices: Watching,
  ) {
    this.words = terminals.kernel.words
  }
  /** `terminal` is one that the page has made. With `endsWhenLeft`, its output ends with the last program that has it open. */
  attach(terminal: number, input: Input, endsWhenLeft = false): Screen {
    const screen = new Screen(this, terminal, input, endsWhenLeft)
    this.open.add(screen)
    this.leave ??= this.notices.watch(G.ScreenWake, () => this.look())
    screen.typed()
    return screen
  }
  /** Nobody asks the kernel to end its terminal. */
  forsake(screen: Screen): void {
    this.open.delete(screen)
  }
  end(screen: Screen): void {
    this.open.delete(screen)
    this.terminals.askEnd(screen.terminal)
    this.look()
  }
  /** A terminal's bit says that it has output. It stays there until somebody takes that, and meanwhile more output wakes nobody. */
  look(): void {
    // Usually there are no notes left. Whoever should have carried them out may have run out of stack.
    this.terminals.serveNotes()
    const shown = Atomics.load(this.words, G.Screens)
    for (const screen of this.open) screen.look((shown & (1 << screen.terminal)) !== 0)
    if (this.open.size > 0 || Atomics.load(this.words, G.Notes) !== NO_NOTES) return
    this.leave?.()
    this.leave = undefined
  }
  forget(terminal: number): void {
    Atomics.and(this.words, G.Screens, ~(1 << terminal))
  }
  take(terminal: number): Uint8Array<ArrayBuffer> | undefined {
    const count = this.terminals.look(terminal, this.buffer)
    if (count === 0) return undefined
    this.sooner()
    return this.buffer.slice(0, count)
  }
  sooner(): void {
    this.notices.sooner()
  }
}
