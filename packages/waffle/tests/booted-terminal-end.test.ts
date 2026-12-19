import { expect, test } from "bun:test"
import {
  createBootedTerminalShell,
  type RuntimeTerminalBackend,
  type TerminalOutputSink,
} from "../core/terminal-handle.js"

// A terminal of a booted system closes its backend and ends its stream even when a step fails.

/** A terminal whose reads and whose drain do what a test chooses. */
class ChosenBackend implements RuntimeTerminalBackend {
  readonly ready = Promise.resolve({ slavePath: "/dev/pts/0", generation: 1 })
  closes = 0

  constructor(
    readonly pullOutput: (sink: TerminalOutputSink) => Promise<void>,
    readonly closeAndDrain: (sink: TerminalOutputSink) => Promise<void>,
  ) {}

  write = (bytes: Uint8Array) => bytes.length
  writable = () => Promise.resolve()
  cancelOutput = () => {}
  resize = () => {}
  acquireLease = () => Promise.resolve({})
  close(): void {
    this.closes++
  }
}

function open(backend: ChosenBackend) {
  return createBootedTerminalShell({
    runtime: { disposed: false },
    cols: 80,
    rows: 24,
    loadBackend: () => Promise.resolve(backend),
  })
}

test("a terminal whose read failed still drains and closes", async () => {
  const backend = new ChosenBackend(
    () => Promise.reject(new Error("read failed")),
    async (sink) => {
      sink.enqueue(Uint8Array.of(1))
      sink.close()
    },
  )
  const terminal = open(backend)
  await expect(terminal.output.getReader().read()).rejects.toThrow("read failed")
  await terminal.closeAndDrain()
  expect(backend.closes).toBe(1)
})

test("a terminal whose drain failed reports it, ends its stream and closes", async () => {
  const backend = new ChosenBackend(
    () => new Promise(() => {}),
    () => Promise.reject(new Error("drain failed")),
  )
  const terminal = open(backend)
  const read = terminal.output.getReader().read()
  await terminal.ready
  await expect(terminal.closeAndDrain()).rejects.toThrow("drain failed")
  expect((await read).done).toBe(true)
  expect(backend.closes).toBe(1)
})
