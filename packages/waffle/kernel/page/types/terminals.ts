/** Terminals that the page holds. */

export interface OpenTerminalOptions {
  readonly cols?: number
  readonly rows?: number
}

export interface BootedTerminalReady {
  readonly slavePath: string
  readonly generation: number
}

export interface RuntimeTerminal {
  /** Write host input bytes into the PTY master. Returns bytes accepted (0 when ingress is full). */
  write(bytes: Uint8Array): number
  /** Resolves once the PTY master ingress has room for more bytes; rejects if closed. */
  writable(): Promise<void>
  /** Pull-based stream of PTY master output bytes; backpressures slave writers when unread. */
  readonly output: ReadableStream<Uint8Array>
  /** Update terminal geometry and deliver `SIGWINCH` to the foreground process group. */
  resize(cols: number, rows: number): void
  /** Hang up immediately and discard output still in the PTY. Bytes already in the stream stay readable. */
  close(): void
  /** Hang up and queue the remaining output before EOF. Resolves even if nobody reads the stream. */
  closeAndDrain(): Promise<void>
}

export interface BootedTerminal extends RuntimeTerminal {
  /** Resolves once the PTY slot and generation are allocated in the shared `TtyTable`. */
  readonly ready: Promise<BootedTerminalReady>
}
