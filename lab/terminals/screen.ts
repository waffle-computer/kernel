/** What the page does with terminals. Nothing here waits for the kernel's lock. */
import { G, MAX_TERMINALS } from "../combined/kernel/layout.ts"
import type { Terminals } from "./kernel/tty.ts"

const CHUNK = 65536
/** So much output is handed over in one turn of the page, for each terminal. */
const PER_TURN = 4 * CHUNK
/** WebKit loses some wake-ups of `Atomics.waitAsync`, so the page also looks by itself, less and less often. */
const FIRST_LOOK_MS = 4
const LAST_LOOK_MS = 250
const LOOK_GROWTH = 4

export class Screen {
  /** Typed bytes that have found no room yet. */
  private readonly left: Uint8Array[] = []
  constructor(private readonly screens: Screens, readonly terminal: number, readonly onOutput: (bytes: Uint8Array) => void) {}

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
    for (let sum = 0; sum < PER_TURN; ) {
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
  private timer: ReturnType<typeof setTimeout> | undefined
  private lookMs = FIRST_LOOK_MS
  private isStopped = false
  constructor(readonly terminals: Terminals) {
    this.words = terminals.kernel.words
    this.listen()
    this.lookLater()
  }
  attach(terminal: number, onOutput: (bytes: Uint8Array) => void): Screen {
    const screen = new Screen(this, terminal, onOutput)
    this.open.set(terminal, screen)
    this.look(1 << terminal)
    return screen
  }
  stop(): void {
    this.isStopped = true
    clearTimeout(this.timer)
  }
  /** Hands over what was printed since the last look. */
  look(more = 0): void {
    const shown = Atomics.exchange(this.words, G.Screens, 0) | more
    let left = 0
    for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
      const screen = this.open.get(terminal)
      if (screen && (shown & (1 << terminal) || screen.isWaiting) && screen.draw(this.buffer)) left |= 1 << terminal
    }
    if (left !== 0) setTimeout(() => this.look(left), 0)
    if (shown !== 0) this.lookSoon()
  }
  private listen(): void {
    if (this.isStopped) return
    const seen = Atomics.load(this.words, G.ScreenWake)
    this.look()
    const waiting = Atomics.waitAsync(this.words, G.ScreenWake, seen)
    if (waiting.async) void waiting.value.then(() => this.listen())
    else queueMicrotask(() => this.listen())
  }
  private lookSoon(): void {
    if (this.lookMs === FIRST_LOOK_MS) return
    this.lookMs = FIRST_LOOK_MS
    clearTimeout(this.timer)
    this.lookLater()
  }
  private lookLater(): void {
    if (this.isStopped) return
    this.timer = setTimeout(() => {
      this.lookMs = Math.min(LAST_LOOK_MS, this.lookMs * LOOK_GROWTH)
      // Usually there are none left. Whoever should have carried them out may have run out of stack.
      this.terminals.serveNotes()
      this.look()
      this.lookLater()
    }, this.lookMs)
  }
}
