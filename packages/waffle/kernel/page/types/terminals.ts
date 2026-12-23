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
  /** Close the host master (sends `SIGHUP`/`SIGCONT` to the controlling session and ends `output`). */
  close(): void
}

export interface BootedTerminal extends RuntimeTerminal {
  /** Resolves once the PTY slot and generation are allocated in the shared `TtyTable`. */
  readonly ready: Promise<BootedTerminalReady>
  /** Stop accepting new slave writes, flush already-buffered output, then close the master and end `output` cleanly. */
  closeAndDrain(): Promise<void>
}
