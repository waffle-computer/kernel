/**
 * A terminal shaped like a booted PTY master that a test drives: it emits output when told,
 * takes input up to a capacity the test controls, and records every resize.
 */
import type { BootedTerminal, BootedTerminalReady } from "../../core/terminal-handle.js"

export class FakeTerminal implements BootedTerminal {
  readonly output: ReadableStream<Uint8Array>
  readonly ready: Promise<BootedTerminalReady> = Promise.resolve({
    slavePath: "/dev/pts/0",
    generation: 1,
  })
  /** Every input chunk the terminal accepted, in order. */
  readonly input: Uint8Array[] = []
  readonly resizes: (readonly [number, number])[] = []
  /** Bytes the terminal still accepts before `write` returns 0. */
  room = Number.POSITIVE_INFINITY
  closed = false
  private controller!: ReadableStreamDefaultController<Uint8Array>
  private waiters: (() => void)[] = []

  constructor() {
    this.output = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller
      },
    })
  }

  /** The bytes typed into the terminal so far, as text. */
  get typed(): string {
    return this.input.map((chunk) => new TextDecoder().decode(chunk)).join("")
  }

  emit(text: string | Uint8Array): void {
    this.controller.enqueue(typeof text === "string" ? new TextEncoder().encode(text) : text)
  }

  /** Take `bytes` more input, waking writers that waited. */
  open(bytes = Number.POSITIVE_INFINITY): void {
    this.room = bytes
    const waiters = this.waiters
    this.waiters = []
    for (const wake of waiters) wake()
  }

  write(bytes: Uint8Array): number {
    if (this.closed) return 0
    const count = Math.min(bytes.length, this.room)
    if (count === 0) return 0
    this.room -= count
    this.input.push(bytes.slice(0, count))
    return count
  }

  get waitingWriters(): number {
    return this.waiters.length
  }

  writable(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("closed"))
    if (this.room > 0) return Promise.resolve()
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  resize(cols: number, rows: number): void {
    this.resizes.push([cols, rows])
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.controller.close()
  }

  closeAndDrain(): Promise<void> {
    this.close()
    return Promise.resolve()
  }
}
