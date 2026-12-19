import { fileURLToPath } from "node:url"
import { expect, onTestFinished, test } from "bun:test"
import { createRuntime, type BootedSystem, type Runtime } from "../index.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import type { OwnerControlMessage, OwnerPageMessage } from "../proc/owner/service.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { startOwned } from "../scripts/owned-command.ts"
import { reported } from "./fixtures/console-owner-failure-report.js"
import { consoleWriterWat, DONE_FILE, Ending, expected, QUEUE } from "./fixtures/console-writer.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

// What programs wrote to a terminal before the system stopped reaches the host in full, whenever
// the host reads it, and the stop never waits for the host to read.

const INIT = "/sbin/init"
const initWriting = (size: number, ending: string, terminal?: string) =>
  compileWat("console-writer", consoleWriterWat(size, ending, terminal))

async function install(runtime: Runtime, source: Uint8Array<ArrayBuffer>): Promise<void> {
  onTestFinished(() => runtime.dispose())
  const programs = [{ path: INIT, source: async () => source }]
  await installPrograms(runtime, [defineProgramPackage({ name: "console-writer", programs })])
}

async function boot(runtime: Runtime, source: Uint8Array<ArrayBuffer>): Promise<BootedSystem> {
  await install(runtime, source)
  return runtime.boot(INIT)
}

async function readAll(output: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(output).arrayBuffer())
}

const stopOnceWritten = async (runtime: Runtime, booted: BootedSystem) => {
  while (!(await runtime.filesystem.readFile(`/${DONE_FILE}`))) await Bun.sleep(1)
  await booted.forceStop()
}

for (const [name, ending, stop] of [
  ["PID 1 exits", Ending.EXIT],
  ["PID 1 crashes", Ending.TRAP],
  ["PID 1 powers the system off", Ending.POWER_OFF],
  ["the host stops the system", Ending.STAY, stopOnceWritten],
] as const) {
  test(
    `a host that reads only after ${name} gets a whole queue of console output`,
    async () => {
      const runtime = createRuntime({ filesystem: { storage: "memory" } })
      const booted = await boot(runtime, await initWriting(QUEUE, ending))
      await stop?.(runtime, booted)
      await booted.result
      expect(await readAll(booted.console.output)).toEqual(expected(QUEUE))
    },
    TEST_CAP_MS,
  )
}

test(
  "a host that reads only after the stop gets the output of a further terminal",
  async () => {
    const runtime = createRuntime({ filesystem: { storage: "memory" } })
    const booted = await boot(runtime, await initWriting(QUEUE, Ending.EXIT, "dev/pts/1"))
    const terminal = booted.openTerminal()
    await booted.result
    expect(await readAll(terminal.output)).toEqual(expected(QUEUE))
    expect(await readAll(booted.console.output)).toHaveLength(0)
  },
  TEST_CAP_MS,
)

test(
  "a command run without boot leaves its output in the host's terminal, which stays open",
  async () => {
    const runtime = createRuntime({ filesystem: { storage: "memory" } })
    await install(runtime, await initWriting(QUEUE, Ending.EXIT))
    const terminal = runtime.openTerminal()
    await runtime.run(INIT, [], { terminal })
    const reader = terminal.output.getReader()
    const received = new Uint8Array(QUEUE)
    for (let at = 0; at < QUEUE;) {
      const { value, done } = await reader.read()
      if (done) throw new Error(`the terminal ended after ${at} bytes`)
      received.set(value, at)
      at += value.byteLength
    }
    expect(received).toEqual(expected(QUEUE))
    terminal.close()
    expect((await reader.read()).done).toBe(true)
  },
  TEST_CAP_MS,
)

test(
  "output that reached the page stays readable after the runtime is disposed",
  async () => {
    const runtime = createRuntime({ filesystem: { storage: "memory" } })
    const booted = await boot(runtime, await initWriting(QUEUE, Ending.EXIT))
    await booted.result
    await runtime.dispose()
    expect(await readAll(booted.console.output)).toEqual(expected(QUEUE))
  },
  TEST_CAP_MS,
)

/**
 * The process owner's Worker, whose first read reply with bytes reaches the page only once the page
 * told the owner to close the terminal: the read is in flight while the system shuts down.
 */
class ReplyingLate extends Worker {
  held = false
  #deliver: (() => void) | undefined

  constructor() {
    super(new URL("../browser/process-owner-worker.ts", import.meta.url))
    const hold = (event: MessageEvent<OwnerPageMessage>) => {
      const { data } = event
      if (data.type !== OwnerPageType.HOST_TTY_READ_REPLY || !data.ok || data.eof) return
      event.stopImmediatePropagation()
      this.removeEventListener("message", hold)
      this.held = true
      this.#deliver = () => this.dispatchEvent(new MessageEvent("message", { data }))
    }
    this.addEventListener("message", hold)
  }

  override postMessage(
    message: OwnerControlMessage,
    transfer?: Transferable[] | StructuredSerializeOptions,
  ): void {
    if (Array.isArray(transfer)) super.postMessage(message, transfer)
    else super.postMessage(message, transfer)
    const closes =
      message.type === OwnerControlType.HOST_TTY_CLOSE ||
      message.type === OwnerControlType.HOST_TTY_CLOSE_AND_DRAIN
    if (!closes) return
    // After the page is done with this close.
    const deliver = this.#deliver
    this.#deliver = undefined
    if (deliver) setTimeout(deliver)
  }
}

test(
  "a read in flight while the system stops delivers its bytes, then what follows them",
  async () => {
    const size = 40_000
    let owner: ReplyingLate | undefined
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: { processOwner: () => (owner = new ReplyingLate()) },
    })
    const booted = await boot(runtime, await initWriting(size, Ending.EXIT))
    const received = readAll(booted.console.output)
    await eventually(() => owner!.held, true)
    expect(await received).toEqual(expected(size))
    await booted.result
  },
  TEST_CAP_MS,
)

test(
  "a process owner that fails during a console read of the shutdown is the reason the stop reports",
  async () => {
    // Its own process: what else a lost process owner reports is not this test's concern.
    const script = fileURLToPath(new URL("./fixtures/console-owner-failure.ts", import.meta.url))
    const run = await startOwned([process.execPath, script], {
      timeoutMs: TEST_CAP_MS,
      output: "pipe",
    }).result
    expect(run.stdout, run.stderr).toBe(`${JSON.stringify(reported)}\n`)
  },
  SUBPROCESS_TEST_MS,
)
