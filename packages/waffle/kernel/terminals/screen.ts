/** What the page does with terminals. Nothing here waits for the kernel's lock. */
import { G, MAX_TERMINALS, type Terminals } from "../core.ts"
import { Lookout } from "../events/lookout.ts"

const CHUNK = 65536
const NO_SCREENS = 0
/** So much output is handed over in one turn of the page, for each terminal. */
const PER_TURN = 4 * CHUNK

export class Screen {
  /** Typed bytes that have found no room yet. */
  private readonly left: Uint8Array[] = []
  constructor(
    private readonly screens: Screens,
    readonly terminal: number,
    readonly onOutput: (bytes: Uint8Array) => void,
  ) {}

  type(bytes: Uint8Array): void {
    if (this.left.length > 0) {
      this.left.push(bytes)
      return
    }
    const count = this.screens.terminals.type(this.terminal, bytes)
    if (count < bytes.length) this.left.push(bytes.subarray(count))
    // Its echo is usually there already.
    this.screens.look()
  }
  resize(rows: number, columns: number): void {
    this.screens.terminals.askSize(this.terminal, rows, columns)
  }
  /** Nobody looks at it any more. Its programs are told, only once, because another screen may have the terminal by then. */
  close(): void {
    if (this.screens.open.get(this.terminal) !== this) return
    this.screens.terminals.askEnd(this.terminal)
    this.screens.open.delete(this.terminal)
  }
  /** Answers whether there may be more. */
  draw(buffer: Uint8Array): boolean {
    for (let sum = 0; sum < PER_TURN;) {
      const count = this.screens.terminals.look(this.terminal, buffer)
      if (count === 0) return this.typeMore()
      sum += count
      this.onOutput(buffer.slice(0, count))
    }
    return true
  }
  private typeMore(): boolean {
    while (this.left.length > 0) {
      const bytes = this.left[0]!
      const count = this.screens.terminals.type(this.terminal, bytes)
      if (count === bytes.length) this.left.shift()
      else this.left[0] = bytes.subarray(count)
      if (count < bytes.length) return count > 0
    }
    return false
  }
  get isWaiting(): boolean {
    return this.left.length > 0
  }
}

export class Screens {
  readonly open = new Map<number, Screen>()
  private readonly buffer = new Uint8Array(CHUNK)
  private readonly words: Int32Array
  private readonly lookout: Lookout
  constructor(readonly terminals: Terminals) {
    this.words = terminals.kernel.words
    // Usually there are no notes left. Whoever should have carried them out may have run out of stack.
    this.lookout = new Lookout(
      this.words,
      G.ScreenWake,
      () => this.look(),
      () => terminals.serveNotes(),
    )
  }
  attach(terminal: number, onOutput: (bytes: Uint8Array) => void): Screen {
    const screen = new Screen(this, terminal, onOutput)
    this.open.set(terminal, screen)
    this.look(1 << terminal)
    return screen
  }
  stop(): void {
    this.lookout.stop()
  }
  /** Hands over what was printed since the last look. */
  look(more = 0): void {
    const shown = Atomics.exchange(this.words, G.Screens, NO_SCREENS) | more
    let left = 0
    for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
      const screen = this.open.get(terminal)
      if (screen && (shown & (1 << terminal) || screen.isWaiting) && screen.draw(this.buffer))
        left |= 1 << terminal
    }
    if (left !== 0) setTimeout(() => this.look(left), 0)
    if (shown !== 0) this.lookout.sooner()
  }
}
