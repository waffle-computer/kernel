import { afterEach, expect, test } from "bun:test"
import {
  createBootedTerminalShell,
  type BootedTerminal,
  type RuntimeTerminalBackend,
  type TerminalOutputSink,
} from "../core/terminal-handle.js"
import { shareTerminal, terminalShareOf } from "../vfs/ownership/terminal-share.js"
import type { SharedTerminal } from "../vfs/public/types.js"
import { collect, only, portView, settle, type Cleanup } from "./fixtures/mirror-views.js"
import { until } from "./fixtures/presence-pages.js"

const enc = new TextEncoder()
const dec = new TextDecoder()
const cleanup: Cleanup = []

afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

/**
 * A PTY master backend a test drives: output it is told to emit, input it keeps, sizes it was
 * given. Draining waits until `drained` is called, as a slave that still writes would.
 */
class DrivenBackend implements RuntimeTerminalBackend {
  readonly ready = Promise.resolve({ slavePath: "/dev/pts/0", generation: 1 })
  readonly input: Uint8Array[] = []
  readonly resizes: (readonly [number, number])[] = []
  private readonly pending: Uint8Array[] = []
  private wake: () => void = () => {}
  private closed = false
  private readonly draining = Promise.withResolvers<void>()

  get typed(): string {
    return this.input.map((chunk) => dec.decode(chunk)).join("")
  }

  emit(text: string): void {
    this.pending.push(enc.encode(text))
    this.wake()
  }

  drained(): void {
    this.draining.resolve()
  }

  write(bytes: Uint8Array): number {
    this.input.push(bytes.slice())
    return bytes.length
  }

  writable(): Promise<void> {
    return Promise.resolve()
  }

  async pullOutput(sink: TerminalOutputSink): Promise<void> {
    while (this.pending.length === 0 && !this.closed)
      await new Promise<void>((wake) => (this.wake = wake))
    const next = this.pending.shift()
    if (next) sink.enqueue(next)
    else sink.close()
  }

  cancelOutput(): void {}

  resize(cols: number, rows: number): void {
    this.resizes.push([cols, rows])
  }

  close(): void {
    this.closed = true
    this.wake()
  }

  acquireLease(): Promise<unknown> {
    return Promise.resolve({})
  }

  async closeAndDrain(sink: TerminalOutputSink): Promise<void> {
    await this.draining.promise
    for (const chunk of this.pending.splice(0)) sink.enqueue(chunk)
    sink.close()
  }
}

/** A booted terminal over a driven backend, shared, with the leader reading `local` at once. */
function bootedShare(): {
  backend: DrivenBackend
  terminal: BootedTerminal
  shared: SharedTerminal
  local: ReturnType<typeof collect>
} {
  const backend = new DrivenBackend()
  const terminal = createBootedTerminalShell({
    runtime: { disposed: false },
    cols: 80,
    rows: 24,
    loadBackend: () => Promise.resolve(backend),
  })
  cleanup.push(() => terminal.close())
  const shared = shareTerminal(terminal)
  return { backend, terminal, shared, local: collect(shared.local.output) }
}

/** Unhandled rejections while `run` runs. */
async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = []
  const record = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", record)
  try {
    await run()
    await settle(10)
  } finally {
    process.off("unhandledRejection", record)
  }
  return unhandled
}

test("a shared booted terminal carries output and input both ways and resizes", async () => {
  const { backend, terminal, shared, local } = bootedShare()
  await terminal.ready
  const view = await portView(cleanup, { terminals: [{ terminal: shared, writable: true }] })
  const remote = only(view)
  const output = collect(remote.output)

  backend.emit("$ ")
  await until(() => local.text === "$ " && output.text.endsWith("$ "), "both sides read output")
  remote.write(enc.encode("ls\n"))
  await until(() => backend.typed === "ls\n", "the terminal gets the view's input")
  shared.local.write(enc.encode("pwd\n"))
  expect(backend.typed).toBe("ls\npwd\n")

  shared.local.resize(100, 30)
  remote.resize(90, 20)
  remote.write(enc.encode("x"))
  await until(() => backend.resizes.length === 2, "the typing view's size applies")
  expect(backend.resizes).toEqual([
    [100, 30],
    [90, 20],
  ])
}, 20_000)

test("a view's input while its booted terminal closes settles quietly, and the share ends", async () => {
  const { terminal, shared, local } = bootedShare()
  await terminal.ready
  const view = await portView(cleanup, { terminals: [{ terminal: shared, writable: true }] })
  const remote = only(view)
  const output = collect(remote.output)

  const unhandled = await unhandledDuring(async () => {
    terminal.close()
    // The share has not seen its output end yet: this write meets a terminal that refuses it.
    expect(await terminalShareOf(shared)!.write(enc.encode("late\n"))).toBe(5)
    remote.write(enc.encode("later\n"))
    await until(() => local.done && output.done, "the share ends with the terminal")
  })
  expect(unhandled).toEqual([])
  expect(view.terminals).toEqual([])
  // Later input still settles.
  expect(await terminalShareOf(shared)!.write(enc.encode("after\n"))).toBe(6)
}, 20_000)

test("a view's input while its booted terminal drains settles quietly, and output drains", async () => {
  const { backend, terminal, shared, local } = bootedShare()
  await terminal.ready
  const view = await portView(cleanup, { terminals: [{ terminal: shared, writable: true }] })
  const remote = only(view)
  const output = collect(remote.output)

  const unhandled = await unhandledDuring(async () => {
    const drained = shared.local.closeAndDrain()
    backend.emit("last words\n")
    remote.write(enc.encode("during drain\n"))
    expect(await terminalShareOf(shared)!.write(enc.encode("x"))).toBe(1)
    backend.drained()
    await drained
    await until(() => local.done && output.done, "the share ends once drained")
  })
  expect(unhandled).toEqual([])
  expect(local.text).toBe("last words\n")
  expect(output.text.endsWith("last words\n")).toBe(true)
  expect(backend.typed).toBe("")
}, 20_000)
