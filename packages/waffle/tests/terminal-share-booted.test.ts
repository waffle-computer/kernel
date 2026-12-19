import { afterEach, expect, test } from "bun:test"
import {
  createBootedTerminalShell,
  type BootedTerminal,
  type RuntimeTerminalBackend,
  type TerminalOutputSink,
} from "../core/terminal-handle.js"
import { shareTerminal } from "../vfs/ownership/terminal-share.js"
import { MIRROR_INPUT_BYTES } from "../vfs/ownership/view-protocol.js"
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
  pulls = 0
  private failure: Error | undefined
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

  fail(error: Error): void {
    this.failure = error
    this.wake()
  }

  async pullOutput(sink: TerminalOutputSink): Promise<void> {
    this.pulls++
    while (this.pending.length === 0 && !this.closed && !this.failure)
      await new Promise<void>((wake) => (this.wake = wake))
    if (this.failure) throw this.failure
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

function boot(loadBackend: () => Promise<RuntimeTerminalBackend>) {
  const terminal = createBootedTerminalShell({
    runtime: { disposed: false },
    cols: 80,
    rows: 24,
    loadBackend,
  })
  cleanup.push(() => terminal.close())
  return terminal
}

/** A booted terminal over a driven backend, shared, with the leader reading `local` at once. */
function bootedShare(): {
  backend: DrivenBackend
  terminal: BootedTerminal
  shared: SharedTerminal
  local: ReturnType<typeof collect>
} {
  const backend = new DrivenBackend()
  const terminal = boot(() => Promise.resolve(backend))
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

/** Make the view wait for an actual acknowledgement from the closing PTY. */
async function fillAndWait(remote: ReturnType<typeof only>): Promise<void> {
  expect(remote.write(new Uint8Array(MIRROR_INPUT_BYTES))).toBe(MIRROR_INPUT_BYTES)
  await remote.writable()
}

test("a rejected local resize cannot interrupt typing or teardown while a view controls size", async () => {
  const backend = new DrivenBackend()
  const shared = shareTerminal(boot(() => Promise.resolve(backend)))
  const { local } = shared
  await local.ready
  local.resize(100, 36)
  const join = () => portView(cleanup, { terminals: [{ terminal: shared, writable: true }] })
  const views = await Promise.all([join(), join(), join()])
  const active = only(views[0])
  const other = only(views[1])
  active.resize(78, 25)
  active.write(enc.encode("a"))
  await until(() => backend.typed === "a", "the follower takes size control")
  expect(() => local.resize(0, 24)).toThrow(RangeError)
  expect(local.write(enc.encode("X"))).toBe(1)
  expect(backend.resizes.at(-1)).toEqual([100, 36])

  active.write(enc.encode("b"))
  await until(() => backend.typed === "aXb", "the follower takes control again")
  expect(() => local.resize(80, 0)).toThrow(RangeError)
  const failure = new Error("pull failed during shared use")
  backend.fail(failure)
  await expect(local.output.getReader().read()).rejects.toBe(failure)
  await until(() => views.every((view) => view.terminals.length === 0), "all mirrors retire")
  expect(other.write(enc.encode("late"))).toBe(0)
  expect(backend.typed).toBe("aXb")
})

test("a view's input while its booted terminal closes settles quietly, and the share ends", async () => {
  const backend = new DrivenBackend()
  const terminal = boot(() => Promise.resolve(backend))
  const shared = shareTerminal(terminal)
  await terminal.ready
  const view = await portView(cleanup, { terminals: [{ terminal: shared, writable: true }] })
  const remote = only(view)
  const output = collect(remote.output)

  const unhandled = await unhandledDuring(async () => {
    terminal.close()
    // The share has not seen its output end yet: this write meets a terminal that refuses it.
    await fillAndWait(remote)
    expect(backend.typed).toBe("")
    const local = collect(shared.local.output)
    await until(() => local.done && output.done, "the share ends with the terminal")
  })
  expect(unhandled).toEqual([])
  expect(view.terminals).toEqual([])
  expect(remote.write(enc.encode("after\n"))).toBe(0)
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
    await fillAndWait(remote)
    backend.drained()
    await drained
    await until(() => local.done && output.done, "the share ends once drained")
  })
  expect(unhandled).toEqual([])
  expect(local.text).toBe("last words\n")
  expect(output.text.endsWith("last words\n")).toBe(true)
  expect(backend.typed).toBe("")
}, 20_000)

test("a failed boot rejects the local read with the load error and ends the mirror", async () => {
  const load = Promise.withResolvers<RuntimeTerminalBackend>()
  const shared = shareTerminal(boot(() => load.promise))
  const view = await portView(cleanup, { terminals: [{ terminal: shared, writable: true }] })
  const output = collect(only(view).output)
  const reader = shared.local.output.getReader()
  const read = reader.read()
  const failure = new Error("backend load failed")
  load.reject(failure)
  await expect(read).rejects.toBe(failure)
  await expect(shared.local.ready).rejects.toBe(failure)
  await until(() => output.done && view.terminals.length === 0, "the failed share ends")
})

test("an open terminal propagates a failed pull once and removes the mirror", async () => {
  const backend = new DrivenBackend()
  const shared = shareTerminal(boot(() => Promise.resolve(backend)))
  await shared.local.ready
  const view = await portView(cleanup, { terminals: [{ terminal: shared, writable: true }] })
  const lists: number[] = []
  view.onTerminalsChange = (list) => lists.push(list.length)
  const reader = shared.local.output.getReader()
  backend.emit("ok")
  expect((await reader.read()).value).toEqual(enc.encode("ok"))
  const failure = new Error("pull failed")
  backend.fail(failure)
  await expect(reader.read()).rejects.toBe(failure)
  await expect(reader.closed).rejects.toBe(failure)
  await until(() => view.terminals.length === 0, "the failed terminal is removed")
  expect(lists).toEqual([0])
  expect(backend.pulls).toBe(2)
})

test("cancelling a pending read keeps one drain for the mirror through a late failure", async () => {
  const backend = new DrivenBackend()
  const shared = shareTerminal(boot(() => Promise.resolve(backend)))
  const view = await portView(cleanup, { terminals: [{ terminal: shared, writable: true }] })
  const output = collect(only(view).output)
  const reader = shared.local.output.getReader()
  const unhandled = await unhandledDuring(async () => {
    const pending = reader.read()
    await until(() => backend.pulls === 1, "the local read reaches the backend")
    await reader.cancel()
    expect((await pending).done).toBe(true)
    backend.emit("last")
    await until(() => output.text.endsWith("last"), "the mirror still reads")
    backend.fail(new Error("drain failed"))
    await until(() => output.done, "the mirror ends")
  })
  expect(unhandled).toEqual([])
  expect(backend.pulls).toBe(2)
  expect(view.terminals).toEqual([])
})

test("a rejected outstanding pull after cancellation ends the mirror quietly", async () => {
  const backend = new DrivenBackend()
  const shared = shareTerminal(boot(() => Promise.resolve(backend)))
  const view = await portView(cleanup, { terminals: [{ terminal: shared, writable: false }] })
  const reader = shared.local.output.getReader()
  const unhandled = await unhandledDuring(async () => {
    const pending = reader.read()
    await until(() => backend.pulls === 1, "the read starts")
    await reader.cancel()
    backend.fail(new Error("cancelled pull failed"))
    expect((await pending).done).toBe(true)
    await until(() => view.terminals.length === 0, "the mirror is removed")
  })
  expect(unhandled).toEqual([])
  expect(backend.pulls).toBe(1)
})

test("cancelling before a local read drains until a failed load ends the view", async () => {
  const load = Promise.withResolvers<RuntimeTerminalBackend>()
  const shared = shareTerminal(boot(() => load.promise))
  const view = await portView(cleanup, { terminals: [{ terminal: shared, writable: false }] })
  const unhandled = await unhandledDuring(async () => {
    await shared.local.output.cancel()
    load.reject(new Error("late load failure"))
    await until(() => view.terminals.length === 0, "the cancelled drain ends")
  })
  expect(unhandled).toEqual([])
})
